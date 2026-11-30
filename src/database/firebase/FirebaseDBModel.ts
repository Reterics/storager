import DBModel from '../DBModel.ts';
import type { FirebaseApp } from 'firebase/app';
import { initializeApp } from 'firebase/app';
import type { Firestore } from 'firebase/firestore';
import {
  collection,
  getFirestore,
  query,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  addDoc,
  getDocs,
  getDocsFromServer,
  where,
  limit,
  documentId,
  deleteDoc,
  deleteField,
  writeBatch,
} from 'firebase/firestore';
import { persistedStores, saveToIndexedDB } from '../../utils/indexedDB.ts';
import type { SignatureDoc } from './signatures.ts';
import {
  buildSignatureDoc,
  cacheSignatureLocally,
  createSignatureRef,
  isInlineSignature,
  storeSignature,
  storeSignatureInBatch,
} from './signatures.ts';
import type {
  CommonCollectionData,
  ContextDataValueType,
  TTLData,
} from '../../interfaces/firebase.ts';
import type { User } from 'firebase/auth';
import type { DeviceDebugInfo, FieldChange } from '../../utils/data.ts';
import { getChangedFields, getDeviceDebugInfo } from '../../utils/data.ts';
import { getClientInfo } from '../../utils/general.ts';
import type {
  GeneralCollectionEntry,
  ItemType,
  StoreItem,
  StorePart,
  Transaction,
  TransactionType,
} from '../../interfaces/interfaces.ts';

interface SignatureSplit {
  /** Data to write to the parent document */
  payload: Record<string, unknown>;
  /** Signature to write to the signatures collection, if there was an inline one */
  signature?: { ref: string; data: SignatureDoc };
  /** True when the parent's `signature` field is being removed */
  stripped: boolean;
}

type operationType =
  | 'remove'
  | 'restore'
  | 'removePermanent'
  | 'update'
  | 'updateAll'
  | 'add';

export type DeviceType = 'mobile' | 'tablet' | 'desktop' | 'unknown';

export interface LogEntry extends GeneralCollectionEntry {
  id: string;
  entity?: string;
  action?: operationType;
  uid?: string;
  email?: string;
  at?: number;
  item_id?: string;
  item_name?: string;
  changes?: Record<string, unknown>;
  device_type?: DeviceType;
  user_agent?: string;
  shop_id?: string[];
  error?: string;
  device_info?: DeviceDebugInfo;
}

export default class FirebaseDBModel extends DBModel {
  protected _app: FirebaseApp;
  protected _db: Firestore;
  protected _enableLogs = false;
  protected _enableTransactions = false;
  protected _collectionsToLog: string[];
  protected _user: User | null | undefined;
  protected _logFailCount: number;
  protected _shopId: string | undefined;
  protected _signatureCollections: string[];

  constructor(options?: {
    ttl?: TTLData;
    mtime?: TTLData;
    enableLogs?: boolean;
    transactions?: boolean;
    collectionsToLog?: string[];
    signatureCollections?: string[];
  }) {
    super(options);
    this._app = initializeApp({
      apiKey: import.meta.env.VITE_FIREBASE_APIKEY,
      authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
      projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
      storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
      messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGE_SENDER_ID,
      appId: import.meta.env.VITE_FIREBASE_APP_ID,
      measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID,
    });
    this._db = getFirestore(this._app);
    this._enableLogs = !!options?.enableLogs;
    this._enableTransactions = !!options?.transactions;
    this._collectionsToLog = options?.collectionsToLog || [];
    this._logFailCount = 0;
    this._signatureCollections = options?.signatureCollections || [];
  }

  /**
   * Inline base64 signatures make documents ~25KB each, which made the startup
   * sync download 100MB+. For signature-bearing collections we move the image
   * into the `signatures` collection and keep only `signatureRef` on the parent.
   */
  protected splitSignature(
    item: Record<string, unknown>,
    table: string,
  ): SignatureSplit {
    if (!this._signatureCollections.includes(table) || !('signature' in item)) {
      return { payload: item, stripped: false };
    }
    const value = item.signature;
    if (!isInlineSignature(value) && value) {
      // Unknown format (e.g. a URL): leave untouched
      return { payload: item, stripped: false };
    }
    const payload: Record<string, unknown> = {
      ...item,
      signature: deleteField(),
    };
    if (!isInlineSignature(value)) {
      return { payload, stripped: true };
    }
    const ref = createSignatureRef(table, String(item.id));
    payload.signatureRef = ref;
    return {
      payload,
      stripped: true,
      signature: { ref, data: buildSignatureDoc(value, table, item) },
    };
  }

  /**
   * The signature migration strips images server-side without touching
   * docUpdated (it is shown as the version date), so delta sync would keep the
   * old, image-heavy cached copies forever. Drop those caches once per run.
   * Returns true when caches were reset.
   *
   * The marker is stored only after the persisted stores and mtime are cleared:
   * otherwise a tablet killed before the refetch is saved would reload the old
   * cache next time, with no mtime, and silently skip changes made meanwhile.
   */
  async resetCachesAfterSignatureMigration(
    marker: number | undefined,
    tables: string[],
  ): Promise<boolean> {
    if (!marker) return false;
    const key =
      (import.meta.env.VITE_INDEXED_DB || 'storagerDB') +
      '.signaturesMigratedAt';
    try {
      if (localStorage.getItem(key) === String(marker)) return false;
    } catch {
      return false;
    }

    tables.forEach((table) => this.invalidateCache(table));
    const deleted = this._cache['deleted'];
    if (Array.isArray(deleted)) {
      deleted.forEach((entry) => {
        if (isInlineSignature(entry.signature)) delete entry.signature;
      });
    }

    try {
      for (const table of tables) {
        // An empty array clears the store (undefined would skip it).
        // Unknown store names (renamed collections) would throw on every launch.
        if (persistedStores.includes(table)) {
          await saveToIndexedDB(table, []);
        }
      }
      await saveToIndexedDB('mtime', this._mtime);
      if (Array.isArray(deleted)) {
        await saveToIndexedDB('deleted', deleted);
      }
      localStorage.setItem(key, String(marker));
    } catch (e) {
      // Marker not stored: the reset is retried on the next launch
      console.error('Failed to persist signature migration cache reset', e);
    }
    console.log('Signature migration detected, caches reset for', tables);
    return true;
  }

  /** Mirror a successful split on the in-memory item and cached entry */
  protected applySignatureSplit(
    item: Record<string, unknown>,
    table: string,
    split: SignatureSplit,
  ) {
    if (!split.stripped) return;
    delete item.signature;
    if (split.signature) {
      item.signatureRef = split.signature.ref;
    }
    const cached = this.getCachedEntry(item.id as string, table);
    if (cached && cached !== item) {
      // The cached entry is a separate object merged from `item` before the
      // split was applied, so it must get the new ref too
      delete cached.signature;
      if (split.signature) {
        cached.signatureRef = split.signature.ref;
      }
    }
  }

  set enableTransactions(value: boolean) {
    this._enableTransactions = value;
  }

  set enableLogs(value: boolean) {
    this._enableLogs = value;
  }

  isLoggingActive() {
    return !!(this._enableLogs && this._collectionsToLog.length);
  }

  setUser(user: User | null | undefined) {
    this._user = user;
  }

  setShopId(id?: string) {
    this._shopId = id;
  }

  private _vatDivisor = 1.27;
  setVat(percent?: number) {
    const p = Number(percent);
    this._vatDivisor = !Number.isFinite(p) || p <= 0 ? 1.27 : 1 + p / 100;
  }

  logCatch(e: Error) {
    console.error('Failed to log error: ', e);
    this._logFailCount++;

    if (this._logFailCount > 5) {
      console.warn('Failed to log 5 times **in** a row. Logs are disabled');
      this._enableLogs = false;
    }
  }

  async addTransaction(
    id: string,
    table: ItemType,
    item: StorePart | StoreItem,
    changes?: FieldChange,
    transactionType?: TransactionType,
  ): Promise<void> {
    if (!this._enableTransactions) {
      return;
    }
    const diff = changes ? Number(changes.from) - Number(changes.to) : 1;

    const defaultPrice =
      item.shop_id && this._shopId && item.price
        ? item.price[item.shop_id.findIndex((d) => d === this._shopId)]
        : 0;

    const netPrice = item.net_price || defaultPrice / this._vatDivisor; // for VAT: ((item.price || 0) * 0.2126);

    let trType = transactionType || 'sell';
    if (!transactionType && changes) {
      trType = diff > 0 ? 'sell' : 'buy';
    }

    const transaction: Partial<Transaction> = {
      name: item.name || trType + ' ' + trType,
      cost: (item.cost || netPrice || 0) * diff,
      quantity: diff,
      item_type: table,
      item_id: id || item.id,
      net_amount: netPrice * diff,
      gross_amount: (defaultPrice || netPrice * this._vatDivisor) * diff,
      payment_method: 'cash',
      document_type: 'receipt',
      transaction_type: trType,
      user:
        this._user?.email ||
        this._user?.displayName ||
        this._user?.uid ||
        'unknown',
      docUpdated: new Date().getTime(),
    };

    if (this._shopId) {
      transaction.shop_id = [this._shopId];
    }
    if (changes && item.shop_id) {
      transaction.shop_id = [item.shop_id[changes.index]];
    }

    const modelRef = await addDoc(
      collection(this._db, 'transactions'),
      transaction,
    ).catch((e) => console.error('Failed to add transaction', e));

    if (modelRef) {
      transaction.id = modelRef.id;
      this.appendCachedEntry(
        'transactions',
        transaction as CommonCollectionData,
      );
    }
  }

  async log(
    opType: operationType,
    table: string,
    id?: string,
    item?: CommonCollectionData,
    error?: string,
  ) {
    if (!this._enableLogs || !this._collectionsToLog.includes(table)) {
      // Logging is disabled for this type
      return;
    }

    const oldItem = item
      ? this.getCachedEntry(id || item.id, table)
      : undefined;

    let changes: Record<string, unknown> = {};
    if (opType !== 'add' && oldItem && item) {
      changes = getChangedFields(oldItem, item);
      delete changes.docUpdated;
    } else if (opType === 'add' && error && item) {
      changes = item;
    }

    const clientInfo = getClientInfo();

    const logEntry: Partial<LogEntry> = {
      entity: `${table}/${id}`,
      action: opType,
      uid: this._user?.uid || 'unknown uid',
      email: this._user?.email || 'unknown email',
      device_type: clientInfo.deviceType,
      user_agent: clientInfo.userAgent,
      at: Date.now(),
      item_id: id,
      item_name: (item?.name ?? '') as string,
      changes: changes,
    };

    if (this._shopId) {
      logEntry.shop_id = [this._shopId];
    }
    if (error) {
      logEntry.error = error;
      logEntry.device_info = getDeviceDebugInfo();
    }

    if (
      opType === 'update' &&
      ['parts', 'items'].includes(table) &&
      !error &&
      changes?.storage &&
      item
    ) {
      await this.addTransaction(
        id || item.id,
        table as ItemType,
        (oldItem ? { ...oldItem, ...item } : item) as StorePart | StoreItem,
        changes?.storage as FieldChange,
      );
    }

    const modelRef = await addDoc(collection(this._db, 'logs'), logEntry).catch(
      (e) => this.logCatch(e),
    );

    if (modelRef) {
      this._logFailCount = 0;
      logEntry.id = modelRef.id;
      this.appendCachedEntry('logs', logEntry as CommonCollectionData);
    }
  }

  getApp() {
    return this._app;
  }

  getDB() {
    return this._db;
  }

  async getAll(
    table: string,
    force?: boolean,
    coldStartMaxAgeDays?: number,
    uid?: string,
  ): Promise<CommonCollectionData[]> {
    let after = force ? 0 : this.getMTime(table);
    const now = new Date().getTime();
    const five = 5000;
    const cached = this.getCached(table);

    // Inside 5 seconds timeframe we have purely the cache
    if (cached && now - five <= after) {
      return cached;
    }
    if (!cached) {
      // If there is no cache, then we need all data
      after = 0;
    }
    // There is no deleted table in DB
    if (table === 'deleted') {
      return cached || [];
    }
    const receivedData: CommonCollectionData[] = cached || [];

    // On a cold start for large collections, limit to recent documents only
    if (!after && coldStartMaxAgeDays) {
      after = now - coldStartMaxAgeDays * 24 * 60 * 60 * 1000;
    }

    try {
      // Apply a condition to only get documents where docUpdated > after the last cache modification
      console.log(
        'Get update for ' +
          table +
          ' after ' +
          new Date(after).toISOString().split('T')[0],
      );
      const conditions = [];
      if (uid) {
        conditions.push(where('uid', '==', uid));
      }
      if (after) {
        conditions.push(where('docUpdated', '>', after));
      }
      const q = conditions.length
        ? query(collection(this._db, table), ...conditions)
        : query(collection(this._db, table));
      const querySnapshot = await getDocs(q);

      querySnapshot.forEach((doc) => {
        const indexOf = receivedData.findIndex((data) => data.id === doc.id);
        const data = doc.data();
        if (data && !data.deleted) {
          if (indexOf !== -1) {
            receivedData[indexOf] = { ...data, id: doc.id };
          } else {
            receivedData.push({ ...data, id: doc.id });
          }
        } else if (data?.deleted && indexOf !== -1) {
          this.updateCachedEntry(doc.id, 'deleted', { ...data, id: doc.id });
          receivedData.splice(indexOf, 1);
        } else if (data?.deleted) {
          this.appendCachedEntry('deleted', { ...data, id: doc.id });
        }
      });
      this.updateCache(table, receivedData);
      this.sync();
      return receivedData;
    } catch (error) {
      console.error('Error happened during Firebase connection: ', error);
      return [];
    }
  }

  async get(id: string, table: string): Promise<unknown> {
    const docRef = doc(this._db, table, id);
    const docSnap = await getDoc(docRef);

    if (docSnap.exists()) {
      const data = docSnap.data();
      this.updateCachedEntry(id, table, data as CommonCollectionData);
      return data;
    }
    return null;
  }

  /**
   * Reads one document straight from the server without touching the local
   * cache (unlike `get`, which would push old or deleted docs into the list).
   * Returns null when the document does not exist and undefined when the
   * server cannot be reached, so callers can fall back to local data.
   */
  async getRemoteDoc(
    table: string,
    id: string,
  ): Promise<CommonCollectionData | null | undefined> {
    try {
      const snap = await getDocFromServer(doc(this._db, table, id));
      return snap.exists()
        ? ({ ...snap.data(), id: snap.id } as CommonCollectionData)
        : null;
    } catch (e) {
      console.warn(
        'Remote lookup failed for ' + table + '/' + id,
        (e as { code?: string })?.code,
        e,
      );
      return undefined;
    }
  }

  /**
   * Highest purely numeric document id on the server that is above `above`
   * (usually the highest id known locally), including soft-deleted docs and
   * docs outside the local cache. Returns `above` when nothing is higher.
   *
   * Single query in ascending id order (the default document-id index, so no
   * composite index is needed). The newest ids are always within the cached
   * cold-start window, so this normally returns no docs; the save-time
   * existence check covers anything beyond the limit.
   * Relies on the zero-padded 5-digit id format (lexicographic order).
   * Returns null when the query fails (offline, permissions, etc.).
   */
  async getHighestNumericId(
    table: string,
    above = 0,
  ): Promise<number | null> {
    try {
      const snapshot = await getDocsFromServer(
        query(
          collection(this._db, table),
          where(documentId(), '>', String(above).padStart(5, '0')),
          where(documentId(), '<=', '99999'),
          limit(100),
        ),
      );
      let max = above;
      snapshot.forEach((d) => {
        if (/^\d+$/.test(d.id)) {
          max = Math.max(max, parseInt(d.id, 10));
        }
      });
      return max;
    } catch (e) {
      console.warn(
        'Failed to read the highest id of ' + table,
        (e as { code?: string })?.code,
        e,
      );
      return null;
    }
  }

  async remove(id: string, table: string): Promise<void> {
    const cached = this.getCachedEntry(id, table);
    // There must be a cached entry, otherwise we would not show it in UI
    if (cached) {
      const modelRef = doc(this._db, table, id);
      cached.deleted = true;
      cached.docUpdated = new Date().getTime();
      cached.docType = table;
      Object.keys(cached).forEach((key) => {
        if (cached[key] === undefined) {
          delete cached[key];
        }
      });
      await setDoc(modelRef, cached, { merge: true }).catch((e) => {
        console.error(e);
      });
      this.updateCachedEntry(id, 'deleted', { ...cached, id });
      this.removeCachedEntry(id, table);
      this.sync();
    } else {
      // Data is not available anymore (ui error or multiple function calls)
    }
  }

  async restore(id: string): Promise<boolean> {
    /*if (this._enableLogs) {
            return !!(await this.removePermanent(id));
        }*/
    const cached = this.getCachedEntry(id, 'deleted');
    // There must be a cached entry, otherwise we would not show it in UI
    if (cached) {
      const target = cached.docType as string;
      if (!target) {
        return false;
      }
      const modelRef = doc(this._db, target, id);
      cached.deleted = false;
      cached.docUpdated = new Date().getTime();
      await setDoc(modelRef, cached, { merge: true }).catch((e) => {
        console.error(e);
      });
      this.updateCachedEntry(id, target, { ...cached, id });
      this.removeCachedEntry(id, 'deleted');
      this.sync();
      return true;
    } else {
      return false;
      // Data is not available anymore (ui error or multiple function calls)
    }
  }

  async removePermanent(id: string): Promise<ContextDataValueType[] | null> {
    const cached = this.getCachedEntry(id, 'deleted');
    if (cached && cached.docType) {
      await deleteDoc(doc(this._db, cached.docType as string, id));
      this.removeCachedEntry(id, 'deleted');
    }
    if (cached && !cached.docType) {
      console.error('Failed to determine document type');
    }
    // Keep sync here to make sure the data is persisted
    this.sync();
    return this.getAll('deleted');
  }

  async removeAllPermanent(
    idList: string[],
  ): Promise<ContextDataValueType[] | null> {
    if (idList.length === 0) return this.getAll('deleted');

    // Firebase has a limit of 500 operations per batch
    const BATCH_LIMIT = 500;
    let currentBatch = writeBatch(this._db);
    let operationCount = 0;

    for (const id of idList) {
      const cached = this.getCachedEntry(id, 'deleted');
      if (cached && cached.docType) {
        currentBatch.delete(doc(this._db, cached.docType as string, id));
        this.removeCachedEntry(id, 'deleted');
        operationCount++;

        // If we've reached the batch limit, commit the current batch and start a new one
        if (operationCount >= BATCH_LIMIT) {
          await currentBatch.commit();
          currentBatch = writeBatch(this._db);
          operationCount = 0;
        }
      } else if (cached) {
        console.error(`Cannot delete ${id}: invalid docType`);
      } else {
        console.error(`Cannot delete ${id}: missing`);
      }
    }

    // Commit any remaining operations
    if (operationCount > 0) {
      await currentBatch.commit();
    }

    this.sync();
    return this.getAll('deleted');
  }

  async update(item: ContextDataValueType, table: string): Promise<void> {
    if (!item) {
      void this.log('update', table, undefined, undefined, 'Empty item');
      return;
    }

    let modelRef;
    let imageCache;
    let error;

    if (item && item.id) {
      // If item has an ID, update the existing document
      modelRef = doc(this._db, table, item.id as string);

      if (
        'image' in item &&
        item.image &&
        (item.image as string).startsWith('https://firebase')
      ) {
        imageCache = item.image;
        delete item.image;
      }
    } else {
      // Generate a new document reference with an auto-generated ID
      modelRef = doc(collection(this._db, table));
      item.id = modelRef.id; // Assign the generated ID to your item
    }

    if (item) {
      item.docUpdated = new Date().getTime();
    }

    const record = item as unknown as Record<string, unknown>;
    let split = this.splitSignature(record, table);
    if (split.signature) {
      // Store the signature first, so a parent never points to a missing image
      try {
        await storeSignature(
          this._db,
          split.signature.ref,
          split.signature.data,
        );
      } catch (e) {
        console.error('Failed to store signature, keeping it inline', e);
        split = { payload: record, stripped: false };
      }
    }

    // Use setDoc with { merge: true } to update or create the document
    await setDoc(modelRef, split.payload, { merge: true }).catch((e) => {
      console.error(e);
      error = e;
    });

    if (item && imageCache) {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      item.image = imageCache;
    }
    // We must wait to not interfere with updateCachedEntry
    await this.log(
      'update',
      table,
      item.id as string | undefined,
      item as CommonCollectionData,
      error,
    );
    this.updateCachedEntry(
      item.id as string,
      table,
      item as CommonCollectionData,
    );
    if (!error && split.stripped) {
      this.applySignatureSplit(record, table, split);
    }
    this.sync();
  }

  async updateAll(items: ContextDataValueType[], table: string): Promise<void> {
    // Firebase has a limit of 500 operations per batch
    const BATCH_LIMIT = 500;
    // Keep batches well below Firestore's 10MB request limit when they carry images
    // (legacy inline images reach ~140KB, so 20 per batch stays under ~3MB)
    const SIGNATURE_LIMIT = 20;
    let currentBatch = writeBatch(this._db);
    let operationCount = 0;
    let signatureCount = 0;
    let modelRef;
    const batchSignatures: { ref: string; image: string }[] = [];
    const pendingSplits: {
      record: Record<string, unknown>;
      split: SignatureSplit;
    }[] = [];
    const commitBatch = async () => {
      await currentBatch.commit();
      // Only drop inline images once the batch carrying them is committed
      for (const p of pendingSplits.splice(0)) {
        this.applySignatureSplit(p.record, table, p.split);
      }
      for (const s of batchSignatures.splice(0)) {
        await cacheSignatureLocally(s.ref, s.image);
      }
      currentBatch = writeBatch(this._db);
      operationCount = 0;
      signatureCount = 0;
    };

    for (const item of items) {
      if (!item) {
        continue;
      }
      let imageCache;

      if (item && item.id) {
        // If item has an ID, update the existing document
        modelRef = doc(this._db, table, item.id as string);

        if (
          'image' in item &&
          item.image &&
          (item.image as string).startsWith('https://firebase')
        ) {
          imageCache = item.image;
          delete item.image;
        }
      } else {
        // Generate a new document reference with an auto-generated ID
        modelRef = doc(collection(this._db, table));
        item.id = modelRef.id; // Assign the generated ID to your item
      }

      if (item) {
        item.docUpdated = new Date().getTime();
      }

      const record = item as unknown as Record<string, unknown>;
      const split = this.splitSignature(record, table);
      const ops = split.signature ? 2 : 1;
      if (
        operationCount + ops > BATCH_LIMIT ||
        (split.signature && signatureCount >= SIGNATURE_LIMIT)
      ) {
        await commitBatch();
      }

      if (split.signature) {
        storeSignatureInBatch(
          this._db,
          currentBatch,
          split.signature.ref,
          split.signature.data,
        );
        batchSignatures.push({
          ref: split.signature.ref,
          image: split.signature.data.image,
        });
        signatureCount++;
      }
      currentBatch.set(modelRef, split.payload, { merge: true });
      operationCount += ops;

      if (item && imageCache) {
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-expect-error
        item.image = imageCache;
      }
      this.updateCachedEntry(
        item.id as string,
        table,
        item as CommonCollectionData,
      );
      if (split.stripped) {
        pendingSplits.push({ record, split });
      }
    }

    // Commit any remaining operations
    if (operationCount > 0) {
      await commitBatch();
    }

    this.sync();
  }

  async add(
    item: { [key: string]: unknown },
    table: string,
  ): Promise<void | string> {
    if (!item) {
      void this.log('add', table, undefined, undefined, 'Empty item');
      return;
    }
    let error;
    const modelRef = await addDoc(collection(this._db, table), item).catch(
      (e) => {
        console.error(e);
        error = e.message;
      },
    );
    if (modelRef) {
      item.id = modelRef.id;
    }
    this.appendCachedEntry(table, item as CommonCollectionData);
    this.sync();

    void this.log(
      'add',
      table,
      item.id as string | undefined,
      item as CommonCollectionData,
      error,
    );
    return item.id as string | undefined;
  }
}
