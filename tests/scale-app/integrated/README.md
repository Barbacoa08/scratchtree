# Compiled catalog action timings

Run with the repository's Node and Playwright versions from the checkout root. The runner copies the build inputs to a temporary directory and uses an ephemeral loopback port and a disposable browser profile. It builds in `public-web-catalog` mode with the real SvelteKit shell, worker, account controller, storage opener, and repository. Test observers expose the controller milestones and bracket the editor's normal startup indexing promise. The observers add no write, reload, indexing, or sync shortcuts. The separate seed page uses the same catalog schema and the [Scale workload](../../performance/catalog/workload.ts). The browser profile and compiled files are removed when the trial finishes.

```sh
node tests/scale-app/integrated/run.ts tiny webkit local
node tests/scale-app/integrated/run.ts tiny chromium mock
node tests/scale-app/integrated/run.ts initial webkit local
node tests/scale-app/integrated/run.ts long-term webkit local
node tests/scale-app/integrated/run.ts initial chromium mock
node tests/scale-app/integrated/run.ts long-term chromium mock
node tests/scale-app/integrated/run.ts quota chromium mock
```

Local timing trials install the catalog worker before switching the browser offline. Mock timing trials exercise sign-in and account checks through the compiled worker. Chromium intercepts the synthetic provider endpoints and verifies authentication. WebKit 27.2 reached the local editor but did not intercept its worker-mediated OTP calls. The refusing loopback proxy blocked those requests, and mock sign-in failed before the code field appeared. Use WebKit for local timings and Chromium for mock account timings. Each trial logs the Git commit, the pre-instrumentation input manifest with a SHA-256 for every copied file, the compiled release digest, browser and Node versions, OS, CPU, memory, and viewport. Save stdout as JSONL and stderr as a build log. Run full trials one at a time on a quiet machine. Use matching input digests when comparing the initial and long-term runs from one source snapshot.

| Workload                     |     Initial |     Long-term |
| ---------------------------- | ----------: | ------------: |
| Notes and trees              |     100,000 |       250,000 |
| Saved Markdown bytes         | 104,857,600 | 1,073,741,824 |
| Widest sibling group         |      10,000 |        25,000 |
| Drafts                       |      50,000 |       100,000 |
| Permanent deletion records   |     100,000 |       250,000 |
| Earlier exact local receipts |       5,000 |        20,000 |
| Ready rounds                 |          46 |            46 |
| Indexing rounds              |          22 |            24 |
| Editable reloads             |          20 |            20 |

Full trials require 12 GB of free space before building and stop if a periodic disk check finds more than 6 GB under the disposable directory. Tiny and quota runs default to a 500 MB free-space floor and a 240 MB cap. Set `SCRATCHTREE_INTEGRATED_FREE_MB` to change the initial free-space floor and `SCRATCHTREE_INTEGRATED_MAX_MB` to lower the cap. Both settings take whole decimal MB. A failed disk check also fails the trial. Full trials have a 30-minute end-to-end limit, and tiny and quota trials have a four-minute limit. Builds, seeding, index completion, reference calculations, and failure diagnostics have separate deadlines.

The optional last three arguments set ready rounds, indexing rounds, and reloads. The tiny fixture uses the existing Scale smoke dimensions, including 1,280 notes, 3 MiB of saved text, and five exact receipts.

The full mock workload exceeds the 36 MB allowance from the outset. The initial mock sign-in must acknowledge the account and reach the capacity pause without publishing a cloud head. The real catalog editor stores local receipts and uses its account ledger for publication. Its local manifest enforces a zero `pending` field, so the runner separately checks the sequence, note identity, command kind, and completion value of all 5,000 or 20,000 earlier receipt entries. This does not establish processing throughput for 5,000 or 20,000 outgoing cloud operations.

The separate quota trial starts at exactly 36,000,000 bytes and confirms that head with the mock account. It captures a seven-byte note through the editor, checks the visible pause, verifies that the mocked head remains at 36,000,000, and checks the exact new local note after reload. The local quota trial checks the same capture and reload with the local storage notice.

Each ready round measures navigation through a focused, visible tree stream and reports the widest and reference destinations independently. Inline edit timing ends when the exact editor has focus. Move timing ends when its dialog has focus and a destination is selected. These rounds exit editing and dismiss Move through the usual controls. The indexing series also checks typing and Undo without timing them. Search first-card timing ends when the total has settled, the first eight cards are present when available, and the first card is visible. The all-card endpoint waits for every result card represented in the settled set. Reload timing uses navigation start and ends when the probe can focus an editable composer beside a mounted entry in the already opened browser.

Output reports nearest-rank p95, maximum, sample count, target, and result. Action rows report both capture-listener dispatch time and, when comparable, browser event timestamp to the same endpoint. Browser timestamps can omit input work before event creation and are limited by browser precision. Reload uses the navigation clock. The indexing rounds omit Move and Search, which wait for the index. Indexing rows include only actions whose start and final acknowledgment both overlap the actual startup index build. Index transitions and later actions from that series have separate rows. A zero sample count leaves p95 empty. A missed latency target is reported in the table. Verification failures exit nonzero. Verification checks exact search totals and result IDs, index coverage of captured and trashed notes, and the saved Markdown, receipts, and Trash positions after reload.

This loopback runner measures the instrumented browser build on the development machine. Its results do not establish managed cloud behavior, packaged native performance, or cold-process launch times.
