import { version } from '../../../package.json';
import { labels, type Report, type Sink } from './model';
import { isTauri } from '@tauri-apps/api/core';
import { isLinuxDesktop } from '../platform/desktop-platform';
declare const SCRATCHTREE_REPORTING: {
  health: string;
  support: string;
} | null;
declare const SCRATCHTREE_BROWSER_EDITOR: boolean;
const config =
  typeof SCRATCHTREE_REPORTING === 'undefined' ? null : SCRATCHTREE_REPORTING;
export const configured = !!config;
declare const SCRATCHTREE_LOCATION_ENABLED: boolean;
export const locationConfigured =
  configured &&
  typeof SCRATCHTREE_LOCATION_ENABLED !== 'undefined' &&
  SCRATCHTREE_LOCATION_ENABLED;
export function platform() {
  return (typeof SCRATCHTREE_BROWSER_EDITOR !== 'undefined' &&
    SCRATCHTREE_BROWSER_EDITOR) ||
    !isTauri()
    ? 'web'
    : isLinuxDesktop()
      ? 'arch'
      : 'mac';
}
const id = () => crypto.randomUUID().replaceAll('-', '');
const attribute = (value: string) => ({ type: 'string', value });
// Minimal Sentry envelopes. Never install ambient SDK integrations or user context.
// Each message has a fresh event ID. No links between support and health projects.
export function envelope(
  report: Report,
  target: ReturnType<typeof platform>,
  healthUrl = config?.health,
) {
  const timestamp = Date.now() / 1000;
  const json = (value: unknown) => JSON.stringify(value);
  if (report.kind === 'health' || report.kind === 'storage') {
    const items = Object.entries(report.counts).map(([name, value]) => ({
      timestamp,
      trace_id: id(),
      name: 'scratchtree.' + report.kind + '.' + name,
      type: 'counter',
      value,
      attributes: {
        'sentry.release': attribute(version),
        platform: attribute(target),
      },
    }));
    return [
      '{}',
      json({
        type: 'trace_metric',
        item_count: items.length,
        content_type: 'application/vnd.sentry.items.trace-metric+json',
      }),
      json({
        version: 2,
        ingest_settings: { infer_ip: 'never', infer_user_agent: 'never' },
        items,
      }),
    ].join('\n');
  }
  if (report.kind === 'location') {
    // Use a fresh, unrelated trace for each sample. No parent, app metadata, or activity.
    const trace_id = id();
    const public_key =
      healthUrl && new URL(healthUrl).searchParams.get('sentry_key');
    if (!public_key) throw Error('Missing public Sentry key');
    return [
      json({ trace: { trace_id, public_key } }),
      json({
        type: 'span',
        item_count: 1,
        content_type: 'application/vnd.sentry.items.span.v2+json',
      }),
      json({
        version: 2,
        ingest_settings: { infer_ip: 'auto', infer_user_agent: 'never' },
        items: [
          {
            trace_id,
            span_id: id().slice(0, 16),
            start_timestamp: timestamp,
            end_timestamp: timestamp,
            status: 'ok',
            name: 'scratchtree.location',
          },
        ],
      }),
    ].join('\n');
  }
  const event_id = id();
  const parts = [json({ event_id })];
  if (report.kind === 'urgent') {
    parts.push(
      json({ type: 'event' }),
      json({
        event_id,
        timestamp,
        platform: 'other',
        release: version,
        level: 'error',
        message: labels[report.code],
        fingerprint: ['scratchtree', report.code],
        tags: { platform: target, category: report.code },
      }),
    );
  } else {
    parts.push(
      json({ type: 'feedback' }),
      json({
        event_id,
        timestamp,
        type: 'feedback',
        level: 'info',
        contexts: {
          feedback: {
            message: report.message,
            ...(report.email ? { contact_email: report.email } : {}),
          },
        },
      }),
    );
    for (const a of report.attachments)
      parts.push(
        json({
          type: 'attachment',
          filename: a.filename,
          content_type: 'application/json',
          length: new TextEncoder().encode(a.text).length,
        }),
        a.text,
      );
  }
  return parts.join('\n');
}
export const send: Sink = async (report, signal) => {
  return postEnvelope(report.kind, envelope(report, platform()), signal);
};
export async function postEnvelope(
  kind: Report['kind'],
  body: string,
  signal: AbortSignal,
) {
  if (!config || signal.aborted || navigator.onLine === false) return false;
  if (kind === 'location' && !locationConfigured) return false;
  const url = kind === 'support' ? config.support : config.health;
  try {
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      body,
    });
    return response.ok;
  } catch {
    return false;
  }
}
