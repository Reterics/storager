import type { Firestore, WriteBatch } from 'firebase/firestore';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { getIndexedDBEntry, putIndexedDBEntry } from '../../utils/indexedDB.ts';

/**
 * Signatures are stored outside their parent documents (services, completions,
 * leases, leaseCompletions) so that list queries and the startup sync stay small.
 * The parent only keeps `signatureRef`, the id of a doc in this collection.
 * Signature docs are immutable: a new signature always gets a new ref.
 */
export const SIGNATURE_COLLECTION = 'signatures';
const LOCAL_STORE = 'signatures';

export interface SignatureDoc {
  image: string;
  /** Collection of the parent document */
  owner: string;
  /** Id of the parent document */
  ref: string;
  docUpdated: number;
  uid?: string;
  docShop?: string;
}

const memoryCache = new Map<string, string>();
const pending = new Map<string, Promise<string | null>>();

export const isInlineSignature = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('data:image');

export const createSignatureRef = (table: string, id: string) =>
  `${table}_${id}_${Date.now()}`;

export const buildSignatureDoc = (
  image: string,
  table: string,
  parent: { id?: unknown; uid?: unknown; docShop?: unknown },
): SignatureDoc => {
  const data: SignatureDoc = {
    image,
    owner: table,
    ref: String(parent.id ?? ''),
    docUpdated: Date.now(),
  };
  if (typeof parent.uid === 'string' && parent.uid) data.uid = parent.uid;
  if (typeof parent.docShop === 'string' && parent.docShop) {
    data.docShop = parent.docShop;
  }
  return data;
};

export async function cacheSignatureLocally(ref: string, image: string) {
  memoryCache.set(ref, image);
  try {
    await putIndexedDBEntry(LOCAL_STORE, { key: ref, image });
  } catch (e) {
    console.warn('Failed to cache signature locally', e);
  }
}

export async function storeSignature(
  db: Firestore,
  ref: string,
  data: SignatureDoc,
) {
  await setDoc(doc(db, SIGNATURE_COLLECTION, ref), data);
  await cacheSignatureLocally(ref, data.image);
}

export function storeSignatureInBatch(
  db: Firestore,
  batch: WriteBatch,
  ref: string,
  data: SignatureDoc,
) {
  batch.set(doc(db, SIGNATURE_COLLECTION, ref), data);
}

/**
 * Resolve a signature image: memory -> IndexedDB -> Firestore.
 * Returns null when it cannot be found (or the device is offline and it was never cached).
 */
export function loadSignature(
  db: Firestore,
  ref: string,
): Promise<string | null> {
  const cached = memoryCache.get(ref);
  if (cached) return Promise.resolve(cached);

  const inFlight = pending.get(ref);
  if (inFlight) return inFlight;

  const promise = (async () => {
    try {
      const local = await getIndexedDBEntry<{ image?: string }>(
        LOCAL_STORE,
        ref,
      );
      if (local?.image) {
        memoryCache.set(ref, local.image);
        return local.image;
      }
    } catch (e) {
      console.warn('Failed to read signature from local cache', e);
    }

    try {
      const snap = await getDoc(doc(db, SIGNATURE_COLLECTION, ref));
      const image = snap.exists()
        ? ((snap.data() as Partial<SignatureDoc>).image ?? null)
        : null;
      if (image) {
        await cacheSignatureLocally(ref, image);
      }
      return image;
    } catch (e) {
      console.error('Failed to load signature ' + ref, e);
      return null;
    }
  })().finally(() => pending.delete(ref));

  pending.set(ref, promise);
  return promise;
}
