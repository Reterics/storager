import type {
  ContextDataValueType,
  DBContextType,
} from '../interfaces/firebase.ts';
import type { Shop } from '../interfaces/interfaces.ts';
import { compareNormalizedStrings, generateServiceId } from './data.ts';

/**
 * Next free numeric id: above the local cache, the server maximum and `floor`,
 * then confirmed free on the server (the max query relies on zero-padded ids).
 * `getServerMax` returns null and `isTakenRemotely` returns undefined when the
 * server cannot be reached; then the local data decides (saving is never blocked).
 */
export const computeNextId = async ({
  local,
  deleted,
  shops,
  shopId,
  floor = 0,
  getServerMax,
  isTakenRemotely,
  maxAttempts = 5,
}: {
  local: { id: string }[];
  deleted: ContextDataValueType[];
  shops?: Shop[];
  shopId?: string;
  floor?: number;
  /** Highest id on the server above the given local maximum */
  getServerMax: (localMax: number) => Promise<number | null>;
  isTakenRemotely: (id: string) => Promise<boolean | undefined>;
  maxAttempts?: number;
}): Promise<string> => {
  const localMax = [...local, ...deleted]
    .filter((item) => /^\d+$/.test(item.id))
    .reduce((max, item) => Math.max(max, parseInt(item.id, 10)), floor);
  const serverMax = await getServerMax(localMax);
  let nextFloor = Math.max(floor, serverMax ?? 0);
  let id = generateServiceId(local, shopId, shops, deleted, nextFloor);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!(await isTakenRemotely(id))) {
      break;
    }
    nextFloor = parseInt(id, 10);
    id = generateServiceId(local, shopId, shops, deleted, nextFloor);
  }
  return id;
};

interface IdentifiableRecord {
  id: string;
  client_name?: string;
  onUpdate?: boolean;
  deleted?: boolean;
}

/**
 * Decides which id a service or lease is saved under.
 *
 * Only the last 6 months are cached locally, so an id that looks free locally
 * is checked on the server before it is used.
 *
 * - New record: keeps its id unless another record (or a soft-deleted one)
 *   already uses it on the server; then the next free id is taken.
 * - Edit: keeps its id unless the client name changed and `confirmNewId`
 *   approves saving it as a new record (no callback = always approve).
 */
export const resolveRecordId = async (
  dbContext: DBContextType,
  key: 'services' | 'leases',
  record: IdentifiableRecord,
  localItems: IdentifiableRecord[],
  shopId?: string,
  confirmNewId?: () => Promise<boolean>,
): Promise<string> => {
  const existing =
    localItems.find((item) => item.id === record.id) ??
    ((await dbContext.getRemoteEntry(key, record.id)) as
      | IdentifiableRecord
      | null
      | undefined);

  if (!existing) {
    return record.id;
  }

  const existingName = existing.client_name || '';
  const newName = record.client_name || '';
  const floor = parseInt(record.id, 10) || 0;

  if (!record.onUpdate) {
    // A repeated save of the same new record must not create a duplicate
    if (!existing.deleted && compareNormalizedStrings(existingName, newName)) {
      return record.id;
    }
    return dbContext.getNextId(key, shopId, floor);
  }

  if (
    existingName &&
    newName &&
    !compareNormalizedStrings(existingName, newName) &&
    (!confirmNewId || (await confirmNewId()))
  ) {
    return dbContext.getNextId(key, shopId, floor);
  }
  return record.id;
};
