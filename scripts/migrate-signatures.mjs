#!/usr/bin/env node
/**
 * Moves inline base64 signatures out of services / completions / leases /
 * leaseCompletions / archive documents into the `signatures` collection.
 *
 * Usage (dry run by default, prints what it would do):
 *   MIGRATION_EMAIL=admin@x MIGRATION_PASSWORD=... \
 *     node --env-file=.env scripts/migrate-signatures.mjs
 *   ... add --apply to write.
 *
 * Prerequisites:
 *   1. Deploy firestore.rules (needs the `signatures` match block).
 *   2. Deploy the app version that reads `signatureRef`. Older app builds would
 *      show migrated forms without a signature.
 *
 * Safe to re-run: signature refs are deterministic (`<collection>_<id>_migrated`)
 * and already migrated docs are skipped. docUpdated is NOT changed (it is shown
 * as the version date in the UI); instead settings.signaturesMigratedAt is set,
 * which makes every client drop and re-download its (now slim) caches once.
 */
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import {
  collection,
  deleteField,
  doc,
  documentId,
  getDocs,
  getFirestore,
  limit,
  orderBy,
  query,
  startAfter,
  terminate,
  writeBatch,
} from 'firebase/firestore';

const APPLY = process.argv.includes('--apply');
const PAGE_SIZE = 25; // documents are large (up to ~140KB) before migration
const DOCS_PER_BATCH = 20; // 2 writes each, keeps requests far below 10MB

const env = process.env;
const required = [
  'VITE_FIREBASE_APIKEY',
  'VITE_FIREBASE_PROJECT_ID',
  'MIGRATION_EMAIL',
  'MIGRATION_PASSWORD',
];
const missing = required.filter((k) => !env[k]);
if (missing.length) {
  console.error('Missing env vars: ' + missing.join(', '));
  console.error(
    'Run with: node --env-file=.env scripts/migrate-signatures.mjs [--apply]',
  );
  process.exit(1);
}

const collections = [
  env.VITE_FIREBASE_DB_SERVICES || 'services',
  env.VITE_FIREBASE_DB_COMPLETIONS || 'completions',
  env.VITE_FIREBASE_DB_LEASES || 'leases',
  env.VITE_FIREBASE_DB_LEASE_COMPLETIONS || 'leaseCompletions',
  env.VITE_FIREBASE_DB_ARCHIVE || 'archive',
];
const settingsCollection = env.VITE_FIREBASE_DB_SETTINGS || 'settings';

const app = initializeApp({
  apiKey: env.VITE_FIREBASE_APIKEY,
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: env.VITE_FIREBASE_PROJECT_ID,
  appId: env.VITE_FIREBASE_APP_ID,
});
const auth = getAuth(app);
const db = getFirestore(app);

const isInline = (v) => typeof v === 'string' && v.startsWith('data:image');
const mb = (n) => (n / 1e6).toFixed(2) + 'MB';

async function migrateCollection(name) {
  const stats = { scanned: 0, migrated: 0, bytes: 0 };
  let last;
  let batch = writeBatch(db);
  let inBatch = 0;

  const flush = async () => {
    if (APPLY && inBatch) await batch.commit();
    batch = writeBatch(db);
    inBatch = 0;
  };

  for (;;) {
    const constraints = [orderBy(documentId()), limit(PAGE_SIZE)];
    if (last) constraints.splice(1, 0, startAfter(last));
    const snap = await getDocs(query(collection(db, name), ...constraints));
    if (snap.empty) break;

    for (const d of snap.docs) {
      stats.scanned++;
      const data = d.data();
      if (!isInline(data.signature)) continue;

      const ref = `${name}_${d.id}_migrated`;
      const signatureDoc = {
        image: data.signature,
        owner: name,
        ref: name === 'archive' ? data.docParent || d.id : d.id,
        docUpdated: Date.now(),
        migrated: true,
      };
      if (typeof data.uid === 'string' && data.uid) signatureDoc.uid = data.uid;
      if (typeof data.docShop === 'string' && data.docShop) {
        signatureDoc.docShop = data.docShop;
      }

      batch.set(doc(db, 'signatures', ref), signatureDoc);
      batch.update(d.ref, { signature: deleteField(), signatureRef: ref });
      inBatch++;
      stats.migrated++;
      stats.bytes += data.signature.length;
      if (inBatch >= DOCS_PER_BATCH) await flush();
    }

    last = snap.docs[snap.docs.length - 1];
    process.stdout.write(
      `\r  ${name}: scanned ${stats.scanned}, ${APPLY ? 'migrated' : 'to migrate'} ${stats.migrated} (${mb(stats.bytes)})`,
    );
  }
  await flush();
  process.stdout.write('\n');
  return stats;
}

async function main() {
  console.log(
    `Project ${env.VITE_FIREBASE_PROJECT_ID} — ${APPLY ? 'APPLY' : 'DRY RUN (add --apply to write)'}`,
  );
  await signInWithEmailAndPassword(
    auth,
    env.MIGRATION_EMAIL,
    env.MIGRATION_PASSWORD,
  );

  let total = 0;
  let totalBytes = 0;
  for (const name of collections) {
    try {
      const s = await migrateCollection(name);
      total += s.migrated;
      totalBytes += s.bytes;
    } catch (e) {
      console.error(`\n  ${name}: failed — ${e.message}`);
      process.exitCode = 1;
    }
  }

  if (APPLY && total > 0 && !process.exitCode) {
    const settings = await getDocs(collection(db, settingsCollection));
    const now = Date.now();
    const batch2 = writeBatch(db);
    settings.docs.forEach((s) =>
      batch2.update(s.ref, { signaturesMigratedAt: now, docUpdated: now }),
    );
    await batch2.commit();
    console.log(`settings.signaturesMigratedAt = ${now}`);
  }

  console.log(
    `${APPLY ? 'Moved' : 'Would move'} ${total} signatures (${mb(totalBytes)}) out of the synced collections.`,
  );
  await signOut(auth);
  await terminate(db);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
