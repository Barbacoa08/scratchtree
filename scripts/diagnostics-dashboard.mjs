// Generate the Sentry dashboard definition locally. No credentials or network.
const id = Number(process.argv[2]);
if (!Number.isSafeInteger(id) || id <= 0)
  throw Error('Supply the numeric Sentry health project ID.');
const widgets = [];
/** @param {string} channel @param {string} name */
function counter(channel, name) {
  return 'sum(value, scratchtree.' + channel + '.' + name + ', counter, none)';
}
/** @param {string} title @param {string[]} metrics @param {'health'|'storage'} [channel] */
function trend(title, metrics, channel = 'health') {
  const aggregates = metrics.map((name) =>
    name.startsWith('equation|') ? name : counter(channel, name),
  );
  const index = widgets.length;
  widgets.push({
    title,
    widget_type: 'tracemetrics',
    display_type: 'line',
    interval: '1d',
    description:
      channel === 'storage'
        ? 'Participating summaries only. Small samples cannot establish individual behavior.'
        : 'Daily counts from opted-in installations. Missing data may indicate offline clients or exhausted quota.',
    queries: [
      {
        fields: aggregates,
        aggregates,
        columns: [],
        conditions: '',
        orderby: '',
        name: '',
        field_aliases: metrics.map((name) =>
          name.startsWith('equation|') ? title : name,
        ),
      },
    ],
    layout: { x: (index % 2) * 3, y: Math.floor(index / 2) * 3, w: 3, h: 3 },
  });
}
trend('Failed writes · percent of attempts', [
  'equation|100 * ' +
    counter('health', 'failures') +
    ' / ' +
    counter('health', 'attempts'),
]);
trend('Local writes and outcomes', [
  'failures',
  'attempts',
  'capture',
  'edit',
  'draft',
]);
trend('Repeated or nonurgent failures', [
  'saveFailed',
  'draftFailed',
  'full',
  'syncFailed',
  'backup',
]);
trend('Submit to local save · duration ranges', [
  'total_0',
  'total_1',
  'total_2',
  'total_3',
  'total_4',
]);
trend('Online sync batches and outcomes', [
  'syncStarted',
  'confirmed',
  'interrupted',
  'syncFailed',
]);
for (const [key, title] of [
  ['queue', 'Queue before capture'],
  ['capture', 'Write a captured note'],
  ['edit', 'Write an edit'],
  ['draft', 'Checkpoint a draft'],
]) {
  trend(
    title + ' · duration ranges',
    Array.from({ length: 5 }, (_, i) => key + '_' + i),
  );
}
trend('Local commit to sync confirmation · duration ranges', [
  'confirmed_0',
  'confirmed_1',
  'confirmed_2',
  'confirmed_3',
  'confirmed_4',
]);
// Totals show sample coverage without exposing any one size or change category.
trend(
  'Storage · reporting sample',
  [
    'equation|' +
      Array.from({ length: 7 }, (_, i) =>
        counter('storage', 'notes_band_' + i),
      ).join(' + '),
  ],
  'storage',
);
const issueIndex = widgets.length;
const issueY = Math.ceil(issueIndex / 2) * 3;
widgets.push({
  title: 'Serious issues · first occurrence and regressions trigger alerts',
  widget_type: 'error-events',
  display_type: 'table',
  interval: '1d',
  layout: { x: 0, y: issueY, w: 6, h: 3 },
  queries: [
    {
      fields: ['issue', 'count()'],
      columns: ['issue'],
      aggregates: ['count()'],
      conditions: 'level:error',
      orderby: '-count()',
      name: '',
    },
  ],
});
widgets.push({
  title: 'Approximate location · groups with 10 or more samples',
  widget_type: 'spans',
  display_type: 'table',
  limit: 5,
  interval: '5m',
  layout: { x: 0, y: issueY + 3, w: 6, h: 3 },
  queries: [
    {
      name: '',
      fields: ['user.geo.country_code', 'user.geo.subdivision', 'count()'],
      columns: ['user.geo.country_code', 'user.geo.subdivision'],
      aggregates: ['count()'],
      conditions:
        'span.name:scratchtree.location has:user.geo.country_code count():>=10',
      orderby: '-count()',
    },
  ],
});
const storageStart = widgets.length;
// Sentry can return sparse buckets on time-series queries even when an
// aggregate filter is present. Only use a table for the whole selected period.
if (process.argv.includes('--storage-filter-preview'))
  for (const name of ['notes', 'characters', 'bytes']) {
    trend(
      name + ' · 30-day change',
      ['grew', 'steady', 'shrank'].map((change) => name + '_' + change),
      'storage',
    );
    trend(
      name + ' · size ranges',
      Array.from(
        { length: name === 'notes' ? 7 : 6 },
        (_, n) => name + '_band_' + n,
      ),
      'storage',
    );
  }
for (let i = storageStart; i < widgets.length; i++) {
  const offset = i - storageStart;
  const query = widgets[i].queries[0];
  widgets[i].display_type = 'table';
  widgets[i].description =
    'Selected period only. A missing row means fewer than ten reports in one or more categories, or no observations.';
  // Hide the breakdown if any category in it has insufficient evidence.
  query.conditions = query.aggregates.map((field) => field + ':>=10').join(' ');
  widgets[i].layout = {
    x: (offset % 2) * 3,
    y: issueY + 6 + Math.floor(offset / 2) * 3,
    w: 3,
    h: 3,
  };
}
console.log(
  JSON.stringify(
    {
      title: 'Scratchtree health',
      period: '30d',
      projects: [id],
      utc: true,
      widgets,
    },
    null,
    2,
  ),
);
