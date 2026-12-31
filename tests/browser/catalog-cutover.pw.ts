import { test, expect } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
declare const probe: typeof import('../fixtures/catalog-cutover');
test.beforeEach(async ({ page }) =>
  installCatalogProbe(page, './catalog-cutover.ts'),
);

test('two signed-out V8 profiles match their frozen cloud rows, preserve private data, and roll back after a lost receipt', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const f = await probe.prepare();
    const { left: a, right: b } = f;
    const x = await a.review(),
      y = await b.review();
    await a.stage(x, y.shared);
    await b.stage(y, x.shared);
    f.lose();
    const first = await a.pass().then(
      () => '',
      (e) => String(e),
    );
    a.db.close();
    await a.db.open();
    await a.pass();
    const join = await b.pass();
    if (join.status !== 'merge') throw Error('Expected review');
    await b.pass(join.review);
    await b.pass();
    const one = await a.verify(x),
      two = await b.verify(y);
    const firstBackup = await a.rollback(),
      secondBackup = await b.rollback();
    f.corrupt();
    const refused = await a.verify(x).then(
      () => false,
      () => true,
    );
    return {
      first,
      distinct: x.source !== y.source,
      one,
      two,
      slots: f.count(),
      refused,
      restored: [firstBackup, secondBackup],
      original: [a.original, b.original],
      untouched: [await a.read(), await b.read()],
    };
  });
  expect(result.untouched).toEqual(result.original);
  for (const [index, { library, device, purges }] of result.original.entries())
    expect(result.restored[index]).toEqual({ library, device, purges });
  expect(result.first).toContain('Lost initial receipt');
  expect(result.one).toEqual(result.two);
  expect(result).toMatchObject({
    distinct: true,
    slots: 1,
    refused: true,
  });
});

test('a newer local draft or a changed V8 deletion date stops staging with neither target activated', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const f = await probe.prepare();
    const { left: a, right: b } = f;
    const x = await a.review(),
      y = await b.review();
    const [draft] = await a.old.drafts.toArray();
    await a.old.drafts.put({
      ...draft,
      markdown: 'New private draft',
      revision: 2,
    });
    const changed = await a.stage(x, y.shared).then(
      () => '',
      (e) => String(e),
    );
    f.purges[0].purgedAt++;
    const drift = await b.stage(y, x.shared).then(
      () => '',
      (e) => String(e),
    );
    return {
      changed,
      drift,
      active: [
        !!(await a.db.manifest.get('active')),
        !!(await b.db.manifest.get('active')),
      ],
      slots: f.count(),
    };
  });
  expect(result.changed).toContain('Review this V8 transfer again');
  expect(result.drift).toContain('differ from the V8 cloud copy');
  expect(result.active).toEqual([false, false]);
  expect(result.slots).toBe(0);
});

test('mismatched peer and changing remote rows leave both copies inactive', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const f = await probe.prepare();
    const review = await f.left.review();
    const error = (attempt: Promise<unknown>) =>
      attempt.then(
        () => '',
        (e) => String(e),
      );
    const mismatch = await error(f.left.stage(review, 'a different library'));
    f.driftNextPair();
    const drift = await error(f.right.review());
    return {
      mismatch,
      drift,
      slots: f.count(),
      active: await Promise.all(
        [f.left, f.right].map(
          async (device) => !!(await device.db.manifest.get('active')),
        ),
      ),
    };
  });
  expect(result.mismatch).toContain('different V8 libraries');
  expect(result.drift).toContain('changed during review');
  expect(result.active).toEqual([false, false]);
  expect(result.slots).toBe(0);
});

test('a station pins the reviewed profile and scoped read through staging', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { left, right } = await probe.prepare();
    const x = await left.review(),
      y = await right.review();
    const stage = left.stage(x, y.shared);
    left.options.sourceName = right.options.sourceName;
    left.options.remote.fetch = async () => {
      throw Error('changed fetch');
    };
    await stage;
    return (await left.db.drafts.toArray()).map((draft) => draft.markdown);
  });
  expect(result).toEqual(['Draft left']);
});

test('a retained V8 archive or lost transfer record blocks a coordinated receipt', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { left, right } = await probe.prepare();
    const x = await left.review(),
      y = await right.review();
    await left.stage(x, y.shared);
    await left.pass();
    await right.archive();
    const archive = await right.review().then(
      () => '',
      (e) => String(e),
    );
    await left.db.manifest.delete('profile-transfer-v8-v1');
    const origin = await left.verify(x).then(
      () => '',
      (e) => String(e),
    );
    return { archive, origin };
  });
  expect(result.archive).toContain('recovery archive');
  expect(result.origin).toContain('Transfer records disagree');
});

test('an unpublished local replacement cannot confirm even with the same saved notes', async ({
  page,
}) => {
  const error = await page.evaluate(async () => {
    const { left, right } = await probe.prepare();
    const x = await left.review(),
      y = await right.review();
    await left.stage(x, y.shared);
    await left.pass();
    await left.replace();
    return left.verify(x).then(
      () => '',
      (e) => String(e),
    );
  });
  expect(error).toContain('Wait for catalog confirmation');
});

test('an explicit empty Favorites row and an absent row must agree before staging', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const f = await probe.prepare('mixed');
    const x = await f.left.review();
    const y = await f.right.review();
    const error = await f.left.stage(x, y.shared).then(
      () => '',
      (e) => String(e),
    );
    return { reviewed: !!x.source, error, slots: f.count() };
  });
  expect(result.reviewed).toBe(true);
  expect(result.error).toContain('different V8 libraries');
  expect(result.slots).toBe(0);
});

test('an empty remote Favorites row can match two detached copies that omit it', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { left, right } = await probe.prepare('empty');
    const x = await left.review(),
      y = await right.review();
    await left.stage(x, y.shared);
    await left.pass();
    return (await left.verify(x)).head.revision;
  });
  expect(result).toBe(1);
});
