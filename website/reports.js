// Build Sentry envelopes from fixed fields. Automatic instrumentation can
// include the URL, DOM selectors, exception messages, or unrelated clicks.
import destination from './destination.js';

const id = () => crypto.randomUUID().replaceAll('-', '');
const public_key = new URL(destination).searchParams.get('sentry_key');
const locationKey = 'scratchtree.website.location-attempt';
const month = 30 * 86400000;

function families() {
  const ua = navigator.userAgent;
  return {
    browser: /Edg\//.test(ua)
      ? 'Edge'
      : /Firefox|FxiOS/.test(ua)
        ? 'Firefox'
        : /Chrome|CriOS/.test(ua)
          ? 'Chromium'
          : /Safari/.test(ua)
            ? 'Safari'
            : 'Other',
    os: /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad|iPod/.test(ua)
        ? 'iOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Macintosh/.test(ua)
            ? 'macOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Other',
  };
}

function span(name, fields, duration = 0) {
  const trace_id = id();
  const end_timestamp = Date.now() / 1000;
  const item = {
    name,
    trace_id,
    span_id: id().slice(0, 16),
    status: 'ok',
    start_timestamp: end_timestamp - duration / 1000,
    end_timestamp,
  };
  if (fields)
    item.attributes = Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [
        key,
        { type: 'string', value },
      ]),
    );
  return [
    { trace: { trace_id, public_key } },
    {
      type: 'span',
      item_count: 1,
      content_type: 'application/vnd.sentry.items.span.v2+json',
    },
    {
      version: 2,
      ingest_settings: {
        infer_ip: name === 'landing.location' ? 'auto' : 'never',
        infer_user_agent: 'never',
      },
      items: [item],
    },
  ];
}

function issue() {
  const event_id = id();
  return [
    { event_id },
    { type: 'event' },
    {
      event_id,
      timestamp: Date.now() / 1000,
      platform: 'other',
      level: 'error',
      message: 'Landing page error',
      fingerprint: ['scratchtree', 'landing'],
      tags: { ...families(), category: 'landing' },
    },
  ];
}

const sent = new Set();
export function startReports(category, signal, permitted) {
  function send(build, once) {
    if (
      signal.aborted ||
      !permitted() ||
      !navigator.onLine ||
      (once && sent.has(once))
    )
      return;
    if (once) sent.add(once);
    const body = build()
      .map((line) => JSON.stringify(line))
      .join('\n');
    fetch(destination, {
      method: 'POST',
      body,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error',
      keepalive: true,
      signal,
    }).catch(() => {}); // No persistent queue or retries.
  }

  if (category === 'location') {
    // Reserve the attempt before sending, including across concurrent tabs.
    navigator.locks
      ?.request(locationKey, () => {
        if (signal.aborted || !permitted() || !navigator.onLine) return;
        const last = localStorage.getItem(locationKey);
        const now = Date.now();
        if (
          last !== null &&
          (!/^\d+$/.test(last) || now - Number(last) < month)
        )
          return;
        localStorage.setItem(locationKey, String(now));
        send(() => span('landing.location'));
      })
      .catch(() => {});
    return;
  }

  if (category === 'usage') {
    send(() => span('landing.view', { 'sentry.op': 'navigation' }), 'view');
    for (const link of ['web', 'mac', 'arch']) {
      const target = document.getElementById('open-' + link);
      function activate() {
        send(() =>
          span('landing.' + link, { 'sentry.op': 'ui.interaction.click' }),
        );
      }
      target.addEventListener('click', activate, { signal });
      target.addEventListener(
        'auxclick',
        (event) => {
          if (event.button === 1) activate();
        },
        { signal },
      );
    }
    return;
  }

  if (category !== 'performance') return;
  const reportError = () => send(issue, 'error');
  window.addEventListener('error', reportError, { signal });
  window.addEventListener('unhandledrejection', reportError, { signal });
  function timing(name, operation, duration) {
    if (duration > 0 && duration <= 120000) {
      send(
        () =>
          span(
            name,
            { 'sentry.op': operation, ...families() },
            Math.round(duration),
          ),
        name,
      );
    }
  }
  function recordLoad() {
    // Navigation timing is complete after the load event has returned.
    setTimeout(() => {
      if (!signal.aborted && permitted())
        timing(
          'landing.load',
          'pageload',
          performance.getEntriesByType('navigation')[0]?.duration,
        );
    }, 0);
  }
  if (document.readyState === 'complete') recordLoad();
  else window.addEventListener('load', recordLoad, { once: true, signal });
  if (
    !window.PerformanceObserver?.supportedEntryTypes?.includes('event') ||
    sent.has('landing.response')
  )
    return;
  const since = performance.now();
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (
        entry.startTime >= since &&
        entry.name === 'click' &&
        entry.duration >= 104
      ) {
        timing('landing.response', 'ui.interaction.click', entry.duration);
        observer.disconnect();
        break;
      }
    }
  });
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  observer.observe({ type: 'event', durationThreshold: 104 });
}
