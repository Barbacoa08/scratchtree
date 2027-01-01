# Coordinated Catalog upgrade rehearsal

Run these from the repository root with Node 24, the locked dependencies, and Playwright Chromium and WebKit installed. Each run starts two disposable profiles, closes the old editors, performs a synthetic transfer, and reopens the same profiles. The web scenario exercises the normal worker update controls. Native scenarios use a compiled desktop frontend and simulated host commands. These do not test a packaged app, Keychain continuity, or real account services.

```sh
pnpm exec vitest run tests/unit/catalog-record-coordinated.test.ts
node tests/scale-app/records/coordinated/run.ts
node tests/scale-app/records/coordinated/run.ts native chromium
node tests/scale-app/records/coordinated/run.ts native webkit
node tests/scale-app/records/coordinated/run.ts native chromium lost
node tests/scale-app/records/coordinated/run.ts native chromium rival
```

Use the defaults and run sequentially. The web fixture uses port 4688 and the desktop fixture uses 4689. The synthetic operator is a separate loopback bundle. Never supply credentials or a real account. Keep these files out of the shipped editor.

The fixture includes one frozen V8 library pointer and its optional Favorites and groups row. The transfer preserves both rows exactly. Current memberships come from the Catalog. Additional V8 epochs, unknown rows, or mismatched metadata require separate review before transfer. A consecutive save on the first profile must use the same four requests as a regular warm save.

Both profiles must retain their own draft and session, recover the original note, and publish changes in both directions. The lost-response case commits a block revision without letting its writer see the reply. In the rival case another editor wins that revision. Check that each save appears once, both devices retain their exact draft after reopening, and the synthetic draft label is absent from accepted record data. This assertion does not inspect every attempted request.

## Transfer contract

The [coordinated release procedure](../../../../docs/RELEASING.md#catalog-block-to-record-upgrade) requires all writers to stop. An account grant cannot stop an already admitted write. The adapter uses a disposable writer for staging and a fresh independent reader for each inspection. End the attempt by aborting its signal. Keep its block archive, account, issuer, and one reviewed publication ID together in private storage. The archive covers the shared journal and any legacy release controls. It cannot restore device-only work or replace the user's backup.

- Validate the contiguous block journal, inherited keys, referenced bodies, and exact old rows. Before switching the service, run `preflightBlockJournal(archive, publication)` from the private operator offline with the exact reviewed input. It needs no provider or credentials. Record the proposed head, batch count, largest serialized batch, and row count privately. Stop on any validation failure. Recheck the original cloud rows and compare the resulting head against the preflight before reopening editors. Retain active and retired blocks, including the original release evidence when present.
- Stage missing record rows by insert only, up to 1,000 rows and 1 MiB of serialized rows per batch. This bound excludes SDK framing. Read everything back and reconstruct the verified library before appending one receipt and marker together.
- If interrupted, use the same frozen archive and publication ID. A matching partial transfer can resume. A matching completed transfer verifies without rewriting. A different publication, changed old data, or mismatched staging stops the attempt.
- Verify again after publication. The same library ID and generation allow ordinary device reconciliation. Preserve all old data. The retained history by itself cannot roll back later record edits.

This is distinct from the [alternate namespace experiment](../staging/README.md). The coordinated design keeps one contiguous slot sequence. Its batch limit bounds staging writes only. The operator still materializes the source, archive, and destination, and requires independent full reads. Measure peak memory and storage on representative data before use.
