import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Firestore } from 'firebase/firestore';
import {
  countMigratedOnServer,
  countPendingOnServer,
  filterMissesDocuments,
  createPendingCursor,
  createRunState,
  distributeTrial,
  finalizeSignatureMigration,
  runSignatureMigration,
  verifyMigratedDoc,
} from './signatureMigration';

/* ---------- in-memory Firestore fake ---------- */

type Data = Record<string, unknown>;
const store: Record<string, Map<string, Data>> = {};
const DELETE = { __delete: true };
let failIds = new Set<string>();
let commitError: { code: string; times: number } | null = null;

const table = (name: string) => (store[name] ??= new Map());

interface Constraint {
  type: string;
  field?: string;
  op?: string;
  value?: string;
  n?: number;
  id?: string;
}

const snapOf = (col: string, id: string, data: Data) => ({
  id,
  ref: { col, id },
  data: () => ({ ...data }),
  exists: () => true,
});

const runQuery = (q: { col: string; cs: Constraint[] }) => {
  let rows = [...table(q.col).entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const c of q.cs) {
    if (c.type === 'where') {
      rows = rows.filter(([, d]) => {
        const v = d[c.field as string];
        if (typeof v !== 'string') return false;
        if (c.op === '>') return v > c.value!;
        return c.op === '>=' ? v >= c.value! : v <= c.value!;
      });
    }
    if (c.type === 'startAfter') rows = rows.filter(([id]) => id > c.id!);
  }
  const lim = q.cs.find((c) => c.type === 'limit');
  if (lim) rows = rows.slice(0, lim.n);
  const docs = rows.map(([id, d]) => snapOf(q.col, id, d));
  return { docs, empty: docs.length === 0 };
};

vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, name: string) => ({ name }),
  doc: (_db: unknown, col: string, id: string) => ({ col, id }),
  documentId: () => '__name__',
  where: (field: string, op: string, value: string) => ({
    type: 'where',
    field,
    op,
    value,
  }),
  orderBy: () => ({ type: 'orderBy' }),
  limit: (n: number) => ({ type: 'limit', n }),
  startAfter: (s: { id: string }) => ({ type: 'startAfter', id: s.id }),
  query: (col: { name: string }, ...cs: Constraint[]) => ({
    col: col.name,
    cs,
  }),
  deleteField: () => DELETE,
  getDocsFromServer: vi.fn(async (q: { col: string; cs: Constraint[] }) =>
    runQuery(q),
  ),
  getCountFromServer: async (q: { col: string; cs: Constraint[] }) => {
    const all = runQuery({ ...q, cs: q.cs.filter((c) => c.type !== 'limit') });
    return { data: () => ({ count: all.docs.length }) };
  },
  getDocFromServer: async (ref: { col: string; id: string }) => {
    const data = table(ref.col).get(ref.id);
    return {
      exists: () => !!data,
      data: () => (data ? { ...data } : undefined),
    };
  },
  writeBatch: () => {
    const ops: (() => void)[] = [];
    const touched: string[] = [];
    return {
      set: (ref: { col: string; id: string }, data: Data) => {
        touched.push(ref.id);
        ops.push(() => table(ref.col).set(ref.id, { ...data }));
      },
      update: (ref: { col: string; id: string }, data: Data) => {
        touched.push(ref.id);
        ops.push(() => {
          const current = { ...table(ref.col).get(ref.id) };
          for (const [k, v] of Object.entries(data)) {
            if (v === DELETE) delete current[k];
            else current[k] = v;
          }
          table(ref.col).set(ref.id, current);
        });
      },
      commit: async () => {
        if (commitError && commitError.times > 0) {
          commitError.times--;
          throw { code: commitError.code, message: commitError.code };
        }
        if (touched.some((id) => failIds.has(id))) {
          throw { code: 'invalid-argument', message: 'bad document' };
        }
        ops.forEach((op) => op());
      },
    };
  },
}));

vi.mock('../../database/firebase/signatures.ts', () => ({
  SIGNATURE_COLLECTION: 'signatures',
  isInlineSignature: (v: unknown) =>
    typeof v === 'string' && v.startsWith('data:image'),
}));

/* ---------- helpers ---------- */

const db = {} as Firestore;
const img = (n: number | string) => `data:image/png;base64,IMG${n}`;
const sleep = vi.fn(async () => {});

const seed = (col: string, count: number, from = 1) => {
  for (let i = from; i < from + count; i++) {
    table(col).set(String(i).padStart(4, '0'), {
      id: String(i),
      client_name: 'C' + i,
      signature: img(`${col}${i}`),
      docShop: 'shop1',
    });
  }
};

const inlineLeft = (col: string) =>
  [...table(col).values()].filter(
    (d) => typeof d.signature === 'string' && d.signature.startsWith('data:'),
  ).length;

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  failIds = new Set();
  commitError = null;
  sleep.mockClear();
});

/* ---------- tests ---------- */

describe('signature migration', () => {
  it('counts only documents with an inline signature', async () => {
    seed('services', 3);
    table('services').set('9999', { signatureRef: 'x' });
    table('services').set('9998', { signature: 'https://example/sig.png' });
    expect(await countPendingOnServer(db, 'services')).toBe(3);
  });

  it('counts already migrated documents', async () => {
    seed('services', 2);
    table('services').set('9999', { signatureRef: 'services_9999_migrated' });
    table('services').set('9998', { signatureRef: '' });
    expect(await countMigratedOnServer(db, 'services')).toBe(1);
  });

  it('does not blame the filter for stale local copies of migrated docs', () => {
    // After a trial: 5 cached inline, 3 pending + 2 migrated on the server
    expect(filterMissesDocuments(5, 3, 2)).toBe(false);
    // Filter unusable: finds nothing although the cache has inline docs
    expect(filterMissesDocuments(5, 0, 2)).toBe(true);
  });

  it('migrates every inline signature in filtered mode', async () => {
    seed('services', 45);
    table('services').set('9999', { id: '9999', signatureRef: 'old' });
    const state = createRunState(['services']);
    const result = await runSignatureMigration({
      db,
      archiveCollection: 'archive',
      cursors: [createPendingCursor(db, 'services', 'filtered')],
      state,
      sleep,
    });

    expect(result).toBe('done');
    expect(inlineLeft('services')).toBe(0);
    expect(state.migrated.services.size).toBe(45);
    const parent = table('services').get('0007')!;
    expect(parent.signature).toBeUndefined();
    expect(parent.signatureRef).toBe('services_0007_migrated');
    expect(parent.client_name).toBe('C7');
    const sig = table('signatures').get('services_0007_migrated')!;
    expect(sig).toMatchObject({
      image: img('services7'),
      owner: 'services',
      ref: '0007',
      docShop: 'shop1',
      migrated: true,
    });
    // Untouched document without an inline signature
    expect(table('services').get('9999')!.signatureRef).toBe('old');
  });

  it('terminates and skips a document that always fails', async () => {
    seed('services', 30);
    failIds = new Set(['0005']);
    const state = createRunState(['services']);
    const onFailure = vi.fn();
    const result = await runSignatureMigration({
      db,
      archiveCollection: 'archive',
      cursors: [createPendingCursor(db, 'services', 'filtered')],
      state,
      onFailure,
      sleep,
    });

    expect(result).toBe('done');
    expect(inlineLeft('services')).toBe(1);
    expect(state.migrated.services.size).toBe(29);
    expect(state.failures).toEqual([
      expect.objectContaining({ collection: 'services', id: '0005' }),
    ]);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('terminates when more documents fail than fit on a page', async () => {
    seed('services', 30);
    failIds = new Set(
      Array.from({ length: 25 }, (_, i) => String(i + 1).padStart(4, '0')),
    );
    const state = createRunState(['services']);
    await runSignatureMigration({
      db,
      archiveCollection: 'archive',
      cursors: [createPendingCursor(db, 'services', 'filtered')],
      state,
      pageSize: 10,
      sleep,
    });
    expect(state.failures).toHaveLength(25);
    expect(state.migrated.services.size).toBe(5);
    expect(inlineLeft('services')).toBe(25);
  });

  it('uses docParent as ref for archive copies', async () => {
    table('archive').set('a1', {
      id: 'a1',
      docParent: '0042',
      signature: img('arch'),
    });
    const state = createRunState(['archive']);
    await runSignatureMigration({
      db,
      archiveCollection: 'archive',
      cursors: [createPendingCursor(db, 'archive', 'filtered')],
      state,
      sleep,
    });
    expect(table('signatures').get('archive_a1_migrated')!.ref).toBe('0042');
  });

  it('runs a trial quota then continues without losing rows (scan mode)', async () => {
    seed('services', 45);
    seed('completions', 3);
    // Interleave already migrated documents for the scan
    table('services').set('0010', { id: '10', signatureRef: 'old' });
    const collections = ['services', 'completions'];
    const state = createRunState(collections);
    const quota = distributeTrial(
      [
        { collection: 'services', count: 44 },
        { collection: 'completions', count: 3 },
      ],
      10,
    );
    expect(quota).toEqual({ services: 7, completions: 3 });

    const batches: string[][] = [];
    await runSignatureMigration({
      db,
      archiveCollection: 'archive',
      cursors: collections.map((c) => createPendingCursor(db, c, 'scan')),
      state,
      quota,
      onBatch: (m) => batches.push(m.map((x) => x.id)),
      sleep,
    });
    expect(state.migrated.services.size).toBe(7);
    expect(state.migrated.completions.size).toBe(3);
    expect(inlineLeft('services')).toBe(44 - 7);

    await runSignatureMigration({
      db,
      archiveCollection: 'archive',
      cursors: collections.map((c) => createPendingCursor(db, c, 'scan')),
      state,
      sleep,
    });
    expect(inlineLeft('services')).toBe(0);
    expect(inlineLeft('completions')).toBe(0);
    expect(state.migrated.services.size).toBe(44);
  });

  it('scan mode with a small page size does not drop pending rows', async () => {
    seed('services', 25);
    const cursor = createPendingCursor(db, 'services', 'scan');
    const first = await cursor.next(new Set(), 3);
    const rest = await cursor.next(new Set(), 100);
    const ids = [...first, ...rest].map((d) => d.id);
    expect(new Set(ids).size).toBe(25);
  });

  it('stops immediately on permission errors', async () => {
    seed('services', 5);
    commitError = { code: 'permission-denied', times: 99 };
    await expect(
      runSignatureMigration({
        db,
        archiveCollection: 'archive',
        cursors: [createPendingCursor(db, 'services', 'filtered')],
        state: createRunState(['services']),
        sleep,
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    expect(inlineLeft('services')).toBe(5);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries transient errors with backoff', async () => {
    seed('services', 5);
    commitError = { code: 'unavailable', times: 2 };
    const state = createRunState(['services']);
    await runSignatureMigration({
      db,
      archiveCollection: 'archive',
      cursors: [createPendingCursor(db, 'services', 'filtered')],
      state,
      sleep,
    });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(inlineLeft('services')).toBe(0);
    expect(state.failures).toHaveLength(0);
  });

  it('throws persistent transient errors so the run can be resumed', async () => {
    seed('services', 5);
    commitError = { code: 'unavailable', times: 99 };
    await expect(
      runSignatureMigration({
        db,
        archiveCollection: 'archive',
        cursors: [createPendingCursor(db, 'services', 'filtered')],
        state: createRunState(['services']),
        sleep,
      }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(inlineLeft('services')).toBe(5);
  });

  it('honours shouldStop between batches', async () => {
    seed('services', 50);
    let batches = 0;
    const state = createRunState(['services']);
    const result = await runSignatureMigration({
      db,
      archiveCollection: 'archive',
      cursors: [createPendingCursor(db, 'services', 'filtered')],
      state,
      onBatch: () => batches++,
      shouldStop: () => batches >= 1,
      sleep,
    });
    expect(result).toBe('stopped');
    expect(state.migrated.services.size).toBe(20);
  });

  it('verifies a migrated document round trip', async () => {
    seed('services', 1);
    const state = createRunState(['services']);
    await runSignatureMigration({
      db,
      archiveCollection: 'archive',
      cursors: [createPendingCursor(db, 'services', 'filtered')],
      state,
      sleep,
    });
    const ref = 'services_0001_migrated';
    expect(
      await verifyMigratedDoc(db, 'services', '0001', ref, img('services1')),
    ).toBeNull();
    expect(
      await verifyMigratedDoc(db, 'services', '0001', ref, img('other')),
    ).toMatch(/differs/);
  });

  it('finalize marks every settings document', async () => {
    table('settings').set('s1', { companyName: 'X' });
    const marker = await finalizeSignatureMigration(db, 'settings');
    expect(table('settings').get('s1')).toMatchObject({
      companyName: 'X',
      signaturesMigratedAt: marker,
      docUpdated: marker,
    });
  });
});
