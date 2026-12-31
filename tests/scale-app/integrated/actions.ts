import { deepStrictEqual } from 'node:assert/strict';
import type { Page } from '@playwright/test';
import {
  arm,
  searchSample,
} from '../../performance/catalog/workspace-checks.ts';

export type Log = (row: object) => void;
type Timing = Exclude<
  Awaited<Window['workspaceMeasurement']>,
  { error: string }
>;

export const composer = (p: Page) =>
  p.getByRole('textbox', { name: 'New note Markdown' });

const goals = {
  'Reload to editable composer': { ms: 3000 },
  'Open focused inline editor': { ms: 100 },
  'Visible capture feedback': { ms: 100, strict: true },
  'Capture reservation resolved': { ms: null },
  'Capture transaction resolved': { ms: 500, strict: true },
  'Controller acknowledged capture': { ms: 500, strict: true },
  'Saved capture card visible': { ms: 500, strict: true },
  'Tree stream focused (reference)': { ms: 150 },
  'Tree stream focused (widest)': { ms: 150 },
  'Settled Search first cards': { ms: 100 },
  'Settled Search all cards': { ms: 100 },
  'Leaf gone and stream focused': { ms: 500 },
  'Move dialog ready': { ms: 500 },
} satisfies Record<string, { ms: number | null; strict?: boolean }>;

type ActionName = keyof typeof goals;
type Clock = 'dispatch' | 'input-event' | 'navigation';

export function actionTable(log: Log) {
  const samples = new Map<string, number[]>();
  function add(action: ActionName, phase: string, clock: Clock, ms: number) {
    const key = JSON.stringify([action, phase, clock]);
    const group = samples.get(key) ?? [];
    group.push(ms);
    samples.set(key, group);
  }
  return {
    add(
      action: ActionName,
      phase: string,
      ms: number | undefined,
      dispatchDelay: number | null = null,
    ) {
      if (ms === undefined || !Number.isFinite(ms))
        throw Error('Missing timing for ' + action);
      add(action, phase, phase === 'reload' ? 'navigation' : 'dispatch', ms);
      if (dispatchDelay !== null)
        add(action, phase, 'input-event', ms + dispatchDelay);
    },
    report() {
      const phases = [
        'reload',
        'ready',
        'indexing',
        'index-transition',
        'index-finished',
      ];
      for (const action of Object.keys(goals) as ActionName[]) {
        for (const phase of phases) {
          const reload = action === 'Reload to editable composer';
          const clocks: Clock[] = reload
            ? ['navigation']
            : ['dispatch', 'input-event'];
          for (const clock of clocks) {
            const ordered = samples
              .get(JSON.stringify([action, phase, clock]))
              ?.sort((a, b) => a - b);
            const applicable = reload
              ? phase === 'reload'
              : phase === 'ready' ||
                (phase === 'indexing' &&
                  !action.startsWith('Settled Search') &&
                  action !== 'Move dialog ready');
            if (!ordered && !applicable) continue;
            const goal = goals[action];
            const n = ordered?.length ?? 0;
            const p95 = ordered?.[Math.ceil(n * 0.95) - 1] ?? null;
            const pass =
              p95 === null || goal.ms === null
                ? null
                : 'strict' in goal && goal.strict
                  ? p95 < goal.ms
                  : p95 <= goal.ms;
            log({
              table: 'p95',
              action,
              phase,
              clock,
              n,
              p95,
              max: ordered?.at(-1) ?? null,
              goal,
              pass,
            });
          }
        }
      }
    },
  };
}

export async function editableReload(page: Page) {
  await page.reload();
  await composer(page).waitFor();
  return page.evaluate(async () => {
    const editor = document.querySelector<HTMLElement>('.composer .cm-content');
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
    return { ms: performance.now(), startedDuringIndex: window.buildingIndex };
  });
}

export async function indexReady(page: Page) {
  await page.waitForFunction(() => !!window.startupIndex);
  const result = await page.evaluate(() => window.startupIndex);
  if (!result || 'error' in result)
    throw Error(result?.error || 'Missing startup index.');
  return result.ms;
}

export async function exercise(
  page: Page,
  rounds: number,
  active: boolean,
  width: number,
  ids: string[],
  fixture: { trees: string[]; queries: string[] },
  results: ReturnType<typeof actionTable>,
  log: Log,
) {
  const stream = page.locator('.note-stream');
  const search = page.locator('#search');
  const searches = new Map<string, ReturnType<typeof searchSample>>();
  async function time(
    request: Parameters<typeof arm>[0],
    act: () => Promise<void>,
  ) {
    await page.evaluate((action) => {
      window.scaleAction = action;
      delete window.scaleInput;
    }, request.action);
    await page.evaluate(arm, request);
    await act();
    const { timing, input } = await page.evaluate(async () => ({
      timing: await window.workspaceMeasurement,
      input: window.scaleInput,
    }));
    if ('error' in timing) throw Error(timing.error);
    const phase = !active
      ? 'ready'
      : timing.duringIndex
        ? 'indexing'
        : timing.startedDuringIndex
          ? 'index-transition'
          : 'index-finished';
    log({ ...request, phase, ...timing, input });
    return {
      timing,
      add: (name: ActionName, ms: number | undefined) =>
        results.add(name, phase, ms, input?.dispatchDelay ?? null),
    };
  }
  const focusedStream = () =>
    page.waitForFunction(
      () =>
        document.activeElement?.matches('.note-stream') &&
        !document.querySelector('dialog[open]'),
    );
  for (let i = 0; i < rounds; i++) {
    for (const n of [1, 0]) {
      const visit = await time({ action: 'tree', id: fixture.trees[n] }, () =>
        page
          .getByRole('button', {
            name: new RegExp('^Open tree Notebook 0' + n),
          })
          .click(),
      );
      visit.add(
        n === 0
          ? 'Tree stream focused (widest)'
          : 'Tree stream focused (reference)',
        visit.timing.ms,
      );
      if (n === 0 && visit.timing.siblings !== width)
        throw Error('Scale fixture width changed.');
    }
    for (let n = 0; n < i % 12; n++) await page.keyboard.press('ArrowUp');
    const id = await stream
      .locator('article.primary')
      .getAttribute('data-entry-id');
    if (!id) throw Error('No selected note to edit.');
    const edit = await time({ action: 'edit', id }, () =>
      page.keyboard.press('e'),
    );
    edit.add('Open focused inline editor', edit.timing.ms);
    if (active) {
      const before = await page.evaluate(() => window.full.state().source);
      await page.keyboard.insertText('typing 雪');
      if (
        (await page.evaluate(() => window.full.state().source)) !==
        before + 'typing 雪'
      )
        throw Error('Inline typing changed the saved Markdown.');
      await page.keyboard.press('ControlOrMeta+z');
      if ((await page.evaluate(() => window.full.state().source)) !== before)
        throw Error('Inline Undo did not restore the exact source.');
    }
    await page.keyboard.press('Escape');
    await focusedStream();
    if (!active) {
      const move = await time({ action: 'move' }, () =>
        page.keyboard.press('m'),
      );
      move.add('Move dialog ready', move.timing.ms);
      await page.keyboard.press('Escape');
      await focusedStream();
    }
    await composer(page).focus();
    const text = 'Scale check ' + ids.length + ' 雪';
    await page.keyboard.insertText(text);
    const save = await time({ action: 'save', text }, () =>
      page.keyboard.press('Enter'),
    );
    const {
      id: captured,
      reserved = -1,
      committed = -1,
      acknowledged = -1,
      complete = -1,
      ms,
    }: Timing = save.timing;
    if (
      !captured ||
      !(
        0 <= reserved &&
        reserved <= committed &&
        committed <= acknowledged &&
        acknowledged <= complete
      )
    )
      throw Error('Missing or stale capture acknowledgment.');
    ids.push(captured);
    save.add('Visible capture feedback', ms);
    save.add('Capture reservation resolved', reserved);
    save.add('Capture transaction resolved', committed);
    save.add('Controller acknowledged capture', acknowledged);
    save.add('Saved capture card visible', complete);
    await stream.focus();
    const trash = await time({ action: 'trash', id: captured }, () =>
      page.keyboard.press('ControlOrMeta+Backspace'),
    );
    trash.add('Leaf gone and stream focused', trash.timing.ms);
    if (active) continue;
    const query = fixture.queries[i % fixture.queries.length];
    const result = await time({ action: 'search', text: query }, () =>
      search.fill(query),
    );
    result.add('Settled Search first cards', result.timing.ms);
    result.add('Settled Search all cards', result.timing.complete);
    const sample = await page.evaluate(searchSample);
    if (searches.has(query))
      deepStrictEqual(sample, searches.get(query), query);
    searches.set(query, sample);
    await search.fill('');
    await page.waitForFunction(() => {
      const state = window.full.state();
      return !state.query && !state.searchPending && !state.searchResults;
    });
  }
  return searches;
}
