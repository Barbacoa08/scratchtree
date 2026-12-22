import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import {
  diagnosticsConfig,
  connectPolicy,
} from '../../scripts/diagnostics.mjs';

test('activation requires two separate public projects and confirmed plan settings', () => {
  const health =
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o0.ingest.us.sentry.io/1';
  const support =
    'https://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@o0.ingest.us.sentry.io/2';
  const settings = {
    SCRATCHTREE_HEALTH_DSN: health,
    SCRATCHTREE_SUPPORT_DSN: support,
  };
  expect(diagnosticsConfig({})).toBeNull();
  expect(() => diagnosticsConfig(settings)).toThrow();
  const confirmed = {
    ...settings,
    SCRATCHTREE_SENTRY_RETENTION: 'developer-30',
  };
  const trial = { ...settings, SCRATCHTREE_SENTRY_RETENTION: 'trial-90' };
  expect(diagnosticsConfig(trial)).toEqual(diagnosticsConfig(confirmed));
  for (const retention of [
    'confirmed',
    'trial-30',
    'trial-90 ',
    'unconfirmed',
  ]) {
    expect(() =>
      diagnosticsConfig({
        ...settings,
        SCRATCHTREE_SENTRY_RETENTION: retention,
      }),
    ).toThrow();
  }
  expect(() =>
    diagnosticsConfig({ ...trial, SCRATCHTREE_SUPPORT_DSN: '' }),
  ).toThrow();

  for (const bad of [
    health,
    support.replace('/2', '/1'),
    support.replace('.io/', '.io.example.com/'),
    support.replace('@', ':secret@'),
    support + '?url=elsewhere',
  ]) {
    expect(() =>
      diagnosticsConfig({ ...confirmed, SCRATCHTREE_SUPPORT_DSN: bad }),
    ).toThrow();
  }
  const csp = connectPolicy(
    "connect-src 'self'; img-src 'self';",
    diagnosticsConfig(confirmed),
  );
  expect(csp).toBe(
    "connect-src 'self' https://o0.ingest.us.sentry.io/api/1/envelope/ https://o0.ingest.us.sentry.io/api/2/envelope/; img-src 'self';",
  );
});
test('initial dashboard omits sparse storage breakdowns and includes denominators and queue time', () => {
  const build = (...args: string[]) =>
    execFileSync(
      process.execPath,
      ['scripts/diagnostics-dashboard.mjs', '123', ...args],
      { encoding: 'utf8' },
    );
  const initial = build();
  expect(JSON.parse(initial).projects).toEqual([123]);
  for (const field of [
    'attempts',
    'failures',
    'queue_0',
    'capture_1',
    'interrupted',
    'syncStarted',
  ])
    expect(initial).toContain('scratchtree.health.' + field);
  expect(initial).not.toContain('notes_grew');
  const location = JSON.parse(initial).widgets.at(-1);
  expect(location).toMatchObject({
    display_type: 'table',
    widget_type: 'spans',
    queries: [
      {
        columns: ['user.geo.country_code', 'user.geo.subdivision'],
        conditions:
          'span.name:scratchtree.location has:user.geo.country_code count():>=10',
      },
    ],
  });
  expect(initial).not.toMatch(/user.geo.city|client.address/);
  const preview = build('--storage-filter-preview');
  expect(preview).toContain('notes_grew');
  expect(preview).toContain(':>=10');
  const breakdowns = JSON.parse(preview).widgets.slice(
    JSON.parse(initial).widgets.length,
  );
  expect(breakdowns).toHaveLength(6);
  for (const widget of breakdowns) {
    expect(widget.display_type).toBe('table');
    expect(widget.queries[0].conditions.match(/:>=10/g)).toHaveLength(
      widget.queries[0].aggregates.length,
    );
  }
});

test('location uses no third endpoint', () => {
  const endpoints = diagnosticsConfig({
    SCRATCHTREE_HEALTH_DSN:
      'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o0.ingest.us.sentry.io/1',
    SCRATCHTREE_SUPPORT_DSN:
      'https://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@o0.ingest.us.sentry.io/2',
    SCRATCHTREE_SENTRY_RETENTION: 'developer-30',
    SCRATCHTREE_SENTRY_LOCATION: 'confirmed',
  });
  expect(Object.keys(endpoints!)).toEqual(['health', 'support']);
});
