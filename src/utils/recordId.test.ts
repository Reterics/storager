import { describe, it, expect, vi } from 'vitest';
import type {
  ContextDataValueType,
  DBContextType,
} from '../interfaces/firebase.ts';
import type { Shop } from '../interfaces/interfaces.ts';
import { computeNextId, resolveRecordId } from './recordId.ts';

const makeDb = (remote: unknown = null) =>
  ({
    getRemoteEntry: vi.fn().mockResolvedValue(remote),
    getNextId: vi.fn().mockResolvedValue('00099'),
  }) as unknown as DBContextType & {
    getRemoteEntry: ReturnType<typeof vi.fn>;
    getNextId: ReturnType<typeof vi.fn>;
  };

describe('computeNextId', () => {
  const shops = [{ id: 'shop1' }] as Shop[];

  it('uses the server max when it is above the local cache', async () => {
    const getServerMax = vi.fn().mockResolvedValue(120);
    const id = await computeNextId({
      local: [{ id: '00003' }, { id: 'abc' }],
      deleted: [{ id: '00009' }] as ContextDataValueType[],
      shops,
      shopId: 'shop1',
      getServerMax,
      isTakenRemotely: () => Promise.resolve(false),
    });
    expect(id).toBe('00121');
    // The server is only asked for ids above the highest one known locally
    expect(getServerMax).toHaveBeenCalledWith(9);
  });

  it('steps past ids that are taken on the server', async () => {
    const taken = new Set(['00004', '00005']);
    const isTakenRemotely = vi.fn((id: string) =>
      Promise.resolve(taken.has(id)),
    );
    const id = await computeNextId({
      local: [{ id: '00003' }],
      deleted: [],
      shops,
      shopId: 'shop1',
      getServerMax: () => Promise.resolve(0),
      isTakenRemotely,
    });
    expect(id).toBe('00006');
    expect(isTakenRemotely).toHaveBeenCalledTimes(3);
  });

  it('falls back to local data when the server is unreachable', async () => {
    const id = await computeNextId({
      local: [{ id: '00003' }],
      deleted: [],
      shops,
      shopId: 'shop1',
      floor: 7,
      getServerMax: () => Promise.resolve(null),
      isTakenRemotely: () => Promise.resolve(undefined),
    });
    expect(id).toBe('00008');
  });
});

describe('resolveRecordId', () => {
  it('keeps the id of a new record when the server has no such doc', async () => {
    const db = makeDb(null);
    const id = await resolveRecordId(
      db,
      'services',
      { id: '00010', client_name: 'Anna' },
      [],
      'shop1',
    );
    expect(id).toBe('00010');
    expect(db.getRemoteEntry).toHaveBeenCalledWith('services', '00010');
    expect(db.getNextId).not.toHaveBeenCalled();
  });

  it('keeps the id when the server is unreachable (offline fallback)', async () => {
    const db = makeDb(undefined);
    const id = await resolveRecordId(
      db,
      'services',
      { id: '00010', client_name: 'Anna' },
      [],
    );
    expect(id).toBe('00010');
  });

  it('takes a new id when an uncached record already uses it on the server', async () => {
    const db = makeDb({ id: '00010', client_name: 'Béla' });
    const id = await resolveRecordId(
      db,
      'services',
      { id: '00010', client_name: 'Anna' },
      [],
      'shop1',
    );
    expect(id).toBe('00099');
    expect(db.getNextId).toHaveBeenCalledWith('services', 'shop1', 10);
  });

  it('takes a new id when the server doc is soft-deleted', async () => {
    const db = makeDb({ id: '00010', client_name: 'Anna', deleted: true });
    const id = await resolveRecordId(
      db,
      'leases',
      { id: '00010', client_name: 'Anna' },
      [],
    );
    expect(id).toBe('00099');
  });

  it('takes a new id for a new record even if the existing doc has no client name', async () => {
    const db = makeDb({ id: '00010' });
    const id = await resolveRecordId(
      db,
      'services',
      { id: '00010', client_name: 'Anna' },
      [],
    );
    expect(id).toBe('00099');
  });

  it('keeps the id on a repeated save of the same new record', async () => {
    const db = makeDb({ id: '00010', client_name: 'Anna ' });
    const id = await resolveRecordId(
      db,
      'services',
      { id: '00010', client_name: 'anna' },
      [],
    );
    expect(id).toBe('00010');
  });

  it('uses the local item first without a server round-trip', async () => {
    const db = makeDb(null);
    const id = await resolveRecordId(
      db,
      'services',
      { id: '00010', client_name: 'Anna' },
      [{ id: '00010', client_name: 'Béla' }],
    );
    expect(id).toBe('00099');
    expect(db.getRemoteEntry).not.toHaveBeenCalled();
  });

  it('edits keep their id when the client name is unchanged', async () => {
    const db = makeDb();
    const id = await resolveRecordId(
      db,
      'services',
      { id: '00010', client_name: 'Anna', onUpdate: true },
      [{ id: '00010', client_name: 'Anna' }],
    );
    expect(id).toBe('00010');
  });

  it('edits with a changed client name follow the confirm answer', async () => {
    const local = [{ id: '00010', client_name: 'Anna' }];
    const record = { id: '00010', client_name: 'Béla', onUpdate: true };

    const declined = await resolveRecordId(
      makeDb(),
      'services',
      record,
      local,
      undefined,
      () => Promise.resolve(false),
    );
    expect(declined).toBe('00010');

    const accepted = await resolveRecordId(
      makeDb(),
      'services',
      record,
      local,
      undefined,
      () => Promise.resolve(true),
    );
    expect(accepted).toBe('00099');
  });
});
