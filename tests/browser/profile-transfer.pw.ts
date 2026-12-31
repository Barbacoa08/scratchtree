import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

declare const probe: typeof import('../fixtures/profile-transfer');
test.use({ baseURL: 'http://127.0.0.1:4873' });
test.beforeEach(async ({ page }) => {
  await installCatalogProbe(page, './profile-transfer.ts');
});
test('an explicit transfer retains detached edits, device data, and unconfirmed V8 commands across restarts and rollback', async ({
  page,
}) => {
  const original = await page.evaluate(() => probe.seed());
  expect(original.pending.map((p) => p.localApplied)).toEqual([true, false]);
  const copied = await page.evaluate(async () => {
    const db = probe.catalog();
    const m = await probe.transferV8Profile(db, probe.options());
    const link = await probe.readLedger(db, probe.account, m);
    db.close();
    return { m, link };
  });
  expect(copied.link).toMatchObject({
    account: 'synthetic-owner',
    baseline: null,
    pending: null,
  });
  await installCatalogProbe(page, './profile-transfer.ts');
  const result = await page.evaluate(async () => {
    const db = probe.catalog();
    const replay = await probe.transferV8Profile(db, probe.options());
    const saved = await probe.CatalogSession.open(db, { kind: 'local' });
    const [note] = await saved.lookup([probe.id]);
    const expected = await probe.edit(db);
    db.close();
    return { replay, note, expected };
  });
  expect(result.replay).toEqual(copied.m);
  expect(result.note.markdown).toBe('After detachment 🌲\r\n');
  await installCatalogProbe(page, './profile-transfer.ts');
  const returned = await page.evaluate(async (expected) => {
    const db = probe.catalog();
    const request = {
      ...probe.options(),
      expected,
      targetName: probe.targetName,
    };
    await probe.rollbackV8Profile(db, request);
    await probe.rollbackV8Profile(db, request);
    db.close();
    const session = await probe.openV8(probe.targetName);
    try {
      const workspace = await session.repository.loadWorkspace();
      const reopened = probe.catalog();
      try {
        await probe.rollbackV8Profile(reopened, request);
      } finally {
        reopened.close();
      }
      return {
        workspace,
        original: await probe.readV8(probe.sourceName),
        target: await probe.readV8(probe.targetName),
      };
    } finally {
      session.close();
    }
  }, result.expected);
  expect(returned.original).toEqual(original);
  const { target, workspace } = returned;
  expect(target.activation).toEqual(original.activation);
  expect(target.library.groups).toEqual(original.library.groups);
  expect(target.library.items).toEqual(
    original.library.items.map((n) =>
      n.markdown.startsWith('After')
        ? { ...n, markdown: 'Catalog edit 🧭', updatedAt: expect.any(Number) }
        : n,
    ),
  );
  expect(workspace.items).toEqual(target.library.items);
  expect(target.purges).toEqual([
    { ...original.purges[0], epoch: target.epoch },
  ]);
  expect(target.device.undoDeleteIds).toEqual(original.device.undoDeleteIds);
  expect(target.device.recovery).toEqual(original.device.recovery);
  expect(workspace.drafts.map((d) => d.markdown).sort()).toEqual([
    'More private input',
    'Private draft',
  ]);
  expect(target.pending.slice(0, 2)).toEqual(original.pending);
  expect(target.pending[2]).toMatchObject({
    command: {
      kind: 'replaceLibrary',
      previousEpoch: original.epoch,
      newEpoch: target.epoch,
    },
    localApplied: true,
  });
  expect(target.epoch).not.toBe(original.epoch);
  expect(target.witnesses).toEqual([]);
  expect(target.other).toBeUndefined();
});

test('a lost catalog publication reply blocks rollback until the same account confirms it, and private data stays local', async ({
  page,
}) => {
  const result = await page.evaluate(() => probe.interruptedPublication());
  expect(result.first).toBe('Interrupted publication');
  expect(result.interrupted).toMatch(/outstanding catalog sync/);
  expect(result.different).toMatch(/account/);
  expect(result.retry.status).toBe('confirmed');
  expect(result.received).toEqual(result.retry);
  expect(result.note.markdown).toBe('Catalog edit 🧭');
  expect(result.privateRows).toBe(0);
  expect(result.wire).not.toMatch(
    /Private|private|Uncommitted|drafts|recovery|undoDeleteIds/,
  );
  expect(result.target.witnesses).toEqual([]);
  expect(result.target.pending).toHaveLength(3);
  expect(await page.evaluate(() => probe.rejoin())).toEqual({
    admitted: ['replaceLibrary'],
    conflicts: [],
    remote: 'A later V8 edit',
    retained: true,
  });
});

test('only an explicitly selected and fully detached account can initialize a catalog', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    await probe.seed();
    const db = probe.catalog();
    const source = new probe.ScratchtreeDatabase({ name: probe.sourceName });
    const run = (options = probe.options()) =>
      probe.transferV8Profile(db, options).catch((e) => e.message);
    try {
      const wrongProfile = await run({
        ...probe.options(),
        sourceName: 'not-a-test-profile',
      });
      const wrongAccount = await run({
        ...probe.options(),
        account: 'wrong-user',
      });
      const activation = await probe.readActivation(source);
      await probe.setActivation(source, { ...activation, cleanupNeeded: true });
      const cleanup = await run();
      await probe.setActivation(source, {
        ...activation,
        mode: 'attached',
        baseline: null,
      });
      const attached = await run();
      await probe.setActivation(source, activation);
      await source.device.add({
        key: 'raw-buffer:emergency',
        value: { markdown: 'Unsaved note' },
      });
      const raw = await run();
      await source.device.delete('raw-buffer:emergency');
      await source.device.add({ key: 'peer-buffer:local:held', value: {} });
      const held = await run();
      return {
        wrongProfile,
        wrongAccount,
        cleanup,
        attached,
        held,
        raw,
        manifests: await db.manifest.count(),
      };
    } finally {
      db.close();
      source.close();
    }
  });
  expect(result.wrongProfile).toMatch(/disposable/);
  expect(result.wrongAccount).toMatch(/same V8 account/);
  expect(result.cleanup).toMatch(/signing out/);
  expect(result.attached).toMatch(/signing out/);
  expect(result.raw).toMatch(/Raw input needs recovery adoption/);
  expect(result.held).toMatch(/retained V8 input/);
  expect(result.manifests).toBe(0);
});

test('a failed publication can retry without mixing a source changed after transfer or replacing an occupied V8 profile', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const original = await probe.seed();
    const db = probe.catalog();
    const target = new probe.ScratchtreeDatabase({ name: probe.targetName });
    const fail = (key: unknown) => {
      if (key === 'active') throw Error('Interrupt activation.');
    };
    try {
      db.manifest.hook('creating', fail);
      const failed = await probe
        .transferV8Profile(db, probe.options())
        .catch((e) => e.message);
      const empty = await Promise.all(db.tables.map((t) => t.count()));
      db.close();
      await db.open();
      db.manifest.hook('creating').unsubscribe(fail);
      const unchanged = await probe.readV8(probe.sourceName);
      const initial = await probe.transferV8Profile(db, probe.options());
      const expected = await probe.edit(db);
      const rollback = (name: string, bound = expected) =>
        probe
          .rollbackV8Profile(db, {
            ...probe.options(),
            expected: bound,
            targetName: name,
          })
          .catch((e) => e.message);
      const stale = await rollback(probe.targetName, {
        ...expected,
        revision: initial.revision,
      });
      const source = await rollback(probe.sourceName);
      await target.device.put({ key: 'protected', value: 'existing' });
      const occupied = await rollback(probe.targetName);
      const session = await probe.openV8(probe.sourceName);
      try {
        await session.repository.loadWorkspace();
        await session.repository.checkpointDraft('compose', 'A newer draft', 2);
      } finally {
        session.close();
      }
      const changed = await rollback(probe.targetName + '-other');
      const replay = await probe
        .transferV8Profile(db, probe.options())
        .catch((e) => e.message);
      return {
        original,
        unchanged,
        failed,
        empty,
        source,
        stale,
        occupied,
        changed,
        replay,
        protected: await target.device.toArray(),
        active: await db.manifest.get('active'),
        expected,
      };
    } finally {
      db.close();
      target.close();
    }
  });
  expect(result.failed).toMatch(/Interrupt activation/);
  expect(result.empty.every((count) => count === 0)).toBe(true);
  expect(result.original).toEqual(result.unchanged);
  expect(result.stale).toMatch(/Catalog changed/);
  expect(result.source).toMatch(/separate V8/);
  expect(result.occupied).toMatch(/empty V8/);
  expect(result.protected).toEqual([{ key: 'protected', value: 'existing' }]);
  expect(result.changed).toMatch(/profile changed/);
  expect(result.replay).toMatch(/profile changed/);
  expect(result.active).toMatchObject({ ...result.expected });
});

test('a catalog above V8 capacity stays editable until a smaller rollback fits', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const result = await page.evaluate(() => probe.overCapacity());
  expect(result.blocked).toMatch(/V8 backups support/);
  expect(result.opened).toBe(false);
  expect(result.journal).toMatch(/Pending recovery capacity/);
  expect(result.leftover.every((count) => count === 0)).toBe(true);
  expect(result.size).toBe(9);
  expect(result.items).toBe(13);
});

test('a changed V8 pending command cannot cross a profile boundary as if it were the recorded request', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const original = await probe.seed();
    const db = probe.catalog();
    const source = new probe.ScratchtreeDatabase({ name: probe.sourceName });
    try {
      const row = original.pending[1];
      if (row.command.kind !== 'saveItemSource')
        throw Error('Unexpected source intent.');
      row.command.markdown = 'Not the recorded request';
      await source.pending.put(row);
      const refusal = await probe
        .transferV8Profile(db, probe.options())
        .catch((e) => e.message);
      return { refusal, manifests: await db.manifest.count() };
    } finally {
      source.close();
      db.close();
    }
  });
  expect(result.refusal).toMatch(/pending V8 command/);
  expect(result.manifests).toBe(0);
});

test('an interrupted catalog activation can restart twice without duplicating the detached journal', async ({
  page,
}) => {
  const original = await page.evaluate(() => probe.seed());
  const interrupted = await page.evaluate(async () => {
    const db = probe.catalog();
    db.manifest.hook('creating', (key) => {
      if (key === 'active') {
        db.close();
        throw Error('Closed before publication');
      }
    });
    await probe.transferV8Profile(db, probe.options()).catch(() => {});
    const reopened = probe.catalog();
    try {
      return {
        active: await reopened.manifest.get('active'),
        staged: await reopened.sources.count(),
      };
    } finally {
      reopened.close();
    }
  });
  expect(interrupted.active).toBeUndefined();
  expect(interrupted.staged).toBe(original.library.items.length);
  await installCatalogProbe(page, './profile-transfer.ts');
  const result = await page.evaluate(async () => {
    const left = probe.catalog(),
      right = probe.catalog();
    try {
      const [first, second] = await Promise.all(
        [left, right].map((db) => probe.transferV8Profile(db, probe.options())),
      );
      const request = {
        ...probe.options(),
        expected: first,
        targetName: probe.targetName,
      };
      await probe.rollbackV8Profile(left, request);
      const target = await probe.readV8(probe.targetName);
      const writer = await probe.openV8(probe.targetName);
      try {
        await writer.repository.loadWorkspace();
        await writer.repository.checkpointDraft(
          'compose',
          'New rollback input',
          5,
        );
      } finally {
        writer.close();
      }
      const stale = await probe
        .rollbackV8Profile(right, request)
        .catch((error) => error.message);
      return {
        first,
        second,
        target,
        stale,
        count: await left.sources.count(),
        edited: await probe.readV8(probe.targetName),
      };
    } finally {
      left.close();
      right.close();
    }
  });
  expect(result.first).toEqual(result.second);
  expect(result.count).toBe(original.library.items.length);
  expect(result.target.epoch).toBe(original.epoch);
  expect(result.target.pending).toEqual(original.pending);
  expect(result.target.journal).toEqual(original.journal);
  expect(result.target.device).toEqual(original.device);
  expect(result.stale).toMatch(/rollback copy changed/);
  expect(result.edited.device.drafts).toContainEqual(
    expect.objectContaining({ markdown: 'New rollback input' }),
  );
});

test('an interrupted reply cannot acknowledge a changed catalog with an unchanged manifest', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const original = await probe.seed();
    const db = probe.catalog();
    try {
      const m = await probe.transferV8Profile(db, probe.options());
      const [record] = await db.recovery.toArray();
      if (record.record.kind !== 'source')
        throw Error('Expected source recovery');
      record.record.markdown = 'Changed recovery';
      await db.recovery.put(record);
      const replay = await probe
        .transferV8Profile(db, probe.options())
        .catch((error) => error.message);
      return {
        original,
        replay,
        manifest: await db.manifest.get('active'),
        m,
        retained: await probe.readV8(probe.sourceName),
      };
    } finally {
      db.close();
    }
  });
  expect(result.replay).toMatch(/copied V8 data changed/);
  expect(result.retained).toEqual(result.original);
  expect(result.manifest).toEqual(result.m);
});

test('rollback keeps a reconciled purge time even when shared note content has not changed', async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const original = await probe.seed();
    const db = probe.catalog();
    try {
      const m = await probe.transferV8Profile(db, probe.options());
      const row = original.purges[0];
      await db.tombstones.update([m.epoch, row.id.toLowerCase()], {
        purgedAt: 456,
      });
      await probe.rollbackV8Profile(db, {
        ...probe.options(),
        targetName: probe.targetName,
        expected: m,
      });
      return probe.rejoin(row.purgedAt);
    } finally {
      db.close();
    }
  });
  expect(outcome.purgedAt).toBe(456);
});
test('a separate interrupted archive appearing after the V8 scan stops rollback before any destination write', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    await probe.seed();
    const db = probe.catalog();
    try {
      const expected = await probe.transferV8Profile(db, probe.options());
      // Add an archive marker as the fresh destination is reserved. This
      // changes no note, revision, or receipt in the scanned manifest.
      const marker = 'interrupted-work-v1:' + expected.epoch + ':late';
      const table = db.table('manifest');
      table.hook('creating', (key) => {
        if (key === 'profile-companion-v1:' + probe.targetName)
          void table.add({ key: marker });
      });
      const error = await probe
        .rollbackV8Profile(db, {
          ...probe.options(),
          expected,
          targetName: probe.targetName,
        })
        .then(
          () => '',
          (e) => e.message,
        );
      return {
        error,
        marker: !!(await table.get(marker)),
        opened: await probe.ScratchtreeDatabase.exists(probe.targetName),
      };
    } finally {
      db.close();
    }
  });
  expect(result.marker).toBe(true);
  expect(result.error).toContain('separate interrupted work archive');
  expect(result.opened).toBe(false);
});

test('a rollback retry cannot overlook a late held input in its V8 copy', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    await probe.seed();
    const db = probe.catalog();
    const target = new probe.ScratchtreeDatabase({ name: probe.targetName });
    try {
      const expected = await probe.transferV8Profile(db, probe.options());
      const options = {
        ...probe.options(),
        expected,
        targetName: probe.targetName,
      };
      await probe.rollbackV8Profile(db, options);
      const key = 'peer-buffer:local:late';
      await target.device.put({ key, value: { markdown: 'Keep this' } });
      const message = await probe.rollbackV8Profile(db, options).then(
        () => '',
        (e) => e.message,
      );
      return { message, buffer: await target.device.get(key) };
    } finally {
      db.close();
      target.close();
    }
  });
  expect(result.message).toMatch(/retained V8 input/);
  expect(result.buffer?.value).toEqual({ markdown: 'Keep this' });
});

test('rollback preserves Undo across reopening a sparse Trash order', async ({
  page,
}) => {
  const ids = await page.evaluate(async () => {
    const original = await probe.seed();
    const db = probe.catalog();
    try {
      const expected = await probe.transferV8Profile(db, probe.options());
      const order = await db.orders.get([expected.epoch, 'root:trash']);
      if (!order || order.ids.length !== 1)
        throw Error('Expected one root in Trash');
      await db.orders.put({ ...order, positions: [5] });
      const request = {
        ...probe.options(),
        expected,
        targetName: probe.targetName,
      };
      await probe.rollbackV8Profile(db, request);
      const session = await probe.openV8(probe.targetName);
      try {
        const workspace = await session.repository.loadWorkspace();
        await probe.rollbackV8Profile(db, request);
        return [workspace.undoDeleteIds, original.device.undoDeleteIds];
      } finally {
        session.close();
      }
    } finally {
      db.close();
    }
  });
  expect(ids[0]).toEqual(ids[1]);
});

test('only the original disposable V8 source can coexist with its verified catalog account', async ({
  page,
}) => {
  await page.evaluate(async () => {
    await probe.seed();
    const db = probe.catalog();
    const check = async (name: string) => {
      try {
        await probe.verifyTransferCompanion(db, name);
      } catch {
        return;
      }
      throw Error('Allowed a mismatched transfer');
    };
    try {
      await check(probe.sourceName);
      await probe.transferV8Profile(db, probe.options());
      await probe.verifyTransferCompanion(db, probe.sourceName);
      await check('scratchtree-synthetic-v8-different');
      await check('scratchtree-local');
      const table = db.table('manifest');
      const original = await table.get(
        'profile-companion-v1:' + probe.sourceName,
      );
      for (const change of [
        { account: 'other' },
        { source: '0'.repeat(64) },
        { epoch: crypto.randomUUID() },
      ]) {
        await table.put({ ...original, ...change });
        await check(probe.sourceName);
      }
      await table.put(original);
      await table.delete(original.key);
      await check(probe.sourceName);
      const expected = await probe.transferV8Profile(db, probe.options());
      await probe.verifyTransferCompanion(db, probe.sourceName);
      const existing = new probe.ScratchtreeDatabase({
        name: probe.targetName,
      });
      await existing.open();
      existing.close();
      await check(probe.targetName);
      await probe.rollbackV8Profile(db, {
        ...probe.options(),
        targetName: probe.targetName,
        expected,
      });
      await probe.verifyTransferCompanion(db, probe.targetName);
      await table.bulkDelete([
        original.key,
        'profile-companion-v1:' + probe.targetName,
      ]);
      await check(probe.targetName);
      await probe.rollbackV8Profile(db, {
        ...probe.options(),
        targetName: probe.targetName,
        expected,
      });
      await probe.verifyTransferCompanion(db, probe.targetName);
      const ledger = await table.get('catalog-account-v1');
      await table.put({ ...ledger, pending: { invalid: true } });
      await probe.verifyTransferCompanion(db, probe.sourceName);
      await probe.readLedger(db, probe.account, expected).then(
        () => {
          throw Error('Accepted a damaged upload');
        },
        () => {},
      );
      await table.put({ ...ledger, account: 'other' });
      await check(probe.sourceName);
      await table.delete('catalog-account-v1');
      await check(probe.sourceName);
    } finally {
      db.close();
    }
  });
});
