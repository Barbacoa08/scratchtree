import { test, expect } from '@playwright/test';
import { catalogShell } from '../fixtures/catalog-shell';
const visit = catalogShell('./window-recovery-check');

test('an interrupted capture can be reviewed, archived, and reopened after closing its page', async ({
  page,
  context,
}) => {
  const url = '/workspace.html?recovery-' + crypto.randomUUID();
  await visit(page, url);
  await page.evaluate(() => window.recoveryProbe.prepare());
  await page.close();
  const fresh = await context.newPage();
  await visit(fresh, url);
  await expect(fresh.evaluate(() => window.full.open())).rejects.toThrow(
    /interrupted/i,
  );
  await expect(
    fresh.getByRole('heading', { name: /interrupted/i }),
  ).toBeVisible();
  const review = await fresh.evaluate(() => window.full.recovery());
  expect(review.holds).toHaveLength(1);
  expect(review.recovery).toHaveLength(0);
  await fresh.evaluate(
    (review) => window.full.archiveInterrupted(review),
    review,
  );
  await fresh.getByRole('button', { name: 'Try again' }).click();
  await expect(
    fresh.getByRole('textbox', { name: 'New note Markdown' }),
  ).toBeEditable();
  expect(await fresh.evaluate(() => window.full.ready())).toMatchObject({
    recovery: 1,
  });
  const result = await fresh.evaluate(() => window.full.recovery());
  expect(result.holds).toHaveLength(0);
  expect(result.recovery).toHaveLength(1);
  await expect(
    fresh.evaluate(() => window.recoveryProbe.interruptedFile()),
  ).rejects.toThrow(/No interrupted work/);
  expect(result.recovery[0].record).toMatchObject({
    kind: 'source',
    markdown: 'hold 1 雪\r\n',
    id: review.holds[0].id,
  });
  expect(
    await fresh.evaluate(() => window.full.state().snapshot.items),
  ).toEqual([]);
});

test('contention settles opening, keeps another editor protected, and allows a shell retry', async ({
  page,
  context,
}) => {
  const url = '/workspace.html?recovery-' + crypto.randomUUID();
  await visit(page, url);
  await page.evaluate(() => window.full.fixture());
  const first = await page.evaluate(() => window.full.open());
  const peer = await context.newPage();
  await visit(peer, url);
  await expect(peer.evaluate(() => window.full.open())).rejects.toThrow(
    /another tab/i,
  );
  await expect(
    peer.getByRole('heading', { name: /another tab/i }),
  ).toBeVisible();
  const exportOnly = await peer.evaluate(() => window.full.recovery());
  await expect(
    peer.evaluate(
      (review) => window.full.archiveInterrupted(review),
      exportOnly,
    ),
  ).rejects.toThrow(/another tab/i);
  await page.close();
  await peer.getByRole('button', { name: 'Try again' }).click();
  await expect(
    peer.getByRole('textbox', { name: 'New note Markdown' }),
  ).toBeEditable();
  expect(await peer.evaluate(() => window.full.ready())).toEqual(first);
});

test('a lost commit reply leaves one authoritative note and one receipt', async ({
  page,
  context,
}) => {
  const url = '/workspace.html?recovery-' + crypto.randomUUID();
  await visit(page, url);
  await page.evaluate(() => window.recoveryProbe.prepare('committed'));
  await page.close();
  const fresh = await context.newPage();
  await visit(fresh, url);
  const info = await fresh.evaluate(() => window.full.open());
  expect(info).toMatchObject({
    items: 1,
    sequence: 1,
    pending: 1,
    recovery: 0,
  });
  expect(await fresh.evaluate(() => window.full.recovery())).toMatchObject({
    holds: [],
    conflicts: [],
    recovery: [],
  });
  const receipts = await fresh.evaluate(() => window.recoveryProbe.receipts());
  expect(receipts).toHaveLength(1);
  const change = receipts[0].command.change;
  if (change.kind !== 'capture') throw Error('Expected a saved capture.');
  const items = await fresh.evaluate(() => window.full.state().snapshot.items);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    id: change.request.id,
    markdown: 'hold 1 雪\r\n',
    createdAt: receipts[0].command.at,
  });
});

test('a partial queue survives a peer edit, a newer draft, and a lost archive reply', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recovery-' + crypto.randomUUID());
  await page.evaluate(() => window.recoveryProbe.prepare('queue'));
  const review = await page.evaluate(() => window.full.recovery());
  const receipts = await page.evaluate(() => window.recoveryProbe.receipts());
  expect(review.holds).toHaveLength(3);
  expect(review.holds.filter((h) => h.queuedAt !== undefined)).toHaveLength(1);
  expect(receipts).toHaveLength(2);
  await expect(
    page.evaluate(async (review) => {
      await window.full.archiveInterrupted(review);
      throw Error('Lost archive reply');
    }, review),
  ).rejects.toThrow(/Lost archive reply/);
  await page.reload();
  await expect(
    page.evaluate((review) => window.full.archiveInterrupted(review), review),
  ).rejects.toThrow(/changed/);
  expect(await page.evaluate(() => window.full.open())).toMatchObject({
    pending: 2,
    items: 1,
    recovery: 3,
    revision: review.bound.revision + 1,
  });
  const result = await page.evaluate(() => window.full.recovery());
  expect(result.holds).toEqual([]);
  expect(result.recovery).toHaveLength(3);
  for (const { id, command, queuedAt } of review.holds) {
    const change = command.change;
    if (change.kind !== 'edit' && change.kind !== 'capture')
      throw Error('Wrong change.');
    const source = change.kind === 'edit' ? change : change.request;
    expect(result.recovery.find((r) => r.id === id)?.record).toEqual({
      id,
      kind: 'source',
      originEpoch: review.bound.epoch,
      reason: 'unknown',
      recordedAt: queuedAt ?? command.at,
      itemId: source.id,
      markdown: source.markdown,
    });
  }
  expect(await page.evaluate(() => window.recoveryProbe.receipts())).toEqual(
    receipts,
  );
  const snapshot = await page.evaluate(() => window.full.state().snapshot);
  expect(snapshot.items).toHaveLength(1);
  expect(snapshot.items[0].markdown).toBe('peer won');
  expect(snapshot.drafts).toMatchObject([
    { key: 'compose', revision: 5, markdown: 'newer draft' },
  ]);
});

test('a stale review and a failed archive preserve all held commands and fence delayed commits after retry', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recovery-' + crypto.randomUUID());
  await page.evaluate(() => window.recoveryProbe.prepare());
  const review = await page.evaluate(() => window.full.recovery());
  for (const altered of [
    { ...review.bound, epoch: crypto.randomUUID() },
    { ...review.bound, revision: review.bound.revision + 1 },
    { ...review.bound, sequence: review.bound.sequence + 1 },
    { ...review.bound, profile: { kind: 'local' as const } },
  ]) {
    await expect(
      page.evaluate((review) => window.full.archiveInterrupted(review), {
        ...review,
        bound: altered,
      }),
    ).rejects.toThrow(/changed/);
  }
  const altered = structuredClone(review);
  const change = altered.holds[0].command.change;
  if (change.kind !== 'capture') throw Error('Expected capture.');
  change.request.markdown += '!';
  await expect(
    page.evaluate((review) => window.full.archiveInterrupted(review), altered),
  ).rejects.toThrow(/changed/);
  expect(await page.evaluate(() => window.full.recovery())).toEqual(review);
  await page.evaluate(() => window.recoveryProbe.reserveAnother());
  const latest = await page.evaluate(() => window.full.recovery());
  expect(latest.bound).toEqual(review.bound);
  expect(latest.holds).toHaveLength(2);
  await expect(
    page.evaluate((review) => window.full.archiveInterrupted(review), review),
  ).rejects.toThrow(/changed/);
  await expect(
    page.evaluate(() => window.recoveryProbe.failSecondArchive()),
  ).rejects.toThrow(/quota/);
  expect(await page.evaluate(() => window.full.recovery())).toEqual(latest);
  await page.evaluate(
    (review) => window.full.archiveInterrupted(review),
    latest,
  );
  await expect(
    page.evaluate(() => window.recoveryProbe.delayedCommit()),
  ).rejects.toThrow(/changed/);
  expect(await page.evaluate(() => window.full.open())).toMatchObject({
    items: 0,
    recovery: 2,
    sequence: 0,
    pending: 0,
  });
});

test('an inconsistent acknowledgment blocks opening and preserves both records for export', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recovery-' + crypto.randomUUID());
  await page.evaluate(() => window.recoveryProbe.prepare('conflict'));
  const review = await page.evaluate(() => window.full.recovery());
  expect(review.holds).toHaveLength(1);
  expect(review.conflicts).toHaveLength(1);
  expect(review.conflicts[0].command).toEqual(review.holds[0].command);
  await expect(
    page.evaluate((review) => window.full.archiveInterrupted(review), review),
  ).rejects.toThrow(/inconsistent/i);
  await expect(page.evaluate(() => window.full.open())).rejects.toThrow(
    /interrupted/i,
  );
  expect(await page.evaluate(() => window.full.recovery())).toEqual(review);
});

test('an unrecognized command remains exportable without dropping its extra input', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recovery-' + crypto.randomUUID());
  await page.evaluate(() => window.recoveryProbe.prepare());
  await page.evaluate(() => window.recoveryProbe.damageHold());
  const review = await page.evaluate(() => window.full.recovery());
  expect(review.holds[0].command.change).toMatchObject({
    extraSource: 'unrecognized text 雪',
  });
  await expect(
    page.evaluate((review) => window.full.archiveInterrupted(review), review),
  ).rejects.toThrow(/inconsistent/i);
  expect(await page.evaluate(() => window.full.recovery())).toEqual(review);
});

test('parking flushes the composer and releases the connection and editor lock before resume', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recovery-' + crypto.randomUUID());
  await page.evaluate(() => window.full.fixture());
  const before = await page.evaluate(() => window.full.open());
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.fill('draft before parking 雪');
  await page.evaluate(() =>
    window.dispatchEvent(
      new PageTransitionEvent('pagehide', { persisted: true }),
    ),
  );
  await expect(composer).toHaveCount(0);
  expect(await page.evaluate(() => window.recoveryProbe.isOpen())).toBe(false);
  await page.evaluate(() =>
    window.dispatchEvent(
      new PageTransitionEvent('pageshow', { persisted: true }),
    ),
  );
  await expect(composer).toHaveText('draft before parking 雪');
  expect(await page.evaluate(() => window.full.ready())).toMatchObject({
    epoch: before.epoch,
    sequence: before.sequence,
    revision: before.revision + 1,
  });
});

test('the opening screen exports exact interrupted work and requires confirmation to archive', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recover-ui-' + crypto.randomUUID());
  await page.evaluate(() => window.recoveryProbe.prepare('queue'));
  await expect(page.evaluate(() => window.full.open())).rejects.toThrow(
    /interrupted/i,
  );
  const prepare = page.getByRole('button', { name: 'Prepare recovery file' });
  await prepare.click();
  const download = page.getByRole('link', { name: 'Download recovery file' });
  const checked = page.getByRole('checkbox', { name: /saved and checked/ });
  const archive = page.getByRole('button', { name: 'Archive and open notes' });
  await expect(checked).toBeDisabled();
  await expect(archive).toBeDisabled();
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    download.click(),
  ]);
  expect(file.suggestedFilename()).toBe('scratchtree-interrupted.json');
  const { readFile } = await import('node:fs/promises');
  const actual = JSON.parse(await readFile(await file.path(), 'utf8'));
  const before = await page.evaluate(() => window.full.recovery());
  expect(actual).toEqual(before);
  expect(before.holds).toHaveLength(3);
  await expect(archive).toBeDisabled();
  await checked.check();
  await archive.click();
  await expect(
    page.getByRole('textbox', { name: 'New note Markdown' }),
  ).toBeEditable();
  const stored = await page.evaluate(() => window.full.recovery());
  expect(stored.holds).toHaveLength(0);
  expect(
    stored.recovery
      .map((r) => (r.record.kind === 'source' ? r.record.markdown : ''))
      .sort(),
  ).toEqual(['competing **edit**', 'hold 2 雪\r\n', 'hold 3 雪\r\n']);
  expect(
    await page.evaluate(() =>
      window.full.state().snapshot.items.map(({ markdown }) => markdown),
    ),
  ).toEqual(['peer won']);
});

test('an outdated recovery download cannot authorize archiving a newer hold', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recover-stale-ui-' + crypto.randomUUID());
  await page.evaluate(() => window.recoveryProbe.prepare());
  await expect(page.evaluate(() => window.full.open())).rejects.toThrow(
    /interrupted/i,
  );
  const prepare = page.getByRole('button', { name: 'Prepare recovery file' });
  await prepare.click();
  await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download recovery file' }).click(),
  ]);
  await page.getByRole('checkbox', { name: /saved and checked/ }).check();
  await page.evaluate(() => window.recoveryProbe.reserveAnother());
  await page.getByRole('button', { name: 'Archive and open notes' }).click();
  await expect(page.getByRole('alert')).toContainText('fresh copy');
  await expect(prepare).toBeEnabled();
  const current = await page.evaluate(() => window.full.recovery());
  expect(current.holds).toHaveLength(2);
  expect(current.recovery).toHaveLength(0);
});

test('a full recovery archive keeps the entire interrupted batch separately across restarts and replacement', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recovery-' + crypto.randomUUID());
  await page.evaluate(() => window.recoveryProbe.nearCapacity());
  await expect(page.evaluate(() => window.full.open())).rejects.toThrow(
    /interrupted/i,
  );
  await page.getByRole('button', { name: 'Prepare recovery file' }).click();
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download recovery file' }).click(),
  ]);
  const { readFile } = await import('node:fs/promises');
  const { bound, holds, recovery } = JSON.parse(
    await readFile(await file.path(), 'utf8'),
  );
  expect(recovery).toHaveLength(31);
  expect(holds).toHaveLength(2);
  expect(holds[0].queuedAt).toBeDefined();
  expect(Buffer.byteLength(holds[0].command.change.request.markdown)).toBe(
    1024 * 1024,
  );
  const expected = {
    format: 'scratchtree-interrupted-archive',
    version: 1,
    entries: holds.map((hold: unknown) => ({ bound, hold })),
  };
  await page.getByRole('checkbox', { name: /saved and checked/ }).check();
  await page.getByRole('button', { name: 'Archive and open notes' }).click();
  await expect(
    page.getByRole('textbox', { name: 'New note Markdown' }),
  ).toBeEditable();
  await page.reload();
  expect(await page.evaluate(() => window.full.open())).toMatchObject({
    epoch: bound.epoch,
    revision: bound.revision + 1,
    sequence: bound.sequence,
    recovery: 31,
    pending: 0,
  });
  expect(
    await page.evaluate(() => window.recoveryProbe.afterArchive()),
  ).toMatchObject({
    holds: [],
    count: 31,
    preserved: true,
    available: true,
  });
  expect(await page.evaluate(() => window.full.state().snapshot)).toMatchObject(
    {
      items: [{ markdown: 'saved' }],
      drafts: [{ markdown: 'newer draft', revision: 5 }],
    },
  );
  await expect(
    page.evaluate(() => window.recoveryProbe.interruptedFile(true)),
  ).rejects.toThrow(/changed/);
  expect(
    await page.evaluate(() => window.recoveryProbe.interruptedFile()),
  ).toEqual(expected);
  await page.reload();
  expect(await page.evaluate(() => window.recoveryProbe.replace())).toBe(31);
  await page.reload();
  expect(await page.evaluate(() => window.full.open())).toMatchObject({
    recovery: 0,
    items: 0,
  });
  expect(
    await page.evaluate(() => window.recoveryProbe.afterArchive()),
  ).toMatchObject({ available: true });
  expect(
    await page.evaluate(() => window.recoveryProbe.interruptedFile()),
  ).toEqual(expected);
});

for (const [fault, error] of [
  ['duplicate', /duplicate/i],
  ['receipt', /inconsistent/i],
  ['malformed', /inconsistent/i],
  ['invalid archive', /invalid/i],
  ['stale', /changed/i],
  ['quota', /quota/i],
] as const) {
  test(`a near-capacity archive preserves all interrupted work on ${fault} failure`, async ({
    page,
  }) => {
    await visit(page, '/workspace.html?recovery-' + crypto.randomUUID());
    const result = await page.evaluate(async (fault) => {
      const probe = window.recoveryProbe;
      if (fault === 'quota' || fault === 'stale') {
        await probe.nearCapacity();
        return probe.rejectedBatch(fault);
      }
      await probe.nearCapacity(fault);
      return probe.rejectedBatch();
    }, fault);
    expect(result).toEqual({
      error: expect.stringMatching(error),
      writes: fault === 'quota' ? 2 : 0,
      available: false,
      preserved: true,
    });
  });
}

test('an append during a separate recovery export rejects the partial result', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recovery-' + crypto.randomUUID());
  await page.evaluate(async () => {
    await window.recoveryProbe.nearCapacity();
    await window.full.archiveInterrupted(await window.full.recovery());
  });
  await expect(
    page.evaluate(() => window.recoveryProbe.appendDuringExport()),
  ).rejects.toThrow(/interrupted work changed/i);
  expect(
    await page.evaluate(
      async () => (await window.recoveryProbe.interruptedFile()).entries.length,
    ),
  ).toBe(3);
});
test('archiving a later small hold rejects a separately archived identity', async ({
  page,
}) => {
  await visit(page, '/workspace.html?recovery-' + crypto.randomUUID());
  const before = await page.evaluate(async () => {
    await window.recoveryProbe.nearCapacity();
    await window.full.archiveInterrupted(await window.full.recovery());
    return window.recoveryProbe.interruptedFile();
  });
  await page.evaluate(() => window.recoveryProbe.reserveReusedId());
  expect(
    await page.evaluate(() => window.recoveryProbe.rejectedBatch()),
  ).toEqual({
    error: expect.stringMatching(/duplicate/i),
    writes: 0,
    available: true,
    preserved: true,
  });
  expect(
    await page.evaluate(() => window.recoveryProbe.interruptedFile()),
  ).toEqual(before);
});
