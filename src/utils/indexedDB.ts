// Open or create the database
import type { CommonCollectionData, TTLData } from '../interfaces/firebase.ts';

const storageDBName = import.meta.env.VITE_INDEXED_DB || 'storagerDB';

export const persistedStores = [
  'shops',
  'deleted',
  'items',
  'parts',
  'services',
  'completions',
  'settings',
  'users',
  'archive',
  'types',
  'mtime',
  'ttl',
  'leases',
  'leaseCompletions',
  'images',
  'backup',
  'logs',
  'invoices',
  'transactions',
  'signatures',
];

export function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(storageDBName, 8);
    const stores = persistedStores;
    request.onupgradeneeded = function (event: IDBVersionChangeEvent) {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      const db = event.target?.result;
      stores.forEach((storeName) => {
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, {
            keyPath: 'key',
            autoIncrement: true,
          });
        }
      });
    };

    request.onblocked = function () {
      // An older tab still holds a connection to the previous version; the
      // open completes once that tab closes (or reloads).
      console.warn(
        'IndexedDB upgrade is blocked by another open tab of this app. Close other tabs to continue.',
      );
    };

    request.onsuccess = function (event) {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      const db = event.target?.result as IDBDatabase;
      // Let future version upgrades from a newer tab proceed instead of blocking
      db.onversionchange = () => db.close();
      resolve(db);
    };

    request.onerror = function (event) {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      reject(event.target?.error);
    };
  });
}

// Save data to IndexedDB
export async function saveToIndexedDB(
  key: string,
  data: CommonCollectionData[] | TTLData,
) {
  const db = await openDatabase();
  return await new Promise<void>((resolve, reject) => {
    if (!data || !key) {
      return resolve();
    }
    const transaction = db.transaction([key], 'readwrite');
    const store = transaction.objectStore(key);

    const clearRequest = store.clear();

    clearRequest.onsuccess = () => {
      if (Array.isArray(data)) {
        data.forEach((item) => {
          const request = store.put(item);

          request.onerror = function (event) {
            console.error(
              'Error storing item:',
              (event.target as IDBRequest).error,
              item,
            );
            // Optionally handle individual item errors
          };
        });
      } else if (data) {
        const request = store.put({ ...data, key: key });

        request.onerror = function (event) {
          console.error(
            'Error storing item:',
            (event.target as IDBRequest).error,
          );
          // Optionally handle individual item errors
        };
      } else {
        console.error(key, data);
      }
    };

    clearRequest.onerror = (event: Event) => {
      const error = (event.target as IDBRequest).error;
      console.error('Error clearing the store:', error);
      reject(error);
    };

    transaction.oncomplete = function () {
      resolve();
    };

    transaction.onerror = function (event) {
      const error = (event.target as IDBTransaction).error;
      reject(error);
    };
  });
}

// Load data from IndexedDB
export async function loadFromIndexedDB(key: string) {
  const db = await openDatabase();
  return await new Promise((resolve, reject) => {
    const transaction = db.transaction([key], 'readonly');
    const store = transaction.objectStore(key);
    const request =
      key !== 'mtime' && key !== 'ttl' ? store.getAll() : store.get(key);

    request.onsuccess = function (event) {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      const result_1 = event.target?.result;
      resolve(result_1 ? result_1 : null);
    };

    request.onerror = function (event_1) {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      reject(event_1.target?.error);
    };
  });
}

// Read a single entry by key (for stores holding individually keyed records)
export async function getIndexedDBEntry<T = unknown>(
  storeName: string,
  key: string,
): Promise<T | null> {
  const db = await openDatabase();
  return await new Promise<T | null>((resolve, reject) => {
    const request = db
      .transaction([storeName], 'readonly')
      .objectStore(storeName)
      .get(key);
    request.onsuccess = () => resolve((request.result as T) ?? null);
    request.onerror = () => reject(request.error);
  });
}

// Insert or replace a single entry without clearing the rest of the store
export async function putIndexedDBEntry(
  storeName: string,
  value: { key: string; [k: string]: unknown },
): Promise<void> {
  const db = await openDatabase();
  return await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction([storeName], 'readwrite');
    transaction.objectStore(storeName).put(value);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}
