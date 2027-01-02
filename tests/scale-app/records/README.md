# Record sync experiment

Compare small edits, large sources, and structural changes without enabling a new storage format in a release. The [Scale editor](../README.md) can build a separate loopback trial with a mocked provider. Use Node 24 and the repository’s locked dependencies.

```sh
pnpm exec playwright install chromium
pnpm exec vitest run tests/unit/catalog-record*.test.ts
node tests/scale-app/records/run.ts chromium
node tests/scale-app/records/run.ts chromium peer
node tests/scale-app/records/run.ts chromium pressure 39
node tests/scale-app/records/run.ts chromium history 32
for size in 100 1024; do
  node --experimental-transform-types --max-old-space-size=384 tests/scale-app/records/scale.ts "$size"
done
```

**Preserve the editor UI and interaction.** Compare the ordinary and trial builds at the same window size. Check signed-in, submitted, edited, reopened, and narrow layouts, keyboard focus, selection, scroll position, and private draft recovery. Keep controls, copy, shortcuts, and accessibility behavior unchanged. Mask dynamic timestamps when comparing screenshots. Local acknowledgment and cloud confirmation remain separate.

Run one trial at a time. The editor trial uses port 4687 and builds in a temporary directory. It selects the compiled record transport with `SCRATCHTREE_RECORD_SYNC=1`, checks the release digest, uses fresh Chromium contexts, and routes synthetic requests to a loopback fixture. It needs no external account. The fixture counts request and JSON response bytes at its own boundary. It includes the mock account grant and excludes headers, browser preflight, and the local app shell. It requires at most 1,000 bytes in two requests for a steady unchanged check and at most 20,000 bytes in four requests for each sampled save, edit, and completion. Provider envelopes differ. Chromium supports interception of these worker requests. The mock does not establish WebKit or native sign-in behavior.

The trial exercises independent clients, a private draft across reload, a lost response, a corrupted confirmation, a damaged cold replica, a daily Trash sweep after 181 days, and two additions starting at the same revision. It checks that an interrupted save can settle once. An offline append can follow a competing append only if the original notes and order, groups, and purge facts are unchanged and both runs contain distinct new notes at the end of the same live stream. Other changes use the ordinary reconciliation rules.

The standard run checks that an already confirmed device can pick up a peer edit in five calls when the SDK replica is warm. The two cases cover the first check after a publication or join and a later check on the same server day. The separate `peer` trial injects a changed earlier receipt, an outdated pull, another publication during adoption, an in-flight reservation, and a completed local save during discovery. It verifies that retry recovers the incoming notes, private drafts stay local, and concurrent appends survive exactly once.

The pressure trial loads 1–39 synthetic notes of 900,000 ASCII characters plus labels and samples a 10 ms editor timer across four small saves. A gap can include browser automation, rendering, diagnostics, and other work. Elapsed time includes polling. The history trial toggles completion 1–250 times, reloads the same profile, and signs in a fresh peer. The fixture replays mutations on new SDK connections. Compare retained receipt sizes separately from the replay total, which is specific to the mock.

The size runs stream 100,000 items with 100 MiB of text and 250,000 with 1 GiB through bounded windows. They verify round trips, sample a small edit and an edit in a 1 MiB note, and check that moving the root of a tree leaves every descendant intact. Delta sizes include changed row IDs, data, and removal keys. They exclude provider metadata, authentication, and readback. These runs do not send an oversized library or exercise a complete 1 GiB sync session.

## How the trial works

- Each saved note has metadata and linked UTF-8 text pages. A previous-sibling link and optional index for sparse positions keep most placements stable. A metadata edit leaves text alone. The editor still saves drafts on the device.
- Group membership and sparse positions can exceed a single migration batch. Keep small metadata inline. Split larger values into linked pages, preserving unchanged pages on either side of an edit. For incremental comparison, load only the changed long values and verify them against the confirmed journal.
- A transaction inserts an immutable revision receipt and updates the changed rows and current revision marker. A receipt commits to the ordered list of fixed-size block hashes in the existing local journal. A fresh reader must reconstruct that list from the records and validate the shared library.
- A successful push alone cannot confirm a save. For a small ordinary write, the client reads the exact receipt, then the complete set of rows for the publication, including its moving marker. An unchanged check verifies the marker under the normal account grant. A missing response preserves the pending journal entry. Competing receipts and larger changes use a separate read-only replica.
- When a verified marker moves, the editor checks the exact earlier receipt in the freshly pulled history and requires a newer revision of the same library. It checks the live marker before adoption and again before confirmation. A daily maintenance check can discover the change after its first worker finishes. It continues once under the original access grant and deadline if the saved revision and ledger still match. A local save reserved at the discovery check defers the pull. After a failed pull, retry starts at the durable receipt.
- A dedicated worker processes the local journal, compares revisions, and requests only changed source chains during an incremental write. The editor retains the SDK, grant, publication lock, and installation barrier. Losing the worker cancels the channel. Private credentials stay in the editor.
- After a restart, an eligible saved baseline requires its exact receipt, moving marker, and an absent successor after local verification. The worker still verifies the local journal and compares the saved notes. A newer marker requires discovery. An outstanding proposal, replacement, or initial join cannot take this shortcut.
- The format changes in the same logical tables. Use synthetic profiles only. The editor never converts an existing block account by itself. The default build and storage allowance stay unchanged.

## Before activation

The ordinary editor still uses the block transport. See the [coordinated upgrade](../../../docs/RELEASING.md#catalog-block-to-record-upgrade) for the matching editor and account profiles. The existing journal remains on the device. A retained interrupted upload can have an occupied block slot before the first record receipt. Resolve its exact outcome using the independently validated history.

Every supported record writer inserts its slot and moves the marker in one conditional transaction. Warm unchanged checks use that marker under a current account grant. They do not scan for out-of-protocol changes, such as a manually inserted block slot that leaves the marker untouched. Restart checks the next slot, and a full read checks the contiguous history and rejects repeated publication IDs. An old writer cannot parse a record predecessor. Quiesce all writers before cutover because the account service cannot cancel requests already in flight.

Bound initial uploads, large replacements, cold reads, retained receipts, and cleanup. Test interrupted transfers and independent device recovery. A large first upload cannot depend on one provider transaction.

The [migration rehearsal](staging/README.md) models a separate dormant namespace, bounded chunks, a writer fence, and rollback in memory. It cannot enforce any of those conditions on a live provider. Never enable this trial for existing accounts.

Cold replica construction, the first write after a restart, incoming data, large replacements, removals, and recovery can still require expensive processing on the editor thread. Measure those separately from steady writes. Verify durable staging, account-service support, memory use, high-entropy sources, large groups, sparse order, and extended histories before activation.
