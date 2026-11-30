import { describe, it, expect, vi, beforeEach } from 'vitest';
import { doc, getDoc, setDoc, writeBatch } from 'firebase/firestore';
import FirebaseDBModel from './FirebaseDBModel';
import { loadSignature } from './signatures';
import {
  getIndexedDBEntry,
  putIndexedDBEntry,
  saveToIndexedDB,
} from '../../utils/indexedDB';

const DELETE = { __delete: true };

vi.mock('firebase/app', () => ({ initializeApp: vi.fn() }));
vi.mock('firebase/firestore', () => ({
  getFirestore: vi.fn(() => ({})),
  collection: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  getDocs: vi.fn(),
  doc: vi.fn((_db: unknown, table: string, id: string) => ({
    path: `${table}/${id}`,
  })),
  getDoc: vi.fn(),
  setDoc: vi.fn().mockResolvedValue(undefined),
  addDoc: vi.fn(),
  deleteDoc: vi.fn(),
  deleteField: vi.fn(() => DELETE),
  writeBatch: vi.fn(),
}));
vi.mock('../../utils/indexedDB', () => ({
  persistedStores: ['services', 'completions', 'archive', 'mtime', 'deleted'],
  loadFromIndexedDB: vi.fn(),
  saveToIndexedDB: vi.fn().mockResolvedValue(undefined),
  getIndexedDBEntry: vi.fn().mockResolvedValue(null),
  putIndexedDBEntry: vi.fn().mockResolvedValue(undefined),
}));

const IMAGE = 'data:image/jpeg;base64,AAAA';

const createModel = () =>
  new FirebaseDBModel({ signatureCollections: ['services', 'completions'] });

describe('signature externalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('moves an inline signature into the signatures collection on update', async () => {
    const model = createModel();
    const item = { id: '00675', client_name: 'A', signature: IMAGE };

    await model.update(item, 'services');

    const calls = vi.mocked(setDoc).mock.calls;
    expect(calls).toHaveLength(2);
    // Signature is written first
    const [sigRef, sigData] = calls[0];
    expect((sigRef as unknown as { path: string }).path).toMatch(
      /^signatures\/services_00675_\d+$/,
    );
    expect(sigData).toMatchObject({
      image: IMAGE,
      owner: 'services',
      ref: '00675',
    });
    // Parent drops the image and points to it
    const parentData = calls[1][1] as Record<string, unknown>;
    expect(parentData.signature).toBe(DELETE);
    expect(parentData.signatureRef).toMatch(/^services_00675_\d+$/);
    expect(item).not.toHaveProperty('signature');
    expect((item as Record<string, unknown>).signatureRef).toBe(
      parentData.signatureRef,
    );
    expect(model.getCachedEntry('00675', 'services')).not.toHaveProperty(
      'signature',
    );
    expect(putIndexedDBEntry).toHaveBeenCalledWith('signatures', {
      key: parentData.signatureRef,
      image: IMAGE,
    });
  });

  it('migrates a legacy inline signature when an old form is edited', async () => {
    const model = createModel();
    model.updateCache('services', [
      { id: '1', client_name: 'old', signature: IMAGE },
    ]);

    // Edit modal works on a copy of the cached entry, signature included
    await model.update(
      { id: '1', client_name: 'new', signature: IMAGE },
      'services',
    );

    expect(model.getCachedEntry('1', 'services')).toMatchObject({
      client_name: 'new',
    });
    expect(model.getCachedEntry('1', 'services')).not.toHaveProperty(
      'signature',
    );
    // The cached copy must point to the newly stored signature
    expect(model.getCachedEntry('1', 'services')?.signatureRef).toMatch(
      /^services_1_\d+$/,
    );
  });

  it('points the cached entry to a new signature when a form is re-signed', async () => {
    const model = createModel();
    model.updateCache('services', [
      { id: '5', client_name: 'x', signatureRef: 'services_5_old' },
    ]);

    await model.update(
      {
        id: '5',
        client_name: 'x',
        signatureRef: 'services_5_old',
        signature: IMAGE,
      },
      'services',
    );

    const cached = model.getCachedEntry('5', 'services');
    expect(cached?.signatureRef).not.toBe('services_5_old');
    expect(cached?.signatureRef).toMatch(/^services_5_\d+$/);
  });

  it('keeps the signature inline when storing it separately fails', async () => {
    const model = createModel();
    vi.mocked(setDoc)
      .mockRejectedValueOnce(new Error('permission-denied'))
      .mockResolvedValueOnce(undefined);
    const item = { id: '2', signature: IMAGE };

    await model.update(item, 'services');

    const parentData = vi.mocked(setDoc).mock.calls[1][1] as Record<
      string,
      unknown
    >;
    expect(parentData.signature).toBe(IMAGE);
    expect(parentData).not.toHaveProperty('signatureRef');
    expect(item.signature).toBe(IMAGE);
  });

  it('does not touch collections without signatures', async () => {
    const model = createModel();
    await model.update({ id: '3', signature: IMAGE }, 'items');

    expect(setDoc).toHaveBeenCalledTimes(1);
    expect(vi.mocked(setDoc).mock.calls[0][1]).toMatchObject({
      signature: IMAGE,
    });
  });

  it('writes signature and parent in the same batch on updateAll', async () => {
    const batch = {
      set: vi.fn(),
      commit: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(writeBatch).mockReturnValue(
      batch as unknown as ReturnType<typeof writeBatch>,
    );
    const model = createModel();

    await model.updateAll(
      [
        { id: 'a_cd', signature: IMAGE },
        { id: 'b_cd', description: 'no signature' },
      ],
      'completions',
    );

    const paths = batch.set.mock.calls.map(
      (c) => (c[0] as { path: string }).path,
    );
    expect(paths[0]).toMatch(/^signatures\/completions_a_cd_\d+$/);
    expect(paths.slice(1)).toEqual(['completions/a_cd', 'completions/b_cd']);
    expect(batch.commit).toHaveBeenCalledTimes(1);
    expect(model.getCachedEntry('a_cd', 'completions')).not.toHaveProperty(
      'signature',
    );
  });
});

describe('updateAll failure', () => {
  it('keeps the inline signature when the batch commit fails', async () => {
    vi.clearAllMocks();
    const batch = {
      set: vi.fn(),
      commit: vi.fn().mockRejectedValue(new Error('offline')),
    };
    vi.mocked(writeBatch).mockReturnValue(
      batch as unknown as ReturnType<typeof writeBatch>,
    );
    const model = createModel();
    const item = { id: 'x_cd', signature: IMAGE };

    await expect(model.updateAll([item], 'completions')).rejects.toThrow(
      'offline',
    );
    expect(item.signature).toBe(IMAGE);
    expect(item).not.toHaveProperty('signatureRef');
    expect(putIndexedDBEntry).not.toHaveBeenCalled();
  });
});

describe('loadSignature', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prefers the local IndexedDB copy', async () => {
    vi.mocked(getIndexedDBEntry).mockResolvedValueOnce({ image: IMAGE });

    await expect(loadSignature({} as never, 'local_ref')).resolves.toBe(IMAGE);
    expect(getDoc).not.toHaveBeenCalled();
  });

  it('falls back to Firestore and caches the result', async () => {
    vi.mocked(getDoc).mockResolvedValueOnce({
      exists: () => true,
      data: () => ({ image: IMAGE }),
    } as never);

    await expect(loadSignature({} as never, 'remote_ref')).resolves.toBe(IMAGE);
    expect(doc).toHaveBeenCalledWith({}, 'signatures', 'remote_ref');
    expect(putIndexedDBEntry).toHaveBeenCalledWith('signatures', {
      key: 'remote_ref',
      image: IMAGE,
    });
    // Second call is served from memory
    await loadSignature({} as never, 'remote_ref');
    expect(getDoc).toHaveBeenCalledTimes(1);
  });

  it('returns null for a missing signature', async () => {
    vi.mocked(getDoc).mockResolvedValueOnce({
      exists: () => false,
      data: () => undefined,
    } as never);

    await expect(loadSignature({} as never, 'missing_ref')).resolves.toBe(null);
  });
});

describe('resetCachesAfterSignatureMigration', () => {
  const KEY =
    (import.meta.env.VITE_INDEXED_DB || 'storagerDB') + '.signaturesMigratedAt';

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('clears persisted caches and mtime before storing the marker', async () => {
    const model = createModel();
    model.updateCache('services', [{ id: '1', signature: IMAGE }]);
    model.updateCache('deleted', [{ id: '9', signature: IMAGE }]);
    const order: string[] = [];
    vi.mocked(saveToIndexedDB).mockImplementation(async (store) => {
      order.push(store + ':' + localStorage.getItem(KEY));
    });

    await expect(
      model.resetCachesAfterSignatureMigration(123, ['services']),
    ).resolves.toBe(true);

    expect(saveToIndexedDB).toHaveBeenCalledWith('services', []);
    expect(order).toEqual(['services:null', 'mtime:null', 'deleted:null']);
    expect(localStorage.getItem(KEY)).toBe('123');
    expect(model.getMTime('services')).toBe(0);
    expect(model.getCachedEntry('9', 'deleted')).not.toHaveProperty(
      'signature',
    );
    // Same marker again: no reset
    await expect(
      model.resetCachesAfterSignatureMigration(123, ['services']),
    ).resolves.toBe(false);
  });

  it('does not store the marker when clearing fails, so it retries', async () => {
    const model = createModel();
    vi.mocked(saveToIndexedDB).mockRejectedValueOnce(new Error('quota'));

    await model.resetCachesAfterSignatureMigration(456, ['services']);

    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('does nothing without a marker', async () => {
    const model = createModel();
    await expect(
      model.resetCachesAfterSignatureMigration(undefined, ['services']),
    ).resolves.toBe(false);
    expect(saveToIndexedDB).not.toHaveBeenCalled();
  });
});
