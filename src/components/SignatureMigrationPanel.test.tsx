import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import SignatureMigrationPanel from './SignatureMigrationPanel';
import { DBContext } from '../database/DBContext';
import type { DBContextType } from '../interfaces/firebase';
import * as migration from '../utils/migrations/signatureMigration';

vi.mock('../database/firebase/config.ts', () => ({
  db: {},
  firebaseCollections: {
    services: 'services',
    completions: 'completions',
    leases: 'leases',
    leaseCompletions: 'leaseCompletions',
    archive: 'archive',
    settings: 'settings',
  },
}));

vi.mock('../utils/useSignatureImage.ts', () => ({
  useSignatureImage: () => ({
    image: 'data:image/png;base64,X',
    loading: false,
  }),
}));

vi.mock('../utils/migrations/signatureMigration.ts', async (orig) => {
  const actual = await orig<typeof migration>();
  return {
    ...actual,
    countPendingOnServer: vi.fn(),
    countMigratedOnServer: vi.fn(),
    createPendingCursor: vi.fn((_db, name, mode) => ({
      collection: name,
      mode,
    })),
    runSignatureMigration: vi.fn(),
    verifyMigratedDoc: vi.fn(),
    finalizeSignatureMigration: vi.fn(),
  };
});

const m = vi.mocked(migration);

const renderPanel = (role = 'admin', services: unknown[] = []) =>
  render(
    <DBContext.Provider
      value={
        {
          data: {
            currentUser: { id: 'u', role },
            settings: {},
            services,
            completions: [],
            leases: [],
            leaseCompletions: [],
            archive: [],
          },
        } as unknown as DBContextType
      }
    >
      <SignatureMigrationPanel />
    </DBContext.Provider>,
  );

describe('SignatureMigrationPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.countPendingOnServer.mockImplementation(async (_db, name) =>
      name === 'services' ? 12 : name === 'completions' ? 3 : 0,
    );
    m.countMigratedOnServer.mockResolvedValue(0);
    m.verifyMigratedDoc.mockResolvedValue(null);
    m.finalizeSignatureMigration.mockResolvedValue(1);
  });

  it('renders nothing for non-admin users', () => {
    renderPanel('user');
    expect(screen.queryByTestId('signatureMigrationPanel')).toBeNull();
  });

  it('scans, runs a verified trial, then migrates the rest and finalizes', async () => {
    m.runSignatureMigration
      // trial
      .mockImplementationOnce(async (opts) => {
        expect(opts.quota).toEqual({
          services: 7,
          completions: 3,
          leases: 0,
          leaseCompletions: 0,
          archive: 0,
        });
        const docs = [
          {
            collection: 'services',
            id: '1',
            ref: 'services_1_migrated',
            bytes: 10,
          },
          {
            collection: 'completions',
            id: '2',
            ref: 'completions_2_migrated',
            bytes: 10,
          },
        ];
        opts.onBatch?.(docs, [
          { id: '1', data: { signature: 'data:image/a' } },
          { id: '2', data: { signature: 'data:image/b' } },
        ]);
        return 'done';
      })
      // full run
      .mockImplementationOnce(async (opts) => {
        opts.onBatch?.(
          Array.from({ length: 13 }, (_, i) => ({
            collection: 'services',
            id: 'x' + i,
            ref: 'r' + i,
            bytes: 1,
          })),
          [],
        );
        return 'done';
      });
    // Recount after the run: nothing left
    renderPanel();

    fireEvent.click(screen.getByTestId('migrationScan'));
    await screen.findByTestId('migrationTrial');
    expect(screen.getByTestId('migrationTrial').textContent).toContain('10');

    fireEvent.click(screen.getByTestId('migrationTrial'));
    await screen.findByTestId('migrationContinue');
    expect(screen.getAllByText('Verified')).toHaveLength(2);
    expect(m.verifyMigratedDoc).toHaveBeenCalledWith(
      {},
      'services',
      '1',
      'services_1_migrated',
      'data:image/a',
    );

    const cont = screen.getByTestId('migrationContinue') as HTMLButtonElement;
    expect(cont.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('checkRules'));
    fireEvent.click(screen.getByTestId('checkClients'));
    expect(cont.disabled).toBe(false);

    m.countPendingOnServer.mockResolvedValue(0);
    fireEvent.click(cont);
    fireEvent.click(screen.getByText('Migrate'));

    await screen.findByTestId('migrationReload');
    expect(m.finalizeSignatureMigration).toHaveBeenCalledWith({}, 'settings');
  });

  it('falls back to a scan when the local cache has more than the server filter', async () => {
    m.countPendingOnServer.mockResolvedValue(0);
    renderPanel('admin', [{ id: '1', signature: 'data:image/png;base64,A' }]);
    fireEvent.click(screen.getByTestId('migrationScan'));
    await screen.findByText(
      'Server filter missed documents, the whole collection will be scanned',
    );
    expect(screen.getByTestId('migrationTrial').textContent).toContain('1');
  });

  it('trusts the server after a trial left stale inline copies in the cache', async () => {
    // 2 cached inline services: 1 still pending, 1 migrated by the trial
    m.countPendingOnServer.mockImplementation(async (_db, name) =>
      name === 'services' ? 1 : 0,
    );
    m.countMigratedOnServer.mockResolvedValue(1);
    renderPanel('admin', [
      { id: '1', signature: 'data:image/png;base64,A' },
      { id: '2', signature: 'data:image/png;base64,B' },
    ]);
    fireEvent.click(screen.getByTestId('migrationScan'));
    const trial = await screen.findByTestId('migrationTrial');
    expect(trial.textContent).toContain('1');
    expect(
      screen.queryByText(
        'Server filter missed documents, the whole collection will be scanned',
      ),
    ).toBeNull();
  });

  it('blocks the full run when trial verification fails', async () => {
    m.runSignatureMigration.mockImplementationOnce(async (opts) => {
      opts.onBatch?.(
        [{ collection: 'services', id: '1', ref: 'r1', bytes: 1 }],
        [{ id: '1', data: { signature: 'data:image/a' } }],
      );
      return 'done';
    });
    m.verifyMigratedDoc.mockResolvedValue(
      'Stored signature differs from the original',
    );
    renderPanel();
    fireEvent.click(screen.getByTestId('migrationScan'));
    fireEvent.click(await screen.findByTestId('migrationTrial'));
    await screen.findByText('Stored signature differs from the original');
    expect(screen.queryByTestId('migrationContinue')).toBeNull();
    expect(screen.getByTestId('migrationScan')).toBeTruthy();
  });

  it('shows a readable message on permission errors', async () => {
    m.runSignatureMigration.mockRejectedValueOnce({
      code: 'permission-denied',
      message: 'Missing or insufficient permissions.',
    });
    renderPanel();
    fireEvent.click(screen.getByTestId('migrationScan'));
    fireEvent.click(await screen.findByTestId('migrationTrial'));
    await waitFor(() =>
      expect(screen.getByTestId('migrationError').textContent).toContain(
        'firestore.rules',
      ),
    );
    expect(m.finalizeSignatureMigration).not.toHaveBeenCalled();
  });
});
