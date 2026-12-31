# Rehearse an existing account upgrade

The ordinary Scratchtree builds still use V8. Scale rehearses a cloud-only transfer into two empty profiles. A separate paired test covers retained local profiles. The test substitutes synthetic services for the account server and Dexie Cloud. It never opens the installed app. Use the isolated editor for development only.

## Run the checks

Use a shell with no Scratchtree environment variables or service credentials. Install the [development toolchain](../../README.md#run-and-verify) and Playwright browsers first. Run one build at a time.

```sh
(
  set -e
  pnpm exec playwright install chromium firefox webkit
  pnpm test:browser tests/browser/catalog-cutover.pw.ts tests/browser/catalog-publication.pw.ts tests/browser/catalog-window-recovery.pw.ts --workers=1 --timeout=90000
  export SCRATCHTREE_CATALOG_SYNC=1
  export SCRATCHTREE_STAGING_DATABASE_URL=https://invalid-synthetic-scratchtree-database-with-a-label-longer-than-63-characters.dexie.cloud
  export SCRATCHTREE_STAGING_ACCOUNT_URL=https://catalog.invalid
  pnpm build:catalog
  pnpm test:catalog account.pw.ts --browser=chromium --workers=1 -g 'cloud-only migration|two frozen stations|reserved transfer|unclaimed V8'
)
```

Keep the fixture addresses unchanged. Playwright intercepts the synthetic sign-in, status, and storage requests. The hosted web fixture uses Chromium because the service worker must reach the intercepted provider. The desktop frontend uses simulated native commands and can run in all three browser engines.

## Cloud-only migration to clean installations

Use this path for a single frozen account when device-specific state can be left behind. It never reads an installed profile. The operator runs separately from the editors, using a scoped login and an active sync grant. The rehearsal uses simulated identities and stops short of production. The tracked operator entry point runs only in the synthetic test. The configured production database is rejected. A real transfer needs separate authorization, reviewed builds, and a reviewed runner for the approved account and database. Retain the exact operator build with the review record so a retry uses the identical chunk layout.

1. Resolve pending writes, conflicts, and recovery on every old client. Submit or separately save any wanted drafts. Confirm all clients show the same synced library. Export one complete personal BackupV8 outside app storage. Device-specific drafts, recovery, Undo, history, and preferences do not arrive through a fresh sign-in.
2. Confirm sign-out on each legacy client after the final sync and export, then quit every old app and close all web sessions. Stop scheduled V8 maintenance and verify no run is still active. Keep every old writer stopped. Repeated reads detect changes but cannot prevent a later write.
3. Capture an independent archive of private V8 application rows. Reopen both files and run `verifyMigrationBackup`. It compares submitted content, groups, and deletion facts against two fresh reads, checks for a clean destination, and reconstructs a validated V8 export offline. Preserve both files privately and record both returned fingerprints separately before considering any device cleanup.
   - Keep `shared` for offline recovery. With no cloud connection, `recoverFrozenBackup(archiveText, shared)` returns V8 JSON for the original shared library. It excludes device drafts and later edits. Keep the original archive for purge timestamps omitted by V8 exports.
   - Keep `review` for `migrateCloud` and any retry. It binds the exact personal backup and the reviewed first revision.
4. After separately approved cleanup, reopen the same files and recheck the source. Insert the preparation, upload verified parts, and publish revision one. Reconstruct and compare the whole library before inserting the matching release. Fresh profiles refuse an unreleased revision. The original V8 rows stay in place.
5. Verify the released library through normal discovery. Sign in with one fresh installation and verify the notes. Then repeat with the other. No backup import is required. Stop if a merge prompt appears unexpectedly.

If an acknowledgment is lost, keep clients closed and rerun the same reviewed transfer. A different account, changed source, foreign publication, or inconsistent receipt stops the operation. Preserve the originals and investigate instead of deleting receipts or starting a new transfer. After release, a later revision can contain new work. Verify and preserve that work before any recovery decision. The paired withdrawal procedure below applies only to the paired rehearsal.

To include the near-capacity fixture, set `SCRATCHTREE_SCALE_UPGRADE=1` on the Playwright command and select `-g 'cloud-only migration'`. Both sizes lose the first upload acknowledgment and resume in a clean operator session, verifying that the existing part is reused. The larger test starts with 19,999 entries and approximately 10.45 MB of shared V8 JSON. It signs in to an empty editor, adds one note, waits for obsolete blocks to retire, and signs in to a second empty editor. The smaller case also interrupts the operator, changes a purge timestamp before release, and retries after a later edit.

For the desktop frontend, use the same synthetic database and account URLs from the example above, with the web flag unset.

```sh
(
  set -e
  unset SCRATCHTREE_CATALOG_SYNC
  export SCRATCHTREE_NATIVE_CATALOG_SYNC=1
  export SCRATCHTREE_STAGING_DATABASE_URL=https://invalid-synthetic-scratchtree-database-with-a-label-longer-than-63-characters.dexie.cloud
  export SCRATCHTREE_STAGING_ACCOUNT_URL=https://catalog.invalid
  export SCRATCHTREE_STAGING_REGISTRATION=off
  pnpm exec vite build --mode native-catalog
  pnpm exec playwright test -c playwright.catalog-native.config.ts --browser=all --workers=1 -g 'cloud-only migration'
)
```

## Paired rehearsal with retained profiles

The two browser contexts hold separate IndexedDB stores, editor locks, and credentials. Playwright forwards the challenge and the peer's answer between operator pages. The rehearsal closes and replaces operator pages after staging, preparation, publication, readiness, and activation. A restart uses the same profile, a fresh grant, the reviewed pair, and the shared fingerprint. It checks the private copy against the local transfer record. The test relay is absent from the distributed app.

The paired rehearsal keeps each signed-out V8 cache on disk. Before activation, both stations check for extra Scratchtree stores, including recovery profiles. A compiled editor may coexist with the one named synthetic cache only alongside its original detached source and a matching local release decision. It never opens that cache. This test requires exclusive access to the profiles. A database name cannot prove the cache contents or keep an older writer offline.

## Rehearse near the V8 limit

Use this optional Scale check after changing transfer, publication, or recovery. It can take several minutes per engine. From the same clean shell, run the following command.

```sh
SCRATCHTREE_SCALE_UPGRADE=1 pnpm test:browser tests/browser/catalog-cutover.pw.ts -g 'near-capacity V8' --browser=all --workers=1
```

Two separate synthetic IndexedDB stores in one browser context start with the same 20,000 entries, a 10,450,000-byte compact shared library, and different private drafts and recovery. The check repeats staging, reads back a full-size unchanged V8 copy, activates a multi-part revision, and reopens both catalogs. It then shortens one million-byte note, compares both devices to a fresh read of the simulated remote copy, reads back separate V8 copies with the new edit, and verifies the originals stayed unchanged. These copies test local recovery within V8 capacity. They cannot roll back an active cloud account. The check uses an in-memory provider and measures neither network performance nor provider request limits.

For a separate compiled-editor rehearsal, run this after the first example completes. It reuses that simulated account build.

```sh
SCRATCHTREE_CATALOG_SYNC=1 SCRATCHTREE_SCALE_UPGRADE=1 pnpm test:catalog account.pw.ts --browser=chromium --workers=1 -g 'two frozen stations'
```

This variant starts with 19,999 entries and the same byte budget, leaving one slot for the final capture and V8-format inspection. Two browser profiles run the operator restart checks and open the compiled editors. Both sizes of this test issue a short-lived synthetic credential so publication requires renewal. The simulated service verifies the signature against each profile’s test public key and issues a distinct test bearer. The test contacts no live provider. The test checks the active blocks, exact saved rows, both original profiles, and private recovery after the new note reaches the second editor.

A changed reverse copy has to fit V8's separate 10 MiB pending journal, including the replacement backup, sibling IDs, and any earlier commands. A valid backup can still exceed that journal. Preserve the originals and the full Catalog export if reverse transfer is refused. Keep any separate interrupted work export too.

## Test the desktop frontend

Use Python 3 and a separate loopback port for the static frontend. The first build exercises interrupted-work recovery without sync. The second uses the same two-station scenario and existing-account mocks as the web suite. Run from the repository root in a clean shell.

```sh
(
  set -e
  pnpm exec vite build --mode native-catalog
  pnpm exec playwright test -c playwright.catalog-native.config.ts --browser=all
  export SCRATCHTREE_NATIVE_CATALOG_SYNC=1
  export SCRATCHTREE_STAGING_REGISTRATION=off
  export SCRATCHTREE_STAGING_DATABASE_URL=https://invalid-synthetic-scratchtree-database-with-a-label-longer-than-63-characters.dexie.cloud
  export SCRATCHTREE_STAGING_ACCOUNT_URL=https://catalog.invalid
  pnpm exec vite build --mode native-catalog
  pnpm exec playwright test -c playwright.catalog-native.config.ts --browser=all
)
```

Each account fixture simulates Tauri calls, a disposable Mac identity, and an exclusive profile. The tests run browser WebCrypto, IndexedDB, the Dexie SDK, and the desktop frontend. They cannot exercise the system Keychain, window activation, OS process locks, or actual file dialogs. Use the [native Scale launcher](native/README.md) for separate packaged checks. Keep the test origins above out of any real sign-in attempt.

## What has to match in the paired rehearsal

1. Quiesce the previous writers. Let each V8 client finish saving and syncing. Verify a backup from each installation and complete sign-out on both. Quitting alone leaves an attached profile. Close the old apps and web tabs, drain pending writes, stop the scheduled cleanup job, and keep those writers offline throughout the comparison and transfer. The rehearsal runs the V8 session's sign-out path with a simulated cloud cache and logout. Read the same cloud data twice. Compare saved source, tree order, groups, permanent deletions, and epoch. Compare private drafts, recovery, and journals against each station's own copy. Stop if a profile contains unresolved work.
2. Stage each copy in its own Catalog. Preserve the original V8 stores. Reopen the prepared copy only when the reviewed profile and account agree. The first station records preparation under `b1` and publishes the verified first revision. The peer checks the exact revision, accepts the join, and records readiness under `c1`.
3. Before activation, verify both frozen copies again. The lead requests a new peer confirmation for each attempt. Publish `a1` only under the existing account grant. Read back the preparation, peer readiness, activation, original pointer, and first revision on both stations. Keep the editors frozen. A lost reply requires fresh verification.
4. Decide whether to proceed while the two editors are still frozen. The lead saves its intent before publishing a single terminal record under `r1`. A positive decision lets each device independently verify its unchanged copy and the first slot, then save its own permission to reopen offline. A later revision can retire the original content blocks without preventing the other device from finishing this step.
5. Close the first operator and open its compiled editor. Save a new note. Wait for the second revision and retirement of first-revision blocks no longer in use. Finish admission on the second station, reopen its editor, and verify the change after restart. Compare both libraries with the remote copy. Verify each device kept its own drafts and recovery, and neither original was changed.

## When to stop

Keep every old and new writer stopped after an uncertain publication. Reconcile the exact pending operation before deciding which version may open. Do not treat a missing reply as a failed write.

Before committing to open the editors, an immediate reversal needs two unchanged copies, no outstanding uploads or later revision, and an exact, confirmed activation. Both stations must observe the terminal withdrawal (`r1`) through ordinary sync checks before reopening V8. The withdrawal and the positive decision are mutually exclusive. Background Trash cleanup can publish a second revision as soon as the editor syncs. After releasing the editors, preserve both newer copies and their private data. Rehearse a reverse transfer into a separate, disposable V8 destination. It requires a separate validated export and an unchanged baseline. V8 cannot represent every Catalog. Its full backup must fit 10 MiB, 20,000 items, and 40,002 drafts.

## Interrupted work

An interrupted local submission or edit might already have committed. Save the recovery file, check it, and archive only that review. The original commands are never replayed automatically. If the complete batch would exceed the regular 32 MiB recovery budget, the editor keeps the whole batch in a separate private archive on this device. Invalid input, a changed review, a receipt conflict, or a failed write leaves the holds in place.

**Export interrupted work** appears beside the backup controls when that separate archive exists. Save both the backup and the separate archive. On desktop, the suggested archive name is `scratchtree-interrupted-archive.json`. The archive is readable JSON for manual recovery. It stays on this device across replacements and is excluded from sync and ordinary backups. It cannot be imported as a backup. A reverse profile transfer stops if this archive exists. Keep the original profile. Before changing the command or profile shape, verify the version 1 archive remains exportable, including older holds.

## Release boundary

The paired rehearsal assumes a trusted relay and exclusive access to both editors. The activation records cannot stop an old client, a browser tab with an offline queue, or the [V8 maintenance job](../../docs/TRASH-MAINTENANCE.md). Stop old browser tabs and offline clients as well as the desktop apps. Stop the V8 maintenance writer and confirm no run is in progress before the final comparison. An upgrade retaining both original profiles requires a reviewed distribution and transfer procedure, a verified backup from each installation, a confirmed shutdown of every legacy writer, and a tested recovery plan. Keep both updated installers available before shutdown. Installing an update alone does not transfer the old profiles.

The app-managed sync allowance measures saved Markdown, including Trash. A user may keep writing locally after reaching it. Local timing, transfer correctness, and provider confirmation have separate acceptance checks. This rehearsal cannot establish hosted service behavior, native authentication, or packaged upgrade acceptance.
