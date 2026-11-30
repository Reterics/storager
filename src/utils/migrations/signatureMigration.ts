import type {
  DocumentData,
  Firestore,
  QueryConstraint,
  QueryDocumentSnapshot,
} from 'firebase/firestore';
import {
  collection,
  deleteField,
  doc,
  documentId,
  getCountFromServer,
  getDocFromServer,
  getDocsFromServer,
  limit,
  orderBy,
  query,
  startAfter,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  isInlineSignature,
  SIGNATURE_COLLECTION,
} from '../../database/firebase/signatures.ts';

/**
 * Moves inline base64 signatures out of services / completions / leases /
 * leaseCompletions / archive documents into the `signatures` collection.
 * Browser port of scripts/migrate-signatures.mjs, driven by the Diagnostic page.
 *
 * Re-runnable: refs are deterministic (`<collection>_<id>_migrated`) and only
 * documents that still carry an inline image are picked up.
 */

/** Documents are up to ~140KB before migration, keep pages small */
export const MIGRATION_PAGE_SIZE = 20;
const SIGNATURE_PREFIX = 'data:image';
const RETRY_DELAYS = [1000, 3000, 8000];

export type PendingMode = 'filtered' | 'scan';

export interface PendingDoc {
  id: string;
  data: DocumentData;
}

export interface MigratedDoc {
  collection: string;
  id: string;
  ref: string;
  bytes: number;
}

export interface MigrationFailure {
  collection: string;
  id: string;
  message: string;
  code?: string;
}

export const migrationRef = (collectionName: string, id: string) =>
  `${collectionName}_${id}_migrated`;

const pendingConstraints = (): QueryConstraint[] => [
  where('signature', '>=', SIGNATURE_PREFIX),
  where('signature', '<=', SIGNATURE_PREFIX + ''),
];

export const errorCode = (e: unknown): string | undefined =>
  typeof e === 'object' && e && 'code' in e
    ? String((e as { code: unknown }).code).replace(/^firestore\//, '')
    : undefined;

export const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** Retrying or skipping cannot fix these: rules not deployed, signed out */
export const isFatalError = (e: unknown) => {
  const code = errorCode(e);
  return code === 'permission-denied' || code === 'unauthenticated';
};

/** Network / server load problems: retried, then the run pauses */
export const isTransientError = (e: unknown) => {
  const code = errorCode(e);
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'resource-exhausted' ||
    code === 'aborted' ||
    code === 'internal' ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  );
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function withRetry<T>(
  fn: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!isTransientError(e) || attempt >= RETRY_DELAYS.length) throw e;
      await sleep(RETRY_DELAYS[attempt]);
    }
  }
}

/**
 * Server-side count of documents with an inline signature.
 * Throws when the filtered query is not supported (e.g. the field is exempt
 * from indexing); the caller then falls back to a full scan.
 */
export async function countPendingOnServer(
  db: Firestore,
  collectionName: string,
): Promise<number> {
  const snap = await getCountFromServer(
    query(collection(db, collectionName), ...pendingConstraints()),
  );
  return snap.data().count;
}

/** Server-side count of documents that already point to a signature doc */
export async function countMigratedOnServer(
  db: Firestore,
  collectionName: string,
): Promise<number> {
  const snap = await getCountFromServer(
    query(collection(db, collectionName), where('signatureRef', '>', '')),
  );
  return snap.data().count;
}

/**
 * The local cache is a subset of the server, but migrated documents keep their
 * inline copy locally until finalize (docUpdated is not touched). So a local
 * inline document is either still pending or already migrated on the server.
 * More local ones than both together means the filter misses documents.
 */
export const filterMissesDocuments = (
  localInline: number,
  serverPending: number,
  serverMigrated: number,
) => localInline > serverPending + serverMigrated;

export interface PendingCursor {
  readonly collection: string;
  readonly mode: PendingMode;
  /**
   * Up to `size` documents that still have an inline signature, excluding
   * `skipped` ids. An empty result means the collection is done.
   */
  next(skipped: ReadonlySet<string>, size: number): Promise<PendingDoc[]>;
}

/**
 * filtered: re-queries the first page every round. Migrated documents drop out
 * of the result set, so no moving cursor is needed (one would skip rows).
 * Skipped documents stay in it, so the limit grows by their count and they are
 * dropped client-side.
 *
 * scan: walks the whole collection by document id. Used when the filtered
 * query is unavailable or misses documents.
 */
export function createPendingCursor(
  db: Firestore,
  collectionName: string,
  mode: PendingMode,
): PendingCursor {
  let last: QueryDocumentSnapshot | undefined;
  let exhausted = false;

  const isPending = (d: QueryDocumentSnapshot, skipped: ReadonlySet<string>) =>
    !skipped.has(d.id) && isInlineSignature(d.data().signature);
  const toPending = (d: QueryDocumentSnapshot): PendingDoc => ({
    id: d.id,
    data: d.data(),
  });

  return {
    collection: collectionName,
    mode,
    async next(skipped, size) {
      if (size <= 0) return [];
      if (mode === 'filtered') {
        const snap = await getDocsFromServer(
          query(
            collection(db, collectionName),
            ...pendingConstraints(),
            limit(size + skipped.size),
          ),
        );
        return snap.docs
          .filter((d) => isPending(d, skipped))
          .slice(0, size)
          .map(toPending);
      }

      const result: PendingDoc[] = [];
      while (!exhausted && result.length < size) {
        const constraints: QueryConstraint[] = [orderBy(documentId())];
        if (last) constraints.push(startAfter(last));
        constraints.push(limit(MIGRATION_PAGE_SIZE));
        const snap = await getDocsFromServer(
          query(collection(db, collectionName), ...constraints),
        );
        if (snap.empty) {
          exhausted = true;
          break;
        }
        const fresh = snap.docs.filter((d) => isPending(d, skipped));
        const needed = size - result.length;
        if (fresh.length > needed) {
          // Advance only past what we return, so a small trial `size`
          // never drops pending rows of this page
          last = fresh[needed - 1];
          result.push(...fresh.slice(0, needed).map(toPending));
          break;
        }
        last = snap.docs[snap.docs.length - 1];
        result.push(...fresh.map(toPending));
        if (snap.docs.length < MIGRATION_PAGE_SIZE) exhausted = true;
      }
      return result;
    },
  };
}

const buildMigrationDoc = (
  collectionName: string,
  archiveCollection: string,
  pending: PendingDoc,
) => {
  const { data, id } = pending;
  const signatureDoc: Record<string, unknown> = {
    image: data.signature,
    owner: collectionName,
    // Archive copies point at their original document, like the CLI script
    ref:
      collectionName === archiveCollection
        ? String(data.docParent || id)
        : String(id),
    docUpdated: Date.now(),
    migrated: true,
  };
  if (typeof data.uid === 'string' && data.uid) signatureDoc.uid = data.uid;
  if (typeof data.docShop === 'string' && data.docShop) {
    signatureDoc.docShop = data.docShop;
  }
  return signatureDoc;
};

/**
 * Writes the signature docs and strips the parents in one atomic batch:
 * a document is either fully migrated or untouched. docUpdated of the parent
 * is intentionally not changed (it is shown as the version date).
 */
export async function migrateDocs(
  db: Firestore,
  collectionName: string,
  archiveCollection: string,
  docs: PendingDoc[],
): Promise<MigratedDoc[]> {
  if (!docs.length) return [];
  const batch = writeBatch(db);
  const migrated: MigratedDoc[] = [];
  for (const pending of docs) {
    const ref = migrationRef(collectionName, pending.id);
    batch.set(
      doc(db, SIGNATURE_COLLECTION, ref),
      buildMigrationDoc(collectionName, archiveCollection, pending),
    );
    batch.update(doc(db, collectionName, pending.id), {
      signature: deleteField(),
      signatureRef: ref,
    });
    migrated.push({
      collection: collectionName,
      id: pending.id,
      ref,
      bytes: String(pending.data.signature).length,
    });
  }
  await batch.commit();
  return migrated;
}

/** Reads both documents back from the server and checks the round trip */
export async function verifyMigratedDoc(
  db: Firestore,
  collectionName: string,
  id: string,
  ref: string,
  originalImage: string,
): Promise<string | null> {
  const [signatureSnap, parentSnap] = await Promise.all([
    getDocFromServer(doc(db, SIGNATURE_COLLECTION, ref)),
    getDocFromServer(doc(db, collectionName, id)),
  ]);
  if (!signatureSnap.exists()) return 'Signature document is missing';
  if (signatureSnap.data().image !== originalImage) {
    return 'Stored signature differs from the original';
  }
  if (!parentSnap.exists()) return 'Parent document is missing';
  const parent = parentSnap.data();
  if (parent.signatureRef !== ref) return 'Parent has a different signatureRef';
  if (isInlineSignature(parent.signature)) {
    return 'Parent still has an inline signature';
  }
  return null;
}

/**
 * Splits `total` trial slots across collections (round robin), so every
 * collection that has pending documents is exercised by the trial.
 */
export function distributeTrial(
  pending: { collection: string; count: number }[],
  total: number,
): Record<string, number> {
  const quota: Record<string, number> = {};
  pending.forEach((p) => (quota[p.collection] = 0));
  let left = total;
  let progressed = true;
  while (left > 0 && progressed) {
    progressed = false;
    for (const p of pending) {
      if (left > 0 && quota[p.collection] < p.count) {
        quota[p.collection]++;
        left--;
        progressed = true;
      }
    }
  }
  return quota;
}

export interface MigrationRunState {
  /** Per collection: ids that failed / were skipped, excluded from the run */
  skipped: Record<string, Set<string>>;
  /** Per collection: ids migrated in this session */
  migrated: Record<string, Set<string>>;
  failures: MigrationFailure[];
}

export const createRunState = (collections: string[]): MigrationRunState => ({
  skipped: Object.fromEntries(collections.map((c) => [c, new Set<string>()])),
  migrated: Object.fromEntries(collections.map((c) => [c, new Set<string>()])),
  failures: [],
});

export interface RunOptions {
  db: Firestore;
  archiveCollection: string;
  cursors: PendingCursor[];
  state: MigrationRunState;
  /** Max documents per collection (trial). Unlimited when omitted. */
  quota?: Record<string, number>;
  pageSize?: number;
  /** Called after every committed batch, with the original documents */
  onBatch?: (migrated: MigratedDoc[], originals: PendingDoc[]) => void;
  onFailure?: (failure: MigrationFailure) => void;
  /** Checked between batches (pause / abort) */
  shouldStop?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Runs the migration over the given cursors.
 * - transient errors are retried with backoff; if they persist, they are thrown
 *   (the UI pauses and the admin can resume)
 * - fatal errors (permissions) are thrown immediately
 * - any other error isolates the batch: documents are retried one by one and
 *   the ones that still fail are recorded in state.failures and skipped
 */
export async function runSignatureMigration(
  options: RunOptions,
): Promise<'done' | 'stopped'> {
  const {
    db,
    archiveCollection,
    cursors,
    state,
    quota,
    pageSize = MIGRATION_PAGE_SIZE,
    onBatch,
    onFailure,
    shouldStop,
    sleep = defaultSleep,
  } = options;

  const fail = (failure: MigrationFailure) => {
    state.skipped[failure.collection].add(failure.id);
    state.failures.push(failure);
    onFailure?.(failure);
  };

  const commit = async (name: string, docs: PendingDoc[]) => {
    const migrated = await withRetry(
      () => migrateDocs(db, name, archiveCollection, docs),
      sleep,
    );
    migrated.forEach((m) => state.migrated[name].add(m.id));
    onBatch?.(migrated, docs);
  };

  for (const cursor of cursors) {
    const name = cursor.collection;
    let done = 0;
    for (;;) {
      if (shouldStop?.()) return 'stopped';
      const left = quota ? (quota[name] ?? 0) - done : pageSize;
      if (left <= 0) break;

      const docs = await withRetry(
        () => cursor.next(state.skipped[name], Math.min(pageSize, left)),
        sleep,
      );
      if (!docs.length) break;

      // A document we already migrated is inline again: something rewrote it
      // (e.g. an outdated app build). Do not loop on it.
      const fresh: PendingDoc[] = [];
      for (const d of docs) {
        if (state.migrated[name].has(d.id)) {
          fail({
            collection: name,
            id: d.id,
            message: 'The inline signature reappeared after migration',
          });
        } else {
          fresh.push(d);
        }
      }
      if (!fresh.length) continue;

      try {
        await commit(name, fresh);
      } catch (e) {
        if (isFatalError(e) || isTransientError(e)) throw e;
        // Find the document(s) that break the batch
        for (const single of fresh) {
          try {
            await commit(name, [single]);
          } catch (e2) {
            if (isFatalError(e2) || isTransientError(e2)) throw e2;
            fail({
              collection: name,
              id: single.id,
              message: errorMessage(e2),
              code: errorCode(e2),
            });
          }
        }
      }
      done += fresh.length;
    }
  }
  return 'done';
}

/**
 * Marks the migration as finished: every client drops and re-downloads its
 * (now slim) caches once, see FirebaseDBModel.resetCachesAfterSignatureMigration.
 */
export async function finalizeSignatureMigration(
  db: Firestore,
  settingsCollection: string,
): Promise<number> {
  const settings = await getDocsFromServer(
    query(collection(db, settingsCollection)),
  );
  const now = Date.now();
  const batch = writeBatch(db);
  settings.docs.forEach((s) =>
    batch.update(s.ref, { signaturesMigratedAt: now, docUpdated: now }),
  );
  await batch.commit();
  return now;
}
