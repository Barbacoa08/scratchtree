import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { release, arch } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { webkit } from '@playwright/test';
import { preview } from 'vite';
import type { BuiltTimingReport, TimingSource } from './measure-moves';

type Artifact =
  | { webkit: string; sha256: string }
  | { identifier: string; version: string; signature: string; sha256: string };
type AddReport = (report: BuiltTimingReport, artifact: Artifact) => void;

const budgets = {
  coldOpen: 500,
  warmOpen: 250,
  firstSelective: 450,
  selective: 100,
  broad: 250,
  absent: 100,
  rapidSelective: 200,
  rapidAbsent: 200,
};
const perSession = {
  coldOpen: 1,
  warmOpen: 3,
  firstSelective: 1,
  selective: 3,
  broad: 4,
  absent: 4,
  rapidSelective: 4,
  rapidAbsent: 4,
};
const {
  positionals: [platform],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    app: { type: 'string' },
    output: { type: 'string' },
    sessions: { type: 'string', default: '20' },
  },
});
const count = Number(values.sessions);
if (
  !['webkit', 'mac'].includes(platform) ||
  (platform === 'mac') !== Boolean(values.app) ||
  !values.output ||
  !Number.isInteger(count) ||
  count < 1
) {
  throw new Error(
    'Usage: node tests/performance/move-timing.mts webkit|mac --output PATH [--app PATH for mac] [--sessions N]',
  );
}

function macExecutable(app: string) {
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, { encoding: 'utf8' }).trim();
  const plist = JSON.parse(
    run('/usr/bin/plutil', [
      '-convert',
      'json',
      '-o',
      '-',
      join(app, 'Contents/Info.plist'),
    ]),
  ) as Record<string, string>;
  const id = 'tech.barbajoe.scratchtree.movesearch.timing';
  if (
    plist.CFBundleIdentifier !== id ||
    plist.CFBundleExecutable !== 'scratchtree'
  )
    throw new Error('Expected the separate disposable Move timing bundle.');
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  const display = spawnSync(
    '/usr/bin/codesign',
    ['--display', '--verbose=2', '--requirements', '-', app],
    { encoding: 'utf8' },
  );
  if (display.status !== 0)
    throw new Error(
      display.stderr || 'Could not read the disposable signing identity.',
    );
  const signature = `${display.stderr}${display.stdout}`.trim();
  if (
    !signature.split('\n').includes(`Identifier=${id}`) ||
    !signature.split('\n').includes('Signature=adhoc')
  )
    throw new Error(
      'The code-signing identifier does not match the disposable bundle.',
    );
  const executable = join(app, 'Contents/MacOS/scratchtree');
  const architecture = run('/usr/bin/lipo', ['-archs', executable]);
  if (architecture !== 'arm64')
    throw new Error(`Expected arm64 bundle, got ${architecture}.`);
  return {
    executable,
    build: {
      identifier: id,
      version: plist.CFBundleShortVersionString,
      signature,
      sha256: createHash('sha256')
        .update(readFileSync(executable))
        .digest('hex'),
    },
  };
}

async function runMac(app: string, add: AddReport) {
  const { executable, build } = macExecutable(app);
  let receive: PromiseWithResolvers<BuiltTimingReport> | undefined;
  const server = createServer(async (request, response) => {
    const pending = receive;
    if (request.url !== '/results' || request.method !== 'POST' || !pending) {
      response.writeHead(404).end();
      return;
    }
    try {
      let body = '';
      request.setEncoding('utf8');
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 64_000) throw new Error('Report exceeds 64 KB.');
      }
      const report = JSON.parse(body);
      response.writeHead(204).end();
      pending.resolve(report);
    } catch (error) {
      response.writeHead(400).end();
      pending.reject(error);
    }
  });
  server.listen(4613, '127.0.0.1');
  await once(server, 'listening');
  try {
    for (let session = 0; session < count; session++) {
      const pending = Promise.withResolvers<BuiltTimingReport>();
      receive = pending;
      const child = spawn(executable, {
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      const stopped = once(child, 'exit');
      const exited = stopped.then(([code, signal]) => {
        throw new Error(
          `The timing app exited before reporting (${signal ?? code}).`,
        );
      });
      const timeout = setTimeout(
        () =>
          pending.reject(
            new Error('The timing app did not report within 30 seconds.'),
          ),
        30_000,
      );
      try {
        add(await Promise.race([pending.promise, exited]), build);
      } finally {
        clearTimeout(timeout);
        receive = undefined;
        child.kill('SIGKILL');
        await stopped.catch(() => {});
      }
    }
  } finally {
    server.close();
  }
}

async function runWebKit(add: AddReport) {
  const outDir = '.projects/move-timing-dist';
  const assets = readdirSync(outDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  const hash = createHash('sha256');
  for (const path of assets) {
    hash.update(path).update('\0');
    hash.update(createHash('sha256').update(readFileSync(path)).digest());
  }
  const server = await preview({
    configFile: false,
    build: { outDir },
    preview: { host: '127.0.0.1', port: 4613, strictPort: true },
  });
  try {
    const browser = await webkit.launch();
    try {
      const build = { webkit: browser.version(), sha256: hash.digest('hex') };
      for (let session = 0; session < count; session++) {
        const page = await browser.newPage({
          viewport: { width: 1100, height: 760 },
        });
        try {
          await page.goto('http://127.0.0.1:4613');
          const output = page.locator('[data-move-timing]');
          const json = await output.textContent({ timeout: 30_000 });
          if (!json)
            throw new Error('The browser returned an empty timing report.');
          add(JSON.parse(json) as BuiltTimingReport, build);
        } finally {
          await page.context().close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}

const reports: BuiltTimingReport[] = [];
let build: Artifact | undefined;
let source: TimingSource | undefined;
function add(report: BuiltTimingReport, metadata: Artifact) {
  reports.push(report);
  build = metadata;
  if (
    !/^[0-9a-f]{40}$/.test(report.source?.commit) ||
    !/^[0-9a-f]{64}$/.test(report.source?.sha256)
  )
    throw new Error(
      'The timing artifact did not report its source fingerprint.',
    );
  source ??= report.source;
  if (
    source.commit !== report.source.commit ||
    source.sha256 !== report.source.sha256
  )
    throw new Error('The timing source changed during the run.');
  if ('error' in report) throw new Error(report.error);
  const expectedTotal = Object.values(perSession).reduce(
    (sum, samples) => sum + samples,
    0,
  );
  if (report.items !== 19_500 || report.samples.length !== expectedTotal)
    throw new Error('A timing report did not contain the expected sample set.');
  for (const [phase, expected] of Object.entries(perSession)) {
    const samples = report.samples.filter((sample) => sample.phase === phase);
    if (
      samples.length !== expected ||
      samples.some(({ ms }) => !Number.isFinite(ms) || ms <= 0)
    )
      throw new Error(`Invalid ${phase} timing samples.`);
  }
}

function stats() {
  return Object.entries(budgets).map(([phase, budget]) => {
    const values = reports
      .flatMap((report) => ('samples' in report ? report.samples : []))
      .filter((sample) => sample.phase === phase)
      .map((sample) => sample.ms)
      .sort((a, b) => a - b);
    const rank = (fraction: number) =>
      values.length
        ? values[Math.ceil(values.length * fraction) - 1]
        : undefined;
    const p95 = rank(0.95);
    return {
      phase,
      samples: values.length,
      p50: rank(0.5),
      p95,
      budget,
      pass: p95 !== undefined && p95 <= budget,
    };
  });
}

let failure: unknown;
try {
  if (platform === 'mac' && values.app) await runMac(values.app, add);
  else await runWebKit(add);
} catch (error) {
  failure = error;
}
const summary = stats();
writeFileSync(
  values.output,
  JSON.stringify(
    {
      platform,
      arch: arch(),
      os: release(),
      build,
      source,
      failure: failure === undefined ? undefined : String(failure),
      reports,
      summary,
    },
    null,
    2,
  ) + '\n',
);
console.table(
  summary.map(({ p50, p95, ...row }) => ({
    ...row,
    p50: p50?.toFixed(1),
    p95: p95?.toFixed(1),
  })),
);
if (failure) throw failure;
if (summary.some(({ pass }) => !pass))
  throw new Error('A Move timing p95 exceeded its budget.');
