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

test('only the two reviewed stations can activate the seed and a terminal withdrawal wins lost replies', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const f = await probe.prepare();
    const a = f.left,
      b = f.right;
    const fails = async (
      p: Promise<unknown>,
      label: string,
      expected?: string,
    ) => {
      try {
        await p;
      } catch (e) {
        if (!expected || String(e).includes(expected)) return;
        throw e;
      }
      throw Error('Expected refusal: ' + label);
    };
    const x = await a.review(),
      y = await b.review();
    await a.stage(x, y.shared);
    await b.stage(y, x.shared);
    await fails(f.upgrade(a, x, 'another-account'), 'unrelated grant');
    await fails(f.admit(a), 'staged profile');
    let lead = await f.upgrade(a, x);
    const peer = await f.upgrade(b, y);
    await fails(lead.seed(), 'absent preparation');
    await fails(peer.begin(x.shared), 'peer preparation');
    f.loseReply('b1');
    await fails(lead.begin(y.shared), 'prepare', 'Lost reply');
    await lead.begin(y.shared);
    await fails(peer.seed(), 'peer publishing');
    f.loseReply('s1');
    await fails(lead.seed(), 'seed', 'Lost reply');
    a.db.close();
    await a.db.open();
    lead = await f.upgrade(a, x);
    const seed = await lead.seed();
    if (seed.status !== 'confirmed' || !seed.head) throw Error('Missing seed');
    const join = await peer.seed(seed.head);
    if (join.status !== 'merge') throw Error('Peer must consent');
    await peer.seed(seed.head, join.review);
    await peer.seed(seed.head);
    const local = await lead.ready();
    await fails(f.admit(a), 'pin without approval');
    await fails(lead.activate(lead.confirm), 'same station');
    await fails(
      lead.activate(async (phase, challenge) => ({
        phase,
        challenge,
        station: local.peer,
        receipt: local,
      })),
      'relabeled lead',
    );
    f.loseReply('c1');
    await fails(peer.ready(), 'peer readiness', 'Lost reply');
    await peer.ready();
    const stale = await peer.confirm(
      'activate',
      crypto.randomUUID(),
      b.options.signal,
    );
    await fails(
      lead.activate(async () => stale),
      'old challenge',
    );
    await fails(
      lead.activate(async (phase, nonce, signal) => ({
        ...(await peer.confirm(phase, nonce, signal)),
        receipt: { ...local, epoch: crypto.randomUUID() },
      })),
      'wrong transfer',
    );
    const draft = (await b.db.drafts
      .where('epoch')
      .equals((await b.db.manifest.get('active'))!.epoch)
      .first())!;
    await b.db.drafts.put({ ...draft, markdown: 'New private draft' });
    await fails(lead.activate(peer.confirm), 'peer changed before activation');
    await b.db.drafts.put(draft);
    await fails(lead.withdraw(peer.confirm), 'missing activation');
    await fails(f.ordinary(a).head(), 'not active');
    await fails(f.ordinary(b).head(), 'not active');
    f.interruptRelay();
    let calls = 0;
    await fails(
      lead.activate((...args) =>
        ++calls === 1 ? peer.confirm(...args) : new Promise(() => {}),
      ),
      'missing peer on insert',
      'Peer unavailable',
    );
    if (calls !== 2) throw Error('Missing peer guard');
    f.abortDuringGuard('a1');
    await fails(
      lead.activate(peer.confirm),
      'aborted guard',
      'Guard cancelled',
    );
    if (f.cancelledReads() !== 0)
      throw Error('Continued reading after cancellation');
    f.delay('a1');
    await fails(
      lead.activate(peer.confirm),
      'delayed activation',
      'Pending delivery',
    );
    await fails(lead.withdraw(peer.confirm), 'unsettled activation');
    f.loseReply('a1');
    await fails(lead.activate(peer.confirm), 'activation', 'Lost reply');
    lead = await f.upgrade(a, x);
    const active = await lead.activate(peer.confirm);
    await fails(f.admit(a), 'activation before the decision');
    await fails(f.admit(b), 'peer before the decision');
    await fails(f.ordinary(a).head(), 'no shared decision');
    await fails(f.ordinary(b).head(), 'no shared decision');
    await b.db.drafts.put({ ...draft, markdown: 'Catalog-only peer work' });
    await fails(lead.withdraw(peer.confirm), 'new private draft');
    await b.db.drafts.put(draft);
    const table = b.db.table('manifest');
    const ledger = await table.get('catalog-account-v1');
    await table.put({ ...ledger, replacing: true });
    await fails(lead.withdraw(peer.confirm), 'pending peer work');
    await table.put(ledger);
    // Losing the baseline after the first proof but before the final
    // insertion check must leave a reversible transfer reversible.
    let confirmations = 0;
    await fails(
      lead.openEditors(async (...args) => {
        if (++confirmations === 2)
          await table.delete('catalog-account-v1:' + active.id + ':0');
        return peer.confirm(...args);
      }),
      'peer baseline changed before insertion',
      'Incomplete catalog journal.',
    );
    if (confirmations !== 2 || f.keys().includes('r1'))
      throw Error('Expected an interrupted final check without a decision.');
    await fails(
      lead.openEditors(peer.confirm),
      'missing peer baseline',
      'Incomplete catalog journal.',
    );
    await fails(f.admit(a), 'lead after final check failure');
    await fails(f.admit(b), 'peer after final check failure');
    f.loseReply('r1');
    await fails(lead.withdraw(peer.confirm), 'withdrawal', 'Lost reply');
    await lead.withdraw(peer.confirm);
    f.deliver();
    await fails(f.admit(a), 'withdrawn lead');
    await fails(f.admit(b), 'withdrawn peer');
    await fails(f.ordinary(a).head(), 'withdrawn');
    await fails(f.ordinary(b).head(), 'withdrawn');
    await fails(lead.activate(peer.confirm), 'retired transfer');
    return {
      active,
      keys: f.keys(),
      before: [a.original, b.original],
      after: [await a.read(), await b.read()],
    };
  });
  expect(result.after).toEqual(result.before);
  expect(result.active.revision).toBe(1);

  expect(result.keys).toEqual(['a1', 'b1', 'c1', 'r1', 's1']);
});
for (const phase of ['s1', 'a1']) {
  test(
    'a late same-epoch V8 change stops the operator before ' + phase,
    async ({ page }) => {
      const result = await page.evaluate(async (phase) => {
        const f = await probe.prepare();
        const a = f.left,
          b = f.right;
        const x = await a.review(),
          y = await b.review();
        await a.stage(x, y.shared);
        await b.stage(y, x.shared);
        const lead = await f.upgrade(a, x);
        await lead.begin(y.shared);
        f.driftBefore(phase);
        const attempt = async () => {
          const seed = await lead.seed();
          if (seed.status !== 'confirmed' || !seed.head)
            throw Error('Missing seed');
          const peer = await f.upgrade(b, y);
          const join = await peer.seed(seed.head);
          if (join.status !== 'merge') throw Error('Peer must consent');
          await peer.seed(seed.head, join.review);
          await peer.seed(seed.head);
          await lead.ready();
          await peer.ready();
          await lead.activate(peer.confirm);
        };
        const failure = await attempt().then(
          () => '',
          (e) => String(e),
        );
        return { failure, keys: f.keys() };
      }, phase);
      expect(result.failure).toContain('differ from the V8 cloud copy');
      expect(result.keys).toEqual(phase === 's1' ? ['b1'] : ['b1', 'c1', 's1']);
    },
  );
}

test('restarted editors confirm an edit after the original transfer blocks retire', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const {
      f,
      leadReview: x,
      lead: a,
      peer: b,
      head: first,
    } = await probe.seedPair('normal');
    const { left, right } = f;
    const blockKey = 'catalog-account-v1:' + first.id + ':0';
    async function withDamagedSeed(
      station: typeof left,
      damage: 'missing' | 'changed',
      attempt: () => Promise<unknown>,
    ) {
      const blocks = station.db.table<
        { key: string; bytes: Uint8Array },
        string
      >('manifest');
      const saved = await blocks.get(blockKey);
      if (!saved?.bytes.length) throw Error('Missing fixture block');
      if (damage === 'missing') await blocks.delete(blockKey);
      else {
        const changed = structuredClone(saved);
        changed.bytes[0] ^= 1;
        await blocks.put(changed);
      }
      const before = f.keys().join();
      const failure = await attempt().then(
        () => '',
        (error) => String(error),
      );
      const expected =
        damage === 'missing'
          ? 'Incomplete catalog journal.'
          : 'Invalid catalog block.';
      if (!failure.includes(expected))
        throw Error('Expected local seed refusal, got ' + failure);
      if (before !== f.keys().join())
        throw Error('Unexpected publication during refusal');
      await f.admit(station).then(
        () => {
          throw Error('Editor opened with damaged baseline');
        },
        () => {},
      );
      // Only the synthetic test restores the exact pre-fault block.
      await blocks.put(saved);
    }
    await withDamagedSeed(left, 'missing', () => a.ready());
    await a.ready();
    await b.ready();
    await withDamagedSeed(right, 'changed', () => a.activate(b.confirm));
    const active = await a.activate(b.confirm);
    await withDamagedSeed(right, 'missing', () => a.openEditors(b.confirm));
    await withDamagedSeed(left, 'changed', () => a.openEditors(b.confirm));
    f.delay('r1');
    const late = await a.openEditors(b.confirm).then(
      () => '',
      (e) => String(e),
    );
    if (!late.includes('Pending delivery'))
      throw Error('Missing delayed decision');
    left.db.close();
    await left.db.open();
    const pending = await f.upgrade(left, x);
    const attempts = await Promise.allSettled([
      pending.withdraw(b.confirm),
      f.admit(left),
      f.admit(right),
      f.ordinary(left).head(),
      f.ordinary(right).head(),
    ]);
    if (attempts.some((result) => result.status !== 'rejected'))
      throw Error('Pending decision admitted');
    f.loseReply('r1');
    const lost = await pending.openEditors(b.confirm).then(
      () => '',
      (e) => String(e),
    );
    if (!lost.includes('Lost reply')) throw Error('Missing lost handoff');
    await f.admit(left).then(
      () => {
        throw Error('Opened too soon');
      },
      () => {},
    );
    f.deliver();
    await b.admitEditor();
    await f.admit(right);
    await a.withdraw(b.confirm).then(
      () => {
        throw Error('Reversed after approval');
      },
      () => {},
    );
    // The peer may already publish while the lead is still restarting.
    // Exercise a real successor and retire the initial content blocks.
    const head = await probe.exercise(f, active, async () => {
      left.db.close();
      await left.db.open();
      const resumed = await f.upgrade(left, x);
      await withDamagedSeed(left, 'changed', () => resumed.admitEditor());
      await resumed.admitEditor();
      await f.admit(left);
    });
    const refused = await a.withdraw(b.confirm).then(
      () => false,
      () => true,
    );
    return {
      revision: head.revision,
      refused,
      keys: f.keys(),
      before: [left.original, right.original],
      after: [await left.read(), await right.read()],
    };
  });
  expect(result.revision).toBe(2);
  expect(result.refused).toBe(true);
  expect(result.keys).toEqual(['a1', 'b1', 'c1', 'r1', 's1', 's1']);
  expect(result.before).toEqual(result.after);
});

test('a new transfer cannot take over a catalog that already has local data', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const f = await probe.prepare();
    const table = f.left.db.table('manifest');
    await table.put({ key: 'existing', retained: true });
    const rejected = await f.claim(f.left).then(
      () => false,
      () => true,
    );
    await f.admit(f.left);
    return { rejected, rows: await table.toArray() };
  });
  expect(result).toEqual({
    rejected: true,
    rows: [{ key: 'existing', retained: true }],
  });
});

test('near-capacity V8 copies survive activation, an edit, and reverse transfer', async ({
  page,
}) => {
  test.skip(
    process.env.SCRATCHTREE_SCALE_UPGRADE !== '1',
    'Opt-in Scale rehearsal',
  );
  test.setTimeout(600_000);
  const result = await page.evaluate(async () => {
    const { f, lead, peer, head } = await probe.seedPair('near-capacity');
    const { left, right } = f;
    await lead.ready();
    await peer.ready();
    const active = await lead.activate(peer.confirm);
    await lead.openEditors(peer.confirm);
    await peer.admitEditor();
    await f.admit(right);
    const next = await probe.exercise(f, active, async () => {
      await f.admit(left);
    });
    for (const station of [left, right]) {
      if (
        JSON.stringify(station.original) !==
        JSON.stringify(await station.read())
      )
        throw Error('The original V8 profile changed.');
    }
    return {
      items: left.original.library.items.length,
      parts: head.chunks.length,
      revision: next.revision,
      keys: f.keys(),
    };
  });
  expect(result.items).toBe(20_000);
  expect(result.parts).toBeGreaterThan(1);
  expect(result.revision).toBe(2);
  expect(result.keys).toEqual(['a1', 'b1', 'c1', 'r1', 's1', 's1']);
});
