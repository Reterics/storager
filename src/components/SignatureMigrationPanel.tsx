import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DBContext } from '../database/DBContext.ts';
import { db, firebaseCollections } from '../database/firebase/config.ts';
import { isInlineSignature } from '../database/firebase/signatures.ts';
import type { ContextDataType } from '../interfaces/firebase.ts';
import ConfirmModal from './modals/ConfirmModal.tsx';
import { useSignatureImage } from '../utils/useSignatureImage.ts';
import {
  countMigratedOnServer,
  countPendingOnServer,
  createPendingCursor,
  createRunState,
  distributeTrial,
  errorCode,
  errorMessage,
  filterMissesDocuments,
  finalizeSignatureMigration,
  isFatalError,
  isTransientError,
  runSignatureMigration,
  verifyMigratedDoc,
} from '../utils/migrations/signatureMigration.ts';
import type {
  MigratedDoc,
  MigrationFailure,
  MigrationRunState,
  PendingDoc,
  PendingMode,
} from '../utils/migrations/signatureMigration.ts';

export const TRIAL_SIZE = 10;

type Phase =
  | 'idle'
  | 'scanning'
  | 'scanned'
  | 'trial'
  | 'trialDone'
  | 'running'
  | 'paused'
  | 'finished'
  | 'finalized';

interface CollectionStat {
  key: ContextDataType;
  name: string;
  mode: PendingMode;
  /** Pending on the server, null when it cannot be counted (scan mode) */
  serverCount: number | null;
  /** Inline signatures in the local cache (a subset of the server) */
  localCount: number;
  /** Pending at scan time, the progress bar's 100% */
  total: number;
  migrated: number;
  failed: number;
  warning?: string;
}

interface TrialRow {
  collection: string;
  id: string;
  ref: string;
  problem: string | null;
}

interface PanelError {
  message: string;
  code?: string;
}

const COLLECTION_KEYS: ContextDataType[] = [
  'services',
  'completions',
  'leases',
  'leaseCompletions',
  'archive',
];

const buttonPrimary =
  'text-white bg-gray-800 hover:bg-gray-900 focus:outline-none focus:ring-4 focus:ring-gray-300 ' +
  'font-medium rounded-md text-sm px-3 py-1.5 dark:bg-gray-700 dark:hover:bg-gray-600 ' +
  'dark:focus:ring-gray-700 disabled:opacity-50 disabled:cursor-not-allowed';
const buttonSecondary =
  'text-gray-900 bg-white border border-gray-300 hover:bg-gray-100 focus:outline-none ' +
  'focus:ring-4 focus:ring-gray-200 font-medium rounded-md text-sm px-3 py-1.5 ' +
  'dark:bg-gray-800 dark:text-white dark:border-gray-600 dark:hover:bg-gray-700 ' +
  'disabled:opacity-50 disabled:cursor-not-allowed';

const mb = (bytes: number) => (bytes / 1e6).toFixed(2) + ' MB';

function ProgressBar({
  value,
  total,
  testId,
}: {
  value: number;
  total: number;
  testId?: string;
}) {
  const percent = total > 0 ? Math.min(100, (value / total) * 100) : 100;
  return (
    <div
      className="w-full h-2.5 bg-gray-200 rounded-full dark:bg-gray-700"
      role="progressbar"
      aria-valuenow={Math.round(percent)}
      aria-valuemin={0}
      aria-valuemax={100}
      data-testid={testId}
    >
      <div
        className="h-2.5 bg-green-600 rounded-full transition-all"
        style={{ width: percent + '%' }}
      />
    </div>
  );
}

function SignaturePreview({ signatureRef }: { signatureRef: string }) {
  const { image, loading } = useSignatureImage(undefined, signatureRef);
  const { t } = useTranslation();
  if (loading) return <span className="text-xs">{t('Loading...')}</span>;
  if (!image) {
    return <span className="text-xs text-red-600">{t('Not found')}</span>;
  }
  return (
    <img
      src={image}
      alt={signatureRef}
      className="h-10 max-w-[140px] bg-white border rounded"
    />
  );
}

export default function SignatureMigrationPanel() {
  const dbContext = useContext(DBContext);
  const { t } = useTranslation();

  const [phase, setPhase] = useState<Phase>('idle');
  const [stats, setStats] = useState<CollectionStat[]>([]);
  const [trialRows, setTrialRows] = useState<TrialRow[]>([]);
  const [failures, setFailures] = useState<MigrationFailure[]>([]);
  const [error, setError] = useState<PanelError | null>(null);
  const [bytes, setBytes] = useState(0);
  const [checklist, setChecklist] = useState({ rules: false, clients: false });
  const [confirmOpen, setConfirmOpen] = useState(false);

  const runState = useRef<MigrationRunState | null>(null);
  const stopRequested = useRef(false);

  const busy = phase === 'scanning' || phase === 'trial' || phase === 'running';

  // Leaving the page mid-batch is safe (batches are atomic), but warn anyway
  useEffect(() => {
    if (!busy) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [busy]);

  const describeError = useCallback(
    (e: unknown): PanelError => {
      const code = errorCode(e);
      if (code === 'permission-denied') {
        return {
          code,
          message: t(
            'Permission denied. Deploy the latest firestore.rules (signatures collection) and sign in as admin.',
          ),
        };
      }
      if (code === 'unauthenticated') {
        return { code, message: t('Session expired. Sign in again.') };
      }
      if (isTransientError(e)) {
        return {
          code,
          message: t(
            'Network problem. Check the connection and press Resume; finished batches are kept.',
          ),
        };
      }
      return { code, message: errorMessage(e) };
    },
    [t],
  );

  const onMigrated = useCallback((migrated: MigratedDoc[]) => {
    setBytes((b) => b + migrated.reduce((s, m) => s + m.bytes, 0));
    setStats((prev) =>
      prev.map((s) => {
        const n = migrated.filter((m) => m.collection === s.name).length;
        return n ? { ...s, migrated: s.migrated + n } : s;
      }),
    );
  }, []);

  const onFailure = useCallback((failure: MigrationFailure) => {
    setFailures((f) => [...f, failure]);
    setStats((prev) =>
      prev.map((s) =>
        s.name === failure.collection ? { ...s, failed: s.failed + 1 } : s,
      ),
    );
  }, []);

  if (dbContext?.data.currentUser?.role !== 'admin') return null;

  const collections: { key: ContextDataType; name: string }[] = [];
  COLLECTION_KEYS.forEach((key) => {
    const name = firebaseCollections[key];
    if (!collections.some((c) => c.name === name)) {
      collections.push({ key, name });
    }
  });

  const totalPending = stats.reduce((s, c) => s + c.total, 0);
  const totalMigrated = stats.reduce((s, c) => s + c.migrated, 0);
  const lastMigration = dbContext.data.settings?.signaturesMigratedAt;

  const scan = async () => {
    setPhase('scanning');
    setError(null);
    setFailures([]);
    setTrialRows([]);
    setBytes(0);
    const result: CollectionStat[] = [];
    try {
      for (const { key, name } of collections) {
        const cached = (dbContext.data[key] || []) as unknown as {
          signature?: unknown;
        }[];
        const localCount = Array.isArray(cached)
          ? cached.filter((x) => isInlineSignature(x?.signature)).length
          : 0;
        let serverCount: number | null = null;
        let mode: PendingMode = 'filtered';
        let warning: string | undefined;
        try {
          serverCount = await countPendingOnServer(db, name);
          const migratedCount =
            localCount > serverCount
              ? await countMigratedOnServer(db, name)
              : 0;
          if (filterMissesDocuments(localCount, serverCount, migratedCount)) {
            // The filter misses documents (e.g. index exemption): scan all
            mode = 'scan';
            warning = t(
              'Server filter missed documents, the whole collection will be scanned',
            );
          }
        } catch (e) {
          if (isFatalError(e)) throw e;
          mode = 'scan';
          warning = t(
            'Server filter unavailable, the whole collection will be scanned',
          );
        }
        result.push({
          key,
          name,
          mode,
          serverCount,
          localCount,
          // Trust the server when its filter works; the local cache can hold
          // stale inline copies of already migrated documents
          total:
            mode === 'filtered'
              ? (serverCount ?? 0)
              : Math.max(serverCount ?? 0, localCount),
          migrated: 0,
          failed: 0,
          warning,
        });
      }
      runState.current = createRunState(collections.map((c) => c.name));
      setStats(result);
      setPhase('scanned');
    } catch (e) {
      setError(describeError(e));
      setPhase('idle');
    }
  };

  const trial = async () => {
    if (!runState.current) return;
    setPhase('trial');
    setError(null);
    stopRequested.current = false;
    const migrated: { doc: MigratedDoc; image: string }[] = [];
    const quota = distributeTrial(
      stats.map((s) => ({ collection: s.name, count: s.total })),
      TRIAL_SIZE,
    );
    try {
      await runSignatureMigration({
        db,
        archiveCollection: firebaseCollections.archive,
        cursors: stats.map((s) => createPendingCursor(db, s.name, s.mode)),
        state: runState.current,
        quota,
        onBatch: (docs: MigratedDoc[], originals: PendingDoc[]) => {
          onMigrated(docs);
          docs.forEach((d) => {
            const original = originals.find((o) => o.id === d.id);
            migrated.push({ doc: d, image: String(original?.data.signature) });
          });
        },
        onFailure,
      });
      const rows: TrialRow[] = [];
      for (const { doc: m, image } of migrated) {
        let problem: string | null;
        try {
          problem = await verifyMigratedDoc(
            db,
            m.collection,
            m.id,
            m.ref,
            image,
          );
        } catch (e) {
          problem = errorMessage(e);
        }
        rows.push({ collection: m.collection, id: m.id, ref: m.ref, problem });
      }
      setTrialRows(rows);
      setPhase('trialDone');
    } catch (e) {
      setError(describeError(e));
      setPhase('scanned');
    }
  };

  const finish = async () => {
    const state = runState.current;
    if (!state) return;
    // Cross-check: what is still pending on the server must be exactly
    // what we skipped. Scan-mode collections were fully walked by the run.
    for (const s of stats) {
      if (s.mode !== 'filtered') continue;
      const remaining = await countPendingOnServer(db, s.name);
      if (remaining > state.skipped[s.name].size) {
        setError({
          message:
            t('Documents are still pending in') +
            ` ${s.name}: ${remaining}. ` +
            t('Press Resume to continue.'),
        });
        setPhase('paused');
        return;
      }
    }
    if (state.failures.length) {
      setPhase('finished');
      return;
    }
    await finalizeSignatureMigration(db, firebaseCollections.settings);
    setPhase('finalized');
  };

  const run = async () => {
    if (!runState.current) return;
    setConfirmOpen(false);
    setPhase('running');
    setError(null);
    stopRequested.current = false;
    try {
      const result = await runSignatureMigration({
        db,
        archiveCollection: firebaseCollections.archive,
        cursors: stats.map((s) => createPendingCursor(db, s.name, s.mode)),
        state: runState.current,
        onBatch: onMigrated,
        onFailure,
        shouldStop: () => stopRequested.current,
      });
      if (result === 'stopped') {
        setPhase('paused');
        return;
      }
      await finish();
    } catch (e) {
      setError(describeError(e));
      setPhase('paused');
    }
  };

  const retryFailed = () => {
    const state = runState.current;
    if (!state) return;
    Object.values(state.skipped).forEach((set) => set.clear());
    state.failures = [];
    setFailures([]);
    setStats((prev) => prev.map((s) => ({ ...s, failed: 0 })));
    void run();
  };

  const trialFailed = trialRows.some((r) => r.problem) || failures.length > 0;
  const remainingAfterTrial = Math.max(0, totalPending - totalMigrated);

  return (
    <section
      className="w-full max-w-screen-xl mx-auto my-3 p-3 sm:p-4 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-800 dark:text-gray-200 no-print"
      data-testid="signatureMigrationPanel"
    >
      <h2 className="text-lg font-semibold mb-1">{t('Signature migration')}</h2>
      <p className="text-sm mb-3 text-gray-600 dark:text-gray-400">
        {t(
          'Moves inline signature images out of forms into a separate collection, so the startup sync stays small. Safe to re-run.',
        )}
        {lastMigration
          ? ' ' +
            t('Last finished') +
            ': ' +
            new Date(lastMigration).toLocaleString()
          : ''}
      </p>

      {error && (
        <div
          className="mb-3 p-2 rounded bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-100 text-sm"
          role="alert"
          data-testid="migrationError"
        >
          {error.message}
          {error.code ? ` (${error.code})` : ''}
        </div>
      )}

      {stats.length > 0 && (
        <div className="mb-3">
          <table className="w-full text-sm text-left mb-2">
            <thead>
              <tr className="text-left border-b border-gray-300 dark:border-gray-600">
                <th className="py-1">{t('Collection')}</th>
                <th className="py-1">{t('Pending')}</th>
                <th className="py-1">{t('Migrated')}</th>
                <th className="py-1">{t('Failed')}</th>
                <th className="py-1 w-1/3">{t('Progress')}</th>
              </tr>
            </thead>
            <tbody>
              {stats.map((s) => (
                <tr
                  key={s.name}
                  className="border-b border-gray-200 dark:border-gray-700 align-top"
                >
                  <td className="py-1">
                    {t(s.key)}
                    {s.warning && (
                      <div className="text-xs text-amber-600">{s.warning}</div>
                    )}
                  </td>
                  <td className="py-1">
                    {s.mode === 'scan' ? '≥ ' : ''}
                    {s.total}
                  </td>
                  <td className="py-1">{s.migrated}</td>
                  <td className="py-1">{s.failed}</td>
                  <td className="py-1 pt-2">
                    <ProgressBar value={s.migrated} total={s.total} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex items-center gap-3 text-sm">
            <span className="whitespace-nowrap">
              {t('Total')}: {totalMigrated} / {totalPending} ({mb(bytes)})
            </span>
            <ProgressBar
              value={totalMigrated}
              total={totalPending}
              testId="migrationTotalProgress"
            />
          </div>
        </div>
      )}

      {phase === 'scanned' && totalPending === 0 && (
        <p className="text-sm mb-3 text-green-700 dark:text-green-400">
          {t('Nothing to migrate.')}
        </p>
      )}

      {trialRows.length > 0 && (
        <div className="mb-3">
          <h3 className="font-semibold text-sm mb-1">{t('Trial results')}</h3>
          <table className="w-full text-sm text-left">
            <tbody>
              {trialRows.map((r) => (
                <tr
                  key={r.ref}
                  className="border-b border-gray-200 dark:border-gray-700"
                >
                  <td className="py-1">{r.collection}</td>
                  <td className="py-1">{r.id}</td>
                  <td className="py-1">
                    <SignaturePreview signatureRef={r.ref} />
                  </td>
                  <td
                    className={
                      'py-1 ' + (r.problem ? 'text-red-600' : 'text-green-700')
                    }
                  >
                    {r.problem ? t(r.problem) : t('Verified')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {failures.length > 0 && (
        <div className="mb-3 text-sm">
          <h3 className="font-semibold mb-1 text-red-700 dark:text-red-400">
            {t('Failed documents')} ({failures.length})
          </h3>
          <ul className="max-h-40 overflow-y-auto list-disc pl-5">
            {failures.map((f) => (
              <li key={f.collection + f.id}>
                {f.collection}/{f.id}: {f.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {phase === 'trialDone' && !trialFailed && remainingAfterTrial > 0 && (
        <div className="mb-3 text-sm flex flex-col gap-1">
          <label className="flex gap-2 items-center">
            <input
              type="checkbox"
              checked={checklist.rules}
              onChange={(e) =>
                setChecklist((c) => ({ ...c, rules: e.target.checked }))
              }
              data-testid="checkRules"
            />
            {t('The latest firestore.rules are deployed')}
          </label>
          <label className="flex gap-2 items-center">
            <input
              type="checkbox"
              checked={checklist.clients}
              onChange={(e) =>
                setChecklist((c) => ({ ...c, clients: e.target.checked }))
              }
              data-testid="checkClients"
            />
            {t(
              'Every device runs an app version that reads signatures by reference',
            )}
          </label>
        </div>
      )}

      {phase === 'finished' && (
        <p className="text-sm mb-3 text-amber-700 dark:text-amber-400">
          {t(
            'The run finished with failed documents. Clients are not told to reset their caches until every document is migrated.',
          )}
        </p>
      )}

      {phase === 'finalized' && (
        <p className="text-sm mb-3 text-green-700 dark:text-green-400">
          {t(
            'Migration finished. Every device will re-download its data once on the next start.',
          )}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {(phase === 'idle' ||
          phase === 'scanned' ||
          phase === 'finished' ||
          phase === 'finalized' ||
          (phase === 'trialDone' && trialFailed)) && (
          <button
            type="button"
            className={phase === 'idle' ? buttonPrimary : buttonSecondary}
            onClick={scan}
            data-testid="migrationScan"
          >
            {phase === 'idle' ? t('Scan') : t('Scan again')}
          </button>
        )}
        {phase === 'scanning' && (
          <button type="button" className={buttonSecondary} disabled>
            {t('Scanning...')}
          </button>
        )}
        {phase === 'scanned' && totalPending > 0 && (
          <button
            type="button"
            className={buttonPrimary}
            onClick={trial}
            data-testid="migrationTrial"
          >
            {t('Migrate first')} {Math.min(TRIAL_SIZE, totalPending)}
          </button>
        )}
        {phase === 'trial' && (
          <button type="button" className={buttonSecondary} disabled>
            {t('Running trial...')}
          </button>
        )}
        {phase === 'trialDone' && !trialFailed && remainingAfterTrial > 0 && (
          <button
            type="button"
            className={buttonPrimary}
            disabled={!checklist.rules || !checklist.clients}
            onClick={() => setConfirmOpen(true)}
            data-testid="migrationContinue"
          >
            {t('Migrate the rest')} ({remainingAfterTrial})
          </button>
        )}
        {phase === 'trialDone' && !trialFailed && remainingAfterTrial === 0 && (
          <button
            type="button"
            className={buttonPrimary}
            onClick={run}
            data-testid="migrationFinalize"
          >
            {t('Finish migration')}
          </button>
        )}
        {phase === 'running' && (
          <button
            type="button"
            className={buttonSecondary}
            onClick={() => (stopRequested.current = true)}
            data-testid="migrationPause"
          >
            {t('Pause')}
          </button>
        )}
        {phase === 'paused' && (
          <button
            type="button"
            className={buttonPrimary}
            onClick={run}
            data-testid="migrationResume"
          >
            {t('Resume')}
          </button>
        )}
        {phase === 'finished' && (
          <button
            type="button"
            className={buttonPrimary}
            onClick={retryFailed}
            data-testid="migrationRetryFailed"
          >
            {t('Retry failed')}
          </button>
        )}
        {phase === 'finalized' && (
          <button
            type="button"
            className={buttonPrimary}
            onClick={() => window.location.reload()}
            data-testid="migrationReload"
          >
            {t('Reload app')}
          </button>
        )}
      </div>

      {confirmOpen && (
        <ConfirmModal
          title={t('Signature migration')}
          confirmLabel={t('Migrate')}
          onClose={() => setConfirmOpen(false)}
          onSave={run}
        >
          {t('Migrate the remaining documents?')} ({remainingAfterTrial}){' '}
          {t(
            'Keep this page open until it finishes. You can pause at any time.',
          )}
        </ConfirmModal>
      )}
    </section>
  );
}
