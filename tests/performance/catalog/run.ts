import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { webkit, chromium } from '@playwright/test';
import { resolve, extname } from 'node:path';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
type Action = 'tree' | 'save' | 'move' | 'search' | 'edit' | 'trash';
declare global {
  interface Window {
    pilot: typeof import('./main').pilot;
    t0: number;
    watch: (test: () => unknown) => Promise<number | null>;
    measured: Promise<[number | null, number | null]>;
  }
}
const [
  label,
  engine = 'webkit',
  size = '100',
  runs = '3',
  launches = '2',
  mode = 'actions',
] = process.argv.slice(2);
if (
  !/^[a-z0-9-]+$/.test(label) ||
  !['webkit', 'chromium'].includes(engine) ||
  !['100', '1024'].includes(size) ||
  ![
    'actions',
    'active',
    'transfer',
    'reconnect',
    'drafts',
    'structure',
  ].includes(mode) ||
  !Number.isInteger(+runs) ||
  +runs < 0 ||
  +runs > 50 ||
  !Number.isInteger(+launches) ||
  +launches < 0 ||
  (process.argv[8] === 'disk' && engine !== 'chromium')
)
  throw Error(
    'Expected lowercase run name, engine, size, repetitions, launches, mode, and optional Chromium disk profile.',
  );
const scale = +size,
  reps = +runs,
  root = resolve('tests/performance/catalog'),
  outDir = resolve('.projects/catalog-measurements', label + '-dist');
await build({
  configFile: false,
  root,
  plugins: [svelte({ configFile: false })],
  logLevel: 'error',
  worker: { format: 'es' },
  build: { outDir, target: 'es2022' },
});
const server = createServer((req, res) => {
  const path = req.url!.split('?')[0];
  try {
    if (!/^\/(assets\/[\w.-]+)?$/.test(path)) throw Error();
    const body = readFileSync(outDir + (path === '/' ? '/index.html' : path));
    res.writeHead(200, {
      'Content-Type':
        { '.js': 'application/javascript', '.css': 'text/css' }[
          extname(path)
        ] ?? 'text/html',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const url =
  'http://127.0.0.1:' +
  (server.address() as import('node:net').AddressInfo).port +
  '/?' +
  label;
const persistent = process.argv[8] === 'disk';
const browser = persistent
  ? await chromium.launchPersistentContext('', { serviceWorkers: 'block' })
  : await (engine === 'webkit' ? webkit : chromium).launch();
const page = await browser.newPage({
  serviceWorkers: 'block',
  viewport: { width: 1320, height: 860 },
});
await page
  .context()
  .route('**/*', (r) =>
    r.request().url().startsWith(url.split('?')[0]) ? r.continue() : r.abort(),
  );
page.on('pageerror', (e) =>
  console.log('ERROR', String(e), e.stack?.slice(0, 380)),
);
page.on('console', (m) => {
  if (m.type() === 'error') console.log(m.text().slice(0, 280));
});
page.setDefaultTimeout(6000);
const log = (data: unknown) => console.log(JSON.stringify(data));
async function load() {
  await page.goto(url);
  await page.waitForFunction(() => window.pilot);
}
const tree = (i: number) => page.locator('.tree-link').nth(i + 1);
const stream = page.locator('[aria-label="Note stream"]');
const input = page.locator('.composer .cm-content');
const search = page.locator('#catalog-search');
const ids: string[] = [];
type Hits = { total: number; matches: { id: string; lineIndex: number }[] };
const observed = new Map<string, Hits>();
const engineErrors: string[] = [];
page.on('pageerror', (error) => engineErrors.push(error.message));

async function start(kind = 'keydown') {
  await page.evaluate((kind) => {
    window.t0 = 0;
    document.addEventListener(kind, () => (window.t0 = performance.now()), {
      capture: true,
      once: true,
    });
    window.watch = (test) =>
      new Promise<number | null>((resolve) => {
        const check = () => {
          const el = test();
          if (el) {
            obs.disconnect();
            clearTimeout(t);
            requestAnimationFrame(() =>
              requestAnimationFrame(() =>
                resolve(performance.now() - window.t0),
              ),
            );
          }
        };
        const obs = new MutationObserver(check);
        const t = setTimeout(() => {
          obs.disconnect();
          resolve(null);
        }, 5000);
        obs.observe(document.body, {
          childList: true,
          attributes: true,
          subtree: true,
          characterData: true,
        });
        check();
      });
  }, kind);
}
async function watch(
  action: Action,
  kind = 'keydown',
  arg: string | number | null = null,
) {
  await start(kind);
  await page.evaluate(
    ({ action, arg }) => {
      const w = window.watch,
        $ = (s: string) => document.querySelector<HTMLElement>(s),
        ws = () => $('.workspace')!.dataset,
        m = window.pilot.model;
      const visible = (el: HTMLElement | null) => {
        if (!el) return false;
        const b = el.getBoundingClientRect(),
          s = $('[aria-label="Note stream"]')!.getBoundingClientRect();
        return b.height && b.bottom > s.top && b.top < s.bottom;
      };
      const checks = {
        tree: () =>
          ws().catalogLocation === arg &&
          visible($('[data-entry-id]')) &&
          document.activeElement === $('[aria-label="Note stream"]'),
        edit: () =>
          document.activeElement?.matches('[data-entry-id] .cm-content') &&
          document.activeElement
            .closest('[data-entry-id]')
            ?.getAttribute('data-entry-id') === ws().catalogSelected,
        move: () =>
          $('[role=dialog],dialog[open]') &&
          document.activeElement?.matches('input'),
        trash: () =>
          !$('[data-entry-id="' + arg + '"]') &&
          !m.state.page.order.includes(String(arg)) &&
          !m.busy,
        search: () =>
          (m.state.results &&
            (!m.state.results.total || visible($('[data-entry-id]'))) &&
            Number(ws().catalogSearchRendered) ===
              Math.min(m.state.results.total, 8)) ||
          (m.state.results &&
            visible($('[data-entry-id]')) &&
            Number(ws().catalogSearchRendered) >= 8),
        save: () =>
          visible($('[data-pending-capture]')) ||
          (Number(ws().catalogTotal) === arg &&
            visible($('[data-entry-id]:last-of-type'))),
      };
      const first = w(checks[action]);
      const last =
        action === 'save'
          ? w(
              () =>
                Number(ws().catalogTotal) === arg &&
                !m.state.pending &&
                visible(
                  $('[data-entry-id="' + m.state.page.order.at(-1) + '"]'),
                ),
            )
          : action === 'search'
            ? w(
                () =>
                  m.state.results &&
                  Number(ws().catalogSearchRendered) ===
                    m.state.results.matches.length,
              )
            : null;
      window.measured = Promise.all([first, last]);
    },
    { action, arg },
  );
}
async function end(action: Action, extra = {}) {
  const result = await page.evaluate(async (action) => {
    const [ms, complete] = await window.measured,
      m = window.pilot.model,
      s = m.state,
      t = m.timings,
      delta = (k: keyof typeof t) => t[k] - window.t0;
    return {
      action,
      ms,
      ...(complete !== null ? { complete } : {}),
      ...(action === 'save'
        ? {
            reserved: delta('reserved'),
            committed: delta('committed'),
            ready: delta('ready'),
          }
        : {}),
      ...(action === 'search'
        ? {
            hits: s.results?.total,
            query: delta('query'),
            hydrated: delta('hydrated'),
          }
        : {}),
      error:
        document.querySelector('[role=alert]')?.textContent ||
        s.error ||
        undefined,
    };
  }, action);
  log({ ...result, ...extra });
  if (
    !result.ms ||
    result.ms < 0 ||
    result.error ||
    (['save', 'search'].includes(action) && !result.complete)
  )
    throw Error('Incomplete ' + action);
}
try {
  await load();
  log({
    persistent,
    engine,
    version: page.context().browser()?.version(),
    quota: await page.evaluate(async () => await navigator.storage?.estimate()),
  });
  if (mode !== 'transfer' && mode !== 'drafts')
    log({
      label,
      engine,
      scale,
      time: new Date(),
      ...(await page.evaluate(async (n) => {
        try {
          return await window.pilot.seed(n);
        } catch (e) {
          throw Error(String(e) + (e instanceof Error ? e.stack : ''));
        }
      }, scale)),
    });
  if (mode === 'structure') {
    log({
      label,
      engine,
      scale,
      mode,
      results: await page.evaluate((n) => window.pilot.structure(n), scale),
    });
  } else if (mode === 'drafts') {
    const { checkDrafts } = await import('./draft-check.ts');
    await page.evaluate(() => window.pilot.tiny());
    log(await checkDrafts(page));
  } else if (mode === 'transfer' || mode === 'reconnect') {
    log({
      label,
      engine,
      scale,
      mode,
      results: await page.evaluate(
        async ({ n, mode }) => {
          try {
            return await window.pilot[
              mode === 'transfer' ? 'roundtrip' : 'reconnect'
            ](n);
          } catch (e) {
            throw Error(String(e) + (e instanceof Error ? e.stack : ''));
          }
        },
        { n: scale, mode },
      ),
    });
  } else {
    for (let i = 0; i < +launches; i++) {
      await load();
      const launch = await page.evaluate(async () => {
        const info = await window.pilot.open();
        const e = document.querySelector<HTMLElement>('.composer .cm-content')!;
        e.focus();
        await new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        );
        if (
          document.activeElement !== e ||
          !e.isContentEditable ||
          !document.querySelector('[data-entry-id]')
        )
          throw Error('Not ready');
        return {
          action: 'launch',
          ms: performance.now(),
          pending: info.pending,
        };
      });
      log(launch);
    }
    const concurrent = mode === 'active';
    const indexing = page.evaluate(async () => {
      const t = performance.now();
      try {
        await window.pilot.model.build();
      } catch (e) {
        return { error: String(e) + (e instanceof Error ? e.stack : '') };
      }
      return performance.now() - t;
    });
    if (!concurrent) {
      const index = await indexing;
      if (typeof index !== 'number') throw Error(index.error);
      log({ index });
    } else await page.waitForTimeout(400);

    const width = scale === 1024 ? 25000 : 10000;
    for (let i = 0; i < reps; i++) {
      for (const n of [1, 0]) {
        await watch(
          'tree',
          'pointerdown',
          'abcdef10-1000-4000-a000-00000000000' + n,
        );
        await tree(n).click();
        await end('tree', { n });
      }
      const next = i % 12;
      for (let j = 0; j < next; j++) await page.keyboard.press('ArrowDown');
      await watch('edit');
      await page.keyboard.press('e');
      await end('edit');
      await page.keyboard.press('Escape');
      await page.waitForFunction(
        () =>
          document.activeElement?.getAttribute('aria-label') === 'Note stream',
      );
      if (!concurrent) {
        await watch('move');
        await page.keyboard.press('m');
        await end('move');
        await page.keyboard.press('Escape');
        await page.waitForFunction(
          () => !window.pilot.model.state.destinations,
        );
      }
      await input.focus();
      await page.keyboard.insertText('Scale check ' + i + ' 雪');
      await watch('save', 'keydown', width + 1);
      await page.keyboard.press('Enter');
      await end('save');
      const id = await page.evaluate(() =>
        window.pilot.model.state.page.order.at(-1),
      );
      if (!id) throw Error('Missing capture');
      ids.push(id);
      await stream.focus();
      await watch('trash', 'keydown', id);
      await page.keyboard.press('Meta+Backspace');
      await end('trash');
      if (concurrent) {
        log({
          duringIndex: await page.evaluate(
            () => !window.pilot.model.state.indexed,
          ),
        });
        continue;
      }
      const text = [
        'expedition',
        'review',
        'harvest volcano',
        'cedar',
        'Juniper',
        'expedition volcano',
        'notebook',
        'verify',
        'draft',
        'walnut',
      ][i % 10];
      await watch('search', 'input');
      await search.fill(text);
      await end('search', { text });
      const sample = await page.evaluate(() => {
        const result = window.pilot.model.state.results!;
        const ids = Array.from(
          document.querySelectorAll('[data-entry-id]'),
          (el) => el.getAttribute('data-entry-id'),
        );
        if (
          ids.length !== result.matches.length ||
          result.matches.some(({ item }, i) => item.id !== ids[i])
        )
          throw Error('Rendered result IDs changed');
        return {
          total: result.total,
          matches: result.matches.map(({ item, lineIndex }) => ({
            id: item.id,
            lineIndex,
          })),
        };
      });
      if (
        observed.has(text) &&
        JSON.stringify(observed.get(text)) !== JSON.stringify(sample)
      )
        throw Error('Inconsistent results');
      observed.set(text, sample);

      await search.fill('');
    }
    if (concurrent) {
      const index = await indexing;
      if (typeof index !== 'number') throw Error(index.error);
      log({ index });
      await watch('search', 'input');
      await search.fill('Scale check');
      await end('search');
      const actual = await page.evaluate(
        () => window.pilot.model.state.results!.total,
      );
      if (actual !== 0) throw Error('Trashed captures in live search');
      await search.fill('');
      await page.getByRole('button', { name: 'Trash', exact: true }).click();
      await page.waitForFunction(
        () => window.pilot.model.state.page.location.scope === 'trash',
      );
      await watch('search', 'input');
      await search.fill('Scale check');
      await end('search');
      const saved = await page.evaluate(() =>
        window.pilot.model.state.results!.matches.map((m) => m.item.id),
      );
      if (saved.length !== ids.length || ids.some((id) => !saved.includes(id)))
        throw Error('Index missed saves');
    }
    if (!concurrent && reps) {
      // Measure typed destination lookup independently from showing the
      // dialog. Check the full order, including matches beyond the sidebar cap.
      const ranked = await page.evaluate(async (n) => {
        const m = window.pilot.model;
        const source = m.state.page.items[0].id;
        await m.openMove(source);
        const abort = new AbortController();
        const obsolete = m.moveQuery('ver', abort.signal);
        abort.abort();
        if ((await obsolete) !== null) throw Error('Stale destination query');
        const start = performance.now();
        const ids = await m.moveQuery(
          'expedition volcano',
          new AbortController().signal,
        );
        const elapsed = performance.now() - start;
        const expected = [];
        const count = n === 1024 ? 250000 : 100000;
        for (let i = 127 * 73; i < count - 30; i += 127 * 73) {
          const id = 'abcdef10-1000-4000-a000-' + String(i).padStart(12, '0');
          if (id !== source) expected.push(id);
        }
        if (!ids || JSON.stringify(ids) !== JSON.stringify(expected))
          throw Error('Incorrect typed Move result');
        const t = performance.now();
        const common = await m.moveQuery(
          'expedition',
          new AbortController().signal,
        );
        const commonMs = performance.now() - t;
        const all = [];
        for (let i = 127; i < count - 30; i += 127) {
          const id = 'abcdef10-1000-4000-a000-' + String(i).padStart(12, '0');
          if (id !== source) all.push(id);
        }
        if (!common || JSON.stringify(common) !== JSON.stringify(all))
          throw Error('Move query lost eligible results');
        m.closeMove();
        return {
          elapsed,
          matches: ids.length,
          commonMs,
          commonMatches: common.length,
        };
      }, scale);
      log({ typedMove: ranked });
    }
    await load();
    log({
      verification: await page.evaluate(
        ({ s, ids }) => window.pilot.verify(s, ids),
        { s: scale, ids },
      ),
    });
  }
  if (observed.size) {
    const oracle = await page.evaluate((n) => window.pilot.reference(n), scale);
    for (const [query, sample] of observed) {
      if (
        !sample.total ||
        JSON.stringify(sample) !== JSON.stringify(oracle[query])
      )
        throw Error(
          'Result mismatch for ' +
            query +
            ' observed ' +
            sample.total +
            ' vs expected ' +
            oracle[query].total,
        );
    }
    log({ verifiedQueries: observed.size });
  }
  if (engineErrors.length) throw Error(engineErrors.join(' '));
} catch (e) {
  console.log(
    await page
      .evaluate(() => ({
        text: document.body.innerText.slice(-380),
        active: document.activeElement?.outerHTML.slice(0, 210),
        state: document.querySelector<HTMLElement>('.workspace')?.dataset,
      }))
      .catch(() => null),
  );
  throw e;
} finally {
  await browser.close();
  server.close();
}
