# Scratchtree Scale tree shapes

Run these loopback-only Chromium diagnostics in a disposable browser profile. The fixture uses short Markdown to isolate shape and record counts within a 1 GiB disk allowance. The timings are diagnostic. Use the full [Scale workloads](../README.md) for acceptance.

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
```

The tree check moves one tree between two live parents with existing children. At 512, 100,000, and 250,000 entries, the moved tree has 40, 10,000, and 25,000 descendants, respectively. Up to ten children per parent spread those descendants across multiple levels. The remaining entries sit under a separate Root tree. The short-source fixture measures local structure and excludes drafts, prior purge facts, and sync.

The timings cover controller capture, move and history recording, Undo, Redo, and reopening. Separate checks verify the saved row totals, exact descendant Markdown and parent edges, exact sibling order, and structural receipts. Reported proof rows count both captured states. Receipt sizes measure the UTF-8 length of each serialized local receipt for the move, Undo, and Redo.

The live move reads both complete sibling lists and their ancestor paths. This fixture expects 14 proof rows for its seven relevant entries before and after the move. A move to or from Root also counts indexed children and verifies the individual Trash roots. Those costs depend on the library shape and are outside this specific measurement.

Run one fixture at a time. Each run builds an in-memory bundle and passes the output through Playwright request interception. Its fresh profile lives under the ignored `.projects/scale/shapes/` directory and is removed on exit. The launcher samples the profile once per second and at completion. It fails above 950 MiB. Sampling cannot cap usage between checks.
