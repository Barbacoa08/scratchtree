import type { Page } from '@playwright/test';

export async function checkDrafts(page: Page) {
  const open = async () => {
    await page.evaluate(() => window.pilot.open());
    await page.locator('.composer .cm-content').waitFor();
  };
  await open();
  const input = page.locator('.composer .cm-content');
  const exact = async (text: string) => {
    if ((await input.textContent()) !== text)
      throw Error('Expected exact composer ' + text);
  };
  const location = async (index: number) => {
    await page.waitForFunction(
      (n) =>
        window.pilot.model.state.page.location.itemId ===
        (n === 0 ? null : window.pilot.model.state.roots[n - 1].id),
      index,
    );
  };
  const click = async (index: number) => {
    await page.locator('.tree-link').nth(index).click();
    await location(index);
  };
  const rootText = 'Synthetic draft 🌲';
  await input.fill(rootText);
  await click(1);
  const childText = 'Tree draft 雪';
  await input.fill(childText);
  await click(0);
  await exact(rootText);
  await page.reload();
  await open();
  await exact(rootText);
  await click(1);
  await exact(childText);
  // Delay a navigation read. The later text must still belong to this tree.
  await page.evaluate(() => {
    const session = window.pilot.model.session;
    const read = session.read.bind(session);
    session.read = async (...args) => {
      session.read = read;
      const result = await read(...args);
      await new Promise<void>((resolve) =>
        Object.assign(window, { resumeRead: resolve }),
      );
      return result;
    };
  });
  await page.locator('.tree-link').nth(2).click();
  await page.waitForFunction(() => 'resumeRead' in window);
  await input.fill('late input');
  await page.evaluate(() =>
    (window as unknown as { resumeRead: () => void }).resumeRead(),
  );
  await page.waitForFunction(async () => {
    const s = window.pilot.model.session;
    return (
      (
        await s.db.drafts.get([
          s.info.epoch,
          'compose:' + window.pilot.model.state.roots[0].id,
        ])
      )?.markdown === 'late input'
    );
  });
  await location(1);
  await exact('late input');
  await input.press('Enter');
  await page.waitForFunction(() =>
    window.pilot.model.state.page.items.some(
      (i) => i.markdown === 'late input',
    ),
  );
  await page.reload();
  await open();
  await click(1);
  await exact('');
  if ((await page.locator('[data-entry-id]').count()) !== 1)
    throw Error('Duplicated draft.');
  // Hold the first autosave. Reverting to the original text while that
  // command is in flight must save the reversion, including after restart.
  await page.evaluate(() => {
    const session = window.pilot.model.session;
    const commit = session.commit.bind(session);
    session.commit = async (...args) => {
      session.commit = commit;
      await new Promise<void>((resolve) =>
        Object.assign(window, { resumeCommit: resolve }),
      );
      return commit(...args);
    };
  });
  await page.locator('[data-entry-id] .note-body').dblclick();
  const inline = page.locator('[data-entry-id] .cm-content');
  await inline.fill('first autosave');
  await page.waitForFunction(() => 'resumeCommit' in window);
  await inline.fill('late input');
  await page.evaluate(() =>
    (window as unknown as { resumeCommit: () => void }).resumeCommit(),
  );
  await page.waitForFunction(
    () =>
      window.pilot.model.session.info.pending === 3 && !window.pilot.model.busy,
  );
  if ((await inline.textContent()) !== 'late input')
    throw Error('Lost late edit');
  await inline.press('Escape');
  await page.reload();
  await open();
  await click(1);
  if (
    (await page.evaluate(
      () => window.pilot.model.state.page.items[0].markdown,
    )) !== 'late input'
  )
    throw Error('Reverted edit was lost after reload');
  await click(0);
  await exact(rootText);
  // Failure must keep the current composer visible and refuse departure.
  await page.evaluate(() => {
    const session = window.pilot.model.session;
    const checkpoint = session.checkpoint.bind(session);
    session.checkpoint = async () => {
      session.checkpoint = checkpoint;
      throw new DOMException('Synthetic quota', 'QuotaExceededError');
    };
  });
  await input.fill('unsaved alternative');
  await page.locator('.tree-link').nth(2).click();
  await page.getByRole('alert').waitFor();
  await location(0);
  await exact('unsaved alternative');
  await click(2);
  await click(0);
  await exact('unsaved alternative');
  // A blocked departure must not cancel the next composer's checkpoint.
  await page.evaluate(() => {
    const session = window.pilot.model.session;
    const commit = session.commit.bind(session);
    session.commit = async (...args) => {
      session.commit = commit;
      await new Promise<void>((resolve) =>
        Object.assign(window, { releaseCapture: resolve }),
      );
      return commit(...args);
    };
  });
  await input.press('Enter');
  await page.waitForFunction(() => 'releaseCapture' in window);
  await input.fill('while saving');
  await page.locator('.tree-link').nth(1).click();
  await page.evaluate(() =>
    (window as unknown as { releaseCapture: () => void }).releaseCapture(),
  );
  await page.waitForFunction(
    () =>
      !window.pilot.model.busy &&
      window.pilot.model.state.page.drafts.some(
        (d) => d.key === 'compose' && d.markdown === 'while saving',
      ),
  );
  const saved = await page.evaluate(async () => {
    const s = window.pilot.model.session;
    return (await s.db.drafts.get([s.info.epoch, 'compose']))?.markdown;
  });
  if (saved !== 'while saving') throw Error('Lost the next composer');
  await page.reload();
  await open();
  await exact('while saving');
  await page.evaluate(async () => {
    const m = window.pilot.model;
    await m.build();
    const lookup = m.session.lookup.bind(m.session);
    let ready!: () => void, release!: () => void;
    const entered = new Promise<void>((r) => (ready = r));
    const gate = new Promise<void>((r) => (release = r));
    m.session.lookup = (...args) =>
      lookup(...args).then(async (result) => {
        ready();
        await gate;
        return result;
      });
    const request = m.search('Notebook');
    await Promise.race([
      entered,
      request.then(() => {
        throw Error('Missed search hydration');
      }),
    ]);
    try {
      await m.checkpointComposer('compose', 'newer draft');
    } finally {
      release();
    }
    await request;
    if (m.state.results?.total !== 2)
      throw Error('A draft invalidated the saved-source search');
  });
  return {
    searchDuringCheckpoint: true,
    busyCheckpoint: true,
    independentComposers: true,
    lateInput: true,
    acknowledgedOnce: true,
    retry: true,
    lateAutosave: true,
  };
}
