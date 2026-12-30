# Shared storage allowance experiment

Run `pnpm test:unit tests/unit/catalog-quota.test.ts` from the repository root with Node 24.21.0. The test creates temporary SQLite files for the synthetic authority and its device queue. Two Node workers open independent connections to the same authority for the race. No installed app, service, or account is involved.

## What counts

The proposed account measure is the UTF-8 length of [`sharedKey`](../../../src/lib/sync/confirmation.ts) for the entire active `SharedEnvelope`. The serialized representation includes the epoch, notes and their placement (including Trash), orders, group metadata, purge records, JSON punctuation, and escaping. Moving a note to Trash leaves its source in the count. Purging it still costs the size of the retained marker. Device drafts, recovery, Undo, and preferences never enter the envelope. This measure excludes implementation overhead such as service receipts, retired versions, indexes, backups, and replication. It does not establish provider usage or cost.

The [quota tests](../../unit/catalog-quota.test.ts) pin the exact JSON and 873 UTF-8 bytes for a small library with escaped Markdown, Unicode, Trash, orders, groups, and a purge marker. The encoding and receipts apply to this experiment only. A durable service would need a versioned encoding and an upgrade test against existing receipts.

The service checks row fields and validates the projected library. The Cloud projector can silently treat a parent note as a tree or ignore duplicate and missing IDs in an order. The prototype stores and charges those raw rows unchanged. Only a trusted command handler should submit a full state, authorize structural changes, and remove stale order entries. A valid projection alone cannot establish that the submitted raw rows obey all command rules.

Usage is normal below 28,000,000 bytes. The approaching warning starts at 28,000,000. The included allowance notice replaces it at 32,000,000. Exactly 36,000,000 is full. A rejected increase reports the existing usage and leaves the previous version intact.

## Protocol

1. A trusted service binds the authenticated actor independently of each request. Provisioning creates one empty epoch per synthetic account. The service owns all shared writes. A request captures its account, epoch, operation ID, expected revision, and either a source edit with its exact previous row or a complete proposed shared state. Full proposals require a trusted command handler to authorize the underlying action.
2. The device and service reject invalid numeric fields before serialization. The service takes the SQLite write lock before reading the current state. It checks the binding, looks for an exact durable receipt, and rejects stale revisions. Reuse of an accepted ID with a different request fails. A matching receipt reports the original accepted revision and current usage without applying the request again.
3. The service validates the proposed shared rows, checks the exact previous row for edits, requires a purge fact for every disappearing note, preserves all prior facts, and rejects resurrection, including case aliases. It measures the entire canonical proposal. Updating the state, incrementing the revision, and recording the receipt commit together. A storage failure rolls them all back.
4. The device saves source edits durably before sending. A lost reply leaves the exact attempt available for retry. A stale response with no receipt permits a new attempt only after the device saves a strictly newer server revision. A request ahead of the server stays pending for reconciliation. The service still requires the exact captured row. The device removes work only after a receipt and a matching current row. Superseded and conflicting inputs stay available.
5. A flush skips later edits to a blocked note but tries independent edits after quota, stale revision, or conflict responses. A thrown validation, storage, or transport error stops the flush and preserves outstanding edits. After progress it retries waiting work, allowing a space reduction to unblock an earlier increase. An external reduction needs a new flush, for example when a fresh server revision arrives.

## Evidence limits

This is a correctness experiment with one active epoch, a full-state transaction, and one local queue writer. It retains markers and receipts indefinitely. The existing shared projection still enforces its item and per-source limits. This experiment does not exercise epoch replacement, marker retirement, provider transport, sign-out, UI, recovery exports, or large-library throughput. The queue models source edits only. A dependent edit that shrinks the same blocked note requires separate reconciliation. Concurrent authentication changes, resource bounds for requests and receipts, command authorization, and confirmed outcomes for other operations need separate work.

The current direct Dexie Cloud SDK and maintenance writers bypass this authority. Production enforcement would require a single trusted admission path or equivalent provider-side guarantees for **every** mutation, including older clients, first sync, imports, merges, offline replay, and cleanup. Publishing a client-side counter or checking usage separately before an SDK write cannot ensure the limit. No production path or limit changes here.
