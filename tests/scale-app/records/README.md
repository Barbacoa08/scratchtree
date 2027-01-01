# Record sync experiment

Compare small edits, large sources, and structural changes without enabling a new storage format in a release. The [Scale editor](../README.md) can build a separate loopback trial with a mocked provider. Use Node 24 and the repository’s locked dependencies.

```sh
pnpm exec playwright install chromium
pnpm exec vitest run tests/unit/catalog-record*.test.ts
node tests/scale-app/records/run.ts chromium
for size in 100 1024; do
  node --experimental-transform-types --max-old-space-size=384 tests/scale-app/records/scale.ts "$size"
done
```

Run one trial at a time. The editor trial uses port 4687 and builds in a temporary directory. It substitutes the record transport in that copy, checks the release digest, uses fresh Chromium contexts, and routes synthetic requests to a loopback fixture. It needs no external account. The mock counts request and response bodies for ordinary writes, excludes browser preflight, and uses smaller reply envelopes than a hosted provider. Chromium supports interception of these worker requests. The mock does not establish WebKit or native sign-in behavior.

The trial exercises independent clients, a private draft across reload, a lost response, a corrupted confirmation, a damaged cold replica, a daily Trash sweep after 181 days, and two additions starting at the same revision. It checks that an interrupted save can settle once. An offline append can follow a competing append only if the original notes and order, groups, and purge facts are unchanged and both runs contain distinct new notes at the end of the same live stream. Other changes use the ordinary reconciliation rules.

The size runs stream 100,000 items with 100 MiB of text and 250,000 with 1 GiB through bounded windows. They verify round trips, sample a small edit and an edit in a 1 MiB note, and check that moving the root of a tree leaves every descendant intact. Delta sizes include changed row IDs, data, and removal keys. They exclude provider metadata, authentication, and readback. These runs do not send an oversized library or exercise a complete 1 GiB sync session.

## How the trial works

- Each saved note has metadata and linked UTF-8 text pages. A previous-sibling link and optional index for sparse positions keep most placements stable. A metadata edit leaves text alone. The editor still saves drafts on the device.
- A transaction inserts an immutable revision receipt and updates the changed rows and current revision marker. A receipt commits to the ordered list of fixed-size block hashes in the existing local journal. A fresh reader must reconstruct that list from the records and validate the shared library.
- A successful push alone cannot confirm a save. For a small ordinary write, the client reads the exact receipt, then the complete set of rows for the publication, including its moving marker. An unchanged check verifies the marker under the normal account grant. A missing response preserves the pending journal entry. Competing receipts and larger changes use a separate read-only replica.
- The trial uses a different wire format in the same logical tables. Never run it on an existing account or deploy its build. No automatic conversion, plan increase, or release path is included.

## Before activation

The ordinary editor still uses the block transport. An upgrade needs an explicit format fence for older clients, a verified transfer and rollback plan, and account-service support for the new receipt. Bound initial uploads, large replacements, cold reads, retained receipts, and cleanup. Test interrupted transfers and independent device recovery. A large first upload cannot depend on one provider transaction.

The experiment still constructs and validates whole-library journal views on the foreground thread. Measure input latency during active sync and move that work off the editor thread before using it in a release. Measure first sign-in and catch-up separately from steady writes. Deletions, large edits, and conflict recovery can still trigger full verification. Test high-entropy and heavily escaped text, large groups, sparse imported order, and extended revision histories.
