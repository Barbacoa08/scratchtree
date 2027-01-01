# Scratchtree Scale

Scale is the development app for testing Scratchtree with synthetic libraries. It lives beside the editor so a storage, search, or navigation change can be tested against the same source revision. Use it when a change can affect large libraries. The regular app and its public downloads retain the existing storage limits.

Use the [record sync experiment](records/README.md) to measure changed rows and verify two-client recovery in an isolated editor.

## Run the standalone web editor

From the repository root, use the [normal development toolchain](../../README.md#run-and-verify). Use one build at a time in a checkout because SvelteKit shares its generated directory. Build and check the isolated editor with the following commands.

```sh
pnpm exec playwright install chromium webkit
pnpm build:catalog
pnpm test:catalog
```

To inspect the editor manually, run the fixture server after building.

```sh
SCRATCHTREE_WEB_TEST_BUILD=.projects/public-web-catalog-dist node tests/support/public-web-server.mjs
```

Open `http://127.0.0.1:4614` in a fresh, disposable browser profile. The standalone app starts empty. Use synthetic notes only. Keep this origin separate from the ordinary web editor. Its database, worker script, shell cache, and release manifest belong to the experiment. Never deploy the catalog build. The server provides development controls for tests.

## Rehearse migration and account recovery

[Rehearse an existing account upgrade](upgrade.md) with two frozen V8 profiles and the compiled browser and desktop frontends. The account tests need a separate build. They simulate the providers and keep real accounts and installed profiles out of the test. The guide also covers recovery when an interruption exceeds the ordinary archive budget.

## Check the staging Session offline

A staging build uses the same Session as the hosted editor with a window of notes for display. It keeps the existing V8 capacity limits. This test opens a fresh browser profile, blocks requests outside the loopback origin, and exercises 150 synthetic notes through editing, Search, Trash, reload, and backup replacement. The database host below has an intentionally invalid DNS label. No account, service connection, or deployment is needed.

```sh
SCRATCHTREE_STAGING_DATABASE_URL=https://invalid-synthetic-scratchtree-database-with-a-label-longer-than-63-characters.dexie.cloud \
SCRATCHTREE_STAGING_ACCOUNT_URL=https://staging.example.invalid \
SCRATCHTREE_STAGING_REGISTRATION=off pnpm build:staging-web
SCRATCHTREE_WEB_TEST_BUILD=.projects/public-web-staging-dist \
SCRATCHTREE_TEST_STAGING_SYNC=1 pnpm test:public-web tests/public-web/staging-windows.pw.ts
```

The [shared storage experiment](quota/README.md) tests the account allowance separately. It never writes to a provider database.

## Check the two workload sizes

The file-transfer trials use the standalone editor and two isolated browser profiles. Allow space for several copies of the library and its export. Each command opts into one size.

```sh
SCRATCHTREE_CATALOG_MIB=100 pnpm test:catalog scale.pw.ts
SCRATCHTREE_CATALOG_MIB=1024 pnpm test:catalog scale.pw.ts
```

Storage checks use one disposable profile. Open View Storage on each workload, submit text above the allowance, wait for a saved card, and verify that the same note reopens. The separate flat stress case renders 35 near-maximum notes together at Root and keeps another in Trash. Run it separately from the default nested allowance check. It can be very slow in Firefox and WebKit.

```sh
SCRATCHTREE_CATALOG_FLAT_LIMIT=1 pnpm test:catalog storage.pw.ts -g "local writes"
SCRATCHTREE_CATALOG_MIB=100 pnpm test:catalog storage.pw.ts -g "storage totals"
SCRATCHTREE_CATALOG_MIB=1024 pnpm test:catalog storage.pw.ts -g "storage totals"
```

For the compiled editor, run the [integrated checks](integrated/README.md) sequentially with space for temporary browser profiles. The mock account starts above the saved-text allowance, so outgoing growth stays paused. These runs include indexing, reload, and the saved-source checks. They do not measure large uploads. The shape checks use short sources to isolate the work of moving a single large tree across Root, handling a wide or deep hierarchy, or cleaning up overdue Trash.

```sh
(
  set -e
  for size in initial long-term; do
    node tests/scale-app/integrated/run.ts "$size" webkit local
    node tests/scale-app/integrated/run.ts "$size" chromium mock
    node tests/scale-app/shapes/run.mjs "$size" tree-root
    node tests/scale-app/shapes/run.mjs "$size" operators
    node tests/scale-app/shapes/run.mjs "$size" retention
  done
)
```

For an independent comparison, the [offline driver](../performance/catalog/kit-run.ts) builds the editor in a temporary directory and substitutes a storage opener that observes local save milestones. It supplies pending completion operations and disables ordinary backups. Run each trial separately on a quiet machine. Keep the JSON lines from standard output, including the input digest before test substitutions and the release digest of the built app, and record the hardware and free space.

```sh
node tests/performance/catalog/kit-run.ts initial webkit 100 46 20
node tests/performance/catalog/kit-run.ts long-term webkit 1024 46 20
node tests/performance/catalog/kit-run.ts initial-indexing webkit 100 22 5 active
node tests/performance/catalog/kit-run.ts long-term-indexing webkit 1024 24 5 active
```

| Combined workload                     | Initial | Long-term |
| ------------------------------------- | ------: | --------: |
| Notes and trees                       | 100,000 |   250,000 |
| Saved Markdown                        | 100 MiB |     1 GiB |
| Widest sibling list                   |  10,000 |    25,000 |
| Drafts                                |  50,000 |   100,000 |
| Permanent deletion records            | 100,000 |   250,000 |
| Pending changes in the offline driver |   5,000 |    20,000 |

Check p95 separately for each workload. Opening a note for editing should take at most 100 ms. Submission feedback should appear in under 100 ms, and local confirmation should take under 500 ms. Check the exact saved ID and source again after reopening. Cloud confirmation requires separate tests.

## Native boundary

The shared [catalog opener](../../src/lib/catalog/local-editor.ts) supports the `native-catalog` frontend build. Its assets belong in `.projects/native-catalog-dist`. Only a debug host with a verified disposable Scale identity may load them. [Build and run Scale on Mac](native/README.md) with a synthetic backup. The two full [workloads](../performance/catalog/workload.ts) run in browsers. Keep generated apps, profile data, and measurements out of Git. No release or Preview profile should be used for these tests.

## Disposable catalog versions

Catalog schema 5 adds a sparse index for physical Root and Trash roots. It opens schema 2, 3, and 4 fixtures and backfills the root index in the upgrade transaction. Metadata-only writes keep the validated Markdown at its original revision. Close earlier tabs and workers before upgrading a fixture. Do not reopen that profile in an older build. The schema 2 reader can attach to the newer database and cannot interpret those revisions. Use a separate disposable profile and a verified portable export for a downgrade. The catalog checks the installed database version each time it opens. This experiment never opens the released application's BackupV8 profile.
