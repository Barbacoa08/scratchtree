# Block-to-record transfer rehearsal

The isolated rehearsal reads a saved block journal and stages the same library as records under a separate namespace. It uses the existing block reader, record codec, and compact receipt. The retained journal supplies the exact old revision and bytes for rollback. Private drafts, interrupted commands, and other device state stay outside the shared library. Device-side preservation and recovery require their own rehearsal.

Run with Node 24 and the locked dependencies.

```sh
pnpm exec vitest run tests/unit/catalog-record-staging.test.ts
pnpm test:browser tests/browser/catalog-record-upgrade.pw.ts
for kib in 64 256 1024 2048; do
  node --experimental-transform-types --max-old-space-size=640 tests/scale-app/records/staging/compare.ts "$kib"
done
```

The comparison generates 35.9 MB of saved Markdown, a 1 MiB note, 12,000 notes, 6,000 purge facts, two groups, and sparse positions. It compares the first upload and rechecks the acknowledged first quarter after simulating a lost reply. It then verifies the stored rows from a separate read path, switches the active namespace, reads the activated records, and rolls back. Transfer counts are application bodies for the staged rows and manifest. HTTP envelopes, compression, authorization, and provider persistence are outside the measurement. Times measure local execution.

## Transfer and cutover

1. Pin the exact source head and validate every block. Encode its notes, groups, purge facts, and library generation with the record codec. Start the dormant record namespace at revision one. Keep the old head and data intact.
2. Send a bounded manifest and ordered binary chunks containing tab-delimited keys and the already encoded JSON value of each row. A row can span multiple chunks. The manifest binds the dormant namespace to the exact source, the destination receipt, and each chunk’s length and digest. The upload can resume after verifying the stored prefix against that manifest. An append accepts only the next chunk or an exact retry.
3. After upload, acquire the write fence against the pinned source. Any newer admitted block publication makes the candidate stale. Both formats recheck the current writer ticket at commit, including operations that began before the fence. Finish materializing the records and independently decode them, reconstruct the receipt, and compare the logical result with a fresh verified read of the retained original. Activate only after that evidence, through a conditional namespace switch.
4. Rollback conditionally selects the retained old namespace while the exact activated seed is still current. Any newer accepted record publication makes this rollback unavailable. The active version changes on fence acquisition, release, activation, rollback, and every successful publication.

The chunk payload can be 4 KiB to 2 MiB, the manifest can be at most 256 KiB, and the total staged record payload can be at most 512 MiB. These are rehearsal transport bounds. The source retains the existing 36,000,000-byte paid allowance, and the ordinary note size limit is unchanged. The rehearsal still assembles whole journal and logical views in memory.

The authority lives entirely in the test process. A resumed client recreates its plan against retained simulated storage. Durable restart, provider transactions, and a fence covering the account service, background maintenance, and all older clients require separate implementation and verification. A production switch also needs explicit authorization, device-local recovery checks, and a decision for clients with newer pending work.

## Existing devices

The browser rehearsal opens two synthetic Dexie databases against the in-memory authority. Only the original, exact common baseline can be rebound. The trial replaces the local sync journal in one transaction under the normal sync lock, leaves note data alone, and verifies the result after reopening. Offline edits are still pending local work. The second device can join at the verified seed after a peer has advanced, then use the ordinary reconciliation code to combine independent edits. Rollback before a new record publication pins the exact archived block order and chunk boundaries for delayed devices, even after a peer resumes block writes. The next verified cutover replaces that transition.

Tests cover interrupted local commit, restart, private drafts, peer changes, and an unresolved upload that must stay intact. A device with an older baseline, active hold, pending proposal, or unfinished replacement needs separate recovery. This is a one-time handoff rehearsal, not a persistent routing system. A production coordinator must retain authenticated transition evidence, check the active route on every write, and distinguish migrated devices from old clients after further updates or a rollback.
