import { verifyBurst } from './workspace-burst.ts';
import { deepStrictEqual } from 'node:assert';
import type { Page } from '@playwright/test';
import { arm, installClock, searchSample } from './workspace-checks.ts';

export async function measureWorkspace(
  page: Page,
  scale: number,
  repetitions: number,
  openings: number,
  active: boolean,
  log: (row: object) => void,
) {
  const reload = async () => {
    await page.reload();
    await page.waitForFunction(() => !!window.full);
  };
  const seed = await page.evaluate((n) => window.full.seed(n), scale);
  log(seed);
  await page.addInitScript(installClock);
  for (let i = 0; i < openings; i++) {
    await reload();
    const launch = await page.evaluate(async () => {
      const { pending } = await window.full.open();
      const editor = document.querySelector<HTMLElement>(
        '.composer .cm-content',
      );
      editor?.focus();
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
      if (
        !editor?.isContentEditable ||
        document.activeElement !== editor ||
        !window.full.state().loaded ||
        !document.querySelector('.note-stream [data-entry-id]')
      )
        throw Error('Workspace is not editable.');
      return { action: 'launch', ms: performance.now(), pending };
    });
    log(launch);
    if (launch.pending !== seed.pending)
      throw Error('Offline queue changed at launch.');
  }

  const stream = page.locator('.note-stream');
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  const search = page.locator('#search');
  const ids: string[] = [];
  const samples = new Map<string, ReturnType<typeof searchSample>>();
  const queries = active
    ? []
    : await page.evaluate(() => window.full.queries());
  const index = page
    .evaluate(async () => {
      const start = performance.now();
      window.buildingIndex = true;
      try {
        await window.full.build();
        return performance.now() - start;
      } finally {
        window.buildingIndex = false;
      }
    })
    .catch((e: unknown) => String(e));
  async function indexed() {
    const elapsed = await index;
    if (typeof elapsed !== 'number') throw Error(elapsed);
    log({ index: elapsed });
  }
  if (!active) await indexed();
  else await page.waitForTimeout(400);

  async function measure(
    request: Parameters<typeof arm>[0],
    act: () => Promise<void>,
  ) {
    await page.evaluate(arm, request);
    await act();
    const result = await page.evaluate(() => window.workspaceMeasurement);
    log({ ...request, ...result });
    if ('error' in result) throw Error(result.error);
    return result;
  }
  const waitForStream = () =>
    page.waitForFunction(
      () =>
        document.activeElement?.matches('.note-stream') &&
        !document.querySelector('dialog[open]'),
    );
  for (let i = 0; i < repetitions; i++) {
    for (const n of [1, 0]) {
      const id = 'abcdef10-1000-4000-a000-00000000000' + n;
      // Synthetic tree titles continue with fixture prose on the same line.
      const tree = page.getByRole('button', {
        name: new RegExp('^Open tree Notebook 0' + n),
      });
      const visit = await measure({ action: 'tree', id }, () => tree.click());
      if (n === 0 && visit.siblings !== seed.width)
        throw Error('Unexpected sibling order length in Notebook 00.');
    }
    // Trash selects the last surviving sibling, so vary the next edit from that end.
    for (let j = 0; j < i % 12; j++) await page.keyboard.press('ArrowUp');
    const id = await stream
      .locator('article.primary')
      .getAttribute('data-entry-id');
    if (!id) throw Error('No selected note to edit.');
    await measure({ action: 'edit', id }, () => page.keyboard.press('e'));
    if (active) {
      const prior = await page.evaluate(() => window.full.state().source);
      const probe = 'typing 雪';
      await page.keyboard.insertText(probe);
      const changed = await page.evaluate(() => window.full.state().source);
      if (changed !== prior + probe)
        throw Error('Inline typing changed or lost the source.');
      await page.keyboard.press('Meta+z');
      if ((await page.evaluate(() => window.full.state().source)) !== prior)
        throw Error('Inline Undo did not restore the exact source.');
      log({
        typing: true,
        duringIndex: await page.evaluate(() => window.buildingIndex),
      });
    }
    await page.keyboard.press('Escape');
    await waitForStream();
    if (!active) {
      await measure({ action: 'move' }, () => page.keyboard.press('m'));
      await page.keyboard.press('Escape');
      await waitForStream();
    }
    await composer.focus();
    const text = 'Scale check ' + i + ' 雪';
    await page.keyboard.insertText(text);
    const {
      id: capture,
      reserved = -1,
      committed = -1,
      acknowledged = -1,
      complete = -1,
    } = await measure({ action: 'save', text }, () =>
      page.keyboard.press('Enter'),
    );
    if (
      !capture ||
      !(
        0 <= reserved &&
        reserved <= committed &&
        committed <= acknowledged &&
        acknowledged <= complete
      )
    )
      throw Error('Missing or stale capture acknowledgment.');
    ids.push(capture);
    await stream.focus();
    await measure({ action: 'trash', id: capture }, () =>
      page.keyboard.press('Meta+Backspace'),
    );
    if (active) continue;
    const query = queries[i % queries.length];
    await measure({ action: 'search', text: query }, () => search.fill(query));
    const sample = await page.evaluate(searchSample);
    if (samples.has(query)) deepStrictEqual(sample, samples.get(query), query);
    samples.set(query, sample);
    await search.fill('');
    await page.waitForFunction(() => {
      const state = window.full.state();
      return !state.query && !state.searchPending && !state.searchResults;
    });
  }
  if (active) await indexed();
  else {
    // A burst after the timed queries must converge on the final input,
    // including when it produces no matches. Keep it outside their sample.
    for (const value of ['review', 'review cedar', 'zqxmissingnotebookphrase'])
      await search.fill(value);
    await page.waitForFunction(() => {
      const state = window.full.state();
      return (
        state.query === 'zqxmissingnotebookphrase' &&
        !state.searchPending &&
        state.searchResults?.total === 0 &&
        !state.searchResults.matches.length &&
        document
          .querySelector('.note-stream .empty-stream')
          ?.textContent?.trim() === 'No saved notes match your search.'
      );
    });
    log({ rapidSearch: 'empty' });
    await search.fill('');
  }
  log({
    indexedChanges: await page.evaluate(
      (ids) => window.full.verifyScopes(ids),
      ids,
    ),
  });
  await reload();
  const verification = await page.evaluate(
    ({ scale, ids }) => window.full.verify(scale, ids),
    { scale, ids },
  );
  log({ verification });
  if (active) log({ pressure: await verifyBurst(page, verification) });
  if (samples.size) {
    const reference = await page.evaluate(
      (n) => window.full.reference(n),
      scale,
    );
    for (const [query, sample] of samples)
      deepStrictEqual(sample, reference[query], query);
    log({ verifiedQueries: samples.size });
  }
}
