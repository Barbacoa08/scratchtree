# Scratchtree Scale tree shapes

Run these loopback-only Chromium diagnostics in a disposable browser profile. By default, the fixture uses short Markdown to isolate shape and record counts within a 1 GiB disk allowance. The timings are diagnostic. Use the full [Scale workloads](../README.md) for acceptance.

```sh
node tests/scale-app/shapes/run.mjs tiny operators
node tests/scale-app/shapes/run.mjs tiny retention
node tests/scale-app/shapes/run.mjs tiny requests
node tests/scale-app/shapes/run.mjs initial operators
node tests/scale-app/shapes/run.mjs initial retention
node tests/scale-app/shapes/run.mjs long-term operators
node tests/scale-app/shapes/run.mjs long-term retention
```

| Fixture   | Notes and trees | Root siblings | Widest sibling list | Chain depth |  Drafts | Prior purge facts |
| --------- | --------------: | ------------: | ------------------: | ----------: | ------: | ----------------: |
| Tiny      |             512 |            40 |                  80 |          64 |     100 |               512 |
| Initial   |         100,000 |        10,000 |              20,000 |       1,024 |  50,000 |           100,000 |
| Long-term |         250,000 |        25,000 |              50,000 |       2,048 | 100,000 |           250,000 |

The operations check loads the catalog-backed workspace controller, enters an exact deep location, opens a wide tree at its last sibling, and moves half of that tree's siblings to another tree. It checks Undo, Redo, and IndexedDB reopen. The retention check opens the standalone catalog with both protected and expired branches. It verifies the new purge facts, protected notes and draft, repaired references, and an unchanged second open.

The requests check exercises the real IndexedDB paths for versioned writes and deep navigation. It verifies the source batch budget, exact Markdown and versions, transaction rollback after a later invalid source, and exact ancestry validation with both 80 and 4,097 trees. The read counter counts single-header lookups. It excludes the separate count and bulk read on the tree index.

## Move one large tree

```sh
node tests/scale-app/shapes/run.mjs tiny tree
node tests/scale-app/shapes/run.mjs initial tree
node tests/scale-app/shapes/run.mjs long-term tree
node tests/scale-app/shapes/run.mjs tiny tree-root
node tests/scale-app/shapes/run.mjs initial tree-root
node tests/scale-app/shapes/run.mjs long-term tree-root
```

The tree check moves one tree between two live parents with existing children. At 512, 100,000, and 250,000 entries, the moved tree has 40, 10,000, and 25,000 descendants, respectively. Up to ten children per parent spread those descendants across multiple levels. The remaining entries sit under a separate Root tree. The short-source fixture measures local structure and excludes drafts, prior purge facts, and sync.

The `tree-root` check moves the same single tree from Root into a live parent, then moves it back to its original position at the end of Root. Both directions append as the Move dialog does. Each direction starts with a fresh move and includes Undo and Redo. The fixture keeps 40, 10,000, or 25,000 entries in Trash, including 4, 1,000, or 2,500 detached deleted roots. The live Root stays narrow so the test isolates the cost of moving one large tree and checking the retained Trash.

The timings cover controller capture, move and history recording, Undo, Redo, and reopening. Separate checks verify the saved row totals, exact descendant Markdown and parent edges, retained Trash entries, exact sibling order, and structural receipts. Reported proof rows count both captured states. Receipt sizes measure the UTF-8 length of each serialized local receipt for the move, Undo, and Redo.

The catalog reads both complete sibling lists and their ancestor paths during capture and inside the move and history write transactions. The controller reads the same scoped structure after each fresh move to record history. A move to or from Root checks that both root orders agree exactly with the live and Trash headers in the sparse index maintained by catalog writes. A full validated export also detects a missing unrelated header or a root omitted from both the index and its order. The captured proof contains 14 rows for `tree` and 12 rows for `tree-root`, counting the live entries before and after each move. Both checks exercise the local catalog-backed controller and IndexedDB.

Run one fixture at a time. Each run builds an in-memory bundle and passes the output through Playwright request interception. Its fresh profile lives under the ignored `.projects/scale/shapes/` directory and is normally removed on exit. The launcher samples the profile once per second and at completion. The short-source checks fail above 950 MiB. The full-size variant below has a separate limit. Sampling cannot cap usage between checks.

Each measurement follows the preceding checks in the same profile. Auditing saved rows can warm caches before later steps. These timings cover the controller and local storage. They exclude the Move dialog and rendering.

## Move a tree at full source size

```sh
node tests/scale-app/shapes/run.mjs initial tree-root-full
node tests/scale-app/shapes/run.mjs long-term tree-root-full
```

Run one at a time. The full check needs at least 12.5 GB of free space to start. It samples the disposable profile once per second and stops around 4,200 MiB of profile data or below 8.25 GB free. A stalled check times out after 20 minutes. If the browser cannot close or cleanup fails, the command exits unsuccessfully and reports the retained path. The same Root move, history, and reopen checks run with 100 MiB or 1 GiB of saved UTF-8 Markdown. One descendant holds 1 MiB. The rest use evenly sized synthetic text. Scale supplies the usual draft and permanent deletion counts. These checks verify the counts and one exact draft inside the moved tree after each move and reopen. The controller opens directly, without the editor’s background search index. Individual timings measure local operations on a narrow Root. Row audits between operations can warm subsequent reads. They do not simulate pending receipts, a signed-in account, or an upload. Measure input and paint separately in the integrated editor.

## Interrupt an overdue Trash cleanup

```sh
node tests/scale-app/shapes/run.mjs tiny retention-crash
node tests/scale-app/shapes/run.mjs initial retention-crash
node tests/scale-app/shapes/run.mjs long-term retention-crash
```

Use Chromium only. The small rehearsal uses 512 entries and 1 MiB. The two larger runs use 100 MiB and 1 GiB of evenly padded saved text and the full-size disk guards above. For the first attempt, Scale drives the real cleanup worker directly so the normal scheduler timeout cannot cancel the transaction. A test hook keeps the transaction open with reads after the receipt request succeeds. Playwright crashes the disposable renderer at that point. On a new page in the same profile, Scale compares the active manifest, affected orders, restore pointer, counts, and exact source of every cleanup candidate before retrying. It verifies the eligible removals, protected draft and note, and a second open without duplicate work. The retry uses the ordinary scheduler and worker. This exercises local IndexedDB rollback. It does not simulate power loss or cloud cleanup.
