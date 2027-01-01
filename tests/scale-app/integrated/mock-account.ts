import { snapshotReply } from '../../fixtures/catalog-snapshot.ts';
import type { Page, Route } from '@playwright/test';
import type { Slot } from '../../../src/lib/catalog/cloud-dexie';
import { accountOrigin, issuer } from './build.ts';

const user = 'fixture-user';
const email = 'fixture@example.test';
const token = 'fixture-bearer';

export function mockAccount(
  origin: string,
  enabled: boolean,
  now = Date.now,
  records = false,
) {
  const rows = new Map<string, Record<string, unknown>>();
  const slots = new Map<string, Slot>();
  const blocked: string[] = [];
  const counts = { otp: 0, grants: 0, sync: 0, partWrites: 0, slotWrites: 0 };
  const headers = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'authorization,content-type',
    'Access-Control-Allow-Methods': 'GET,POST,HEAD,DELETE,OPTIONS',
  };
  async function route(r: Pick<Route, 'request' | 'continue' | 'fulfill'>) {
    const req = r.request();
    const url = new URL(req.url());
    const method = req.method();
    if (url.origin === origin) return r.continue();
    if (!enabled || ![issuer, accountOrigin].includes(url.origin)) {
      blocked.push(url.origin);
      throw Error('An unexpected origin reached the mock router.');
    }
    if (method === 'OPTIONS') return r.fulfill({ status: 204, headers });
    const authorized = req.headers().authorization === 'Bearer ' + token;
    const reply = (json: unknown, status = 200) =>
      r.fulfill({ headers, json, status });
    if (
      url.href === accountOrigin + '/api/account/status' &&
      method === 'POST' &&
      authorized
    ) {
      counts.grants++;
      if (records && req.postDataJSON()?.syncFormat !== 'catalog-v2')
        return reply({}, 409);
      return reply({
        ...(records && { syncFormat: 'catalog-v2' }),
        subject: user,
        email,
        state: 'lifetime',
        canSync: true,
        accessUntil: null,
        retainUntil: null,
        automaticUpdates: true,
        version: 1,
        serverTime: new Date(now()).toISOString(),
      });
    }
    if (url.origin === issuer) {
      const [, scope, table, key] = url.pathname.split('/');
      if (
        authorized &&
        scope === 'my' &&
        table === 'libraries' &&
        method === 'GET' &&
        /^[a-f0-9]{64}$/.test(key)
      )
        return reply({}, 404);
      if (
        scope === 'my' &&
        authorized &&
        ['catalogParts', 'catalogSlots'].includes(table)
      ) {
        if (table === 'catalogParts' && method === 'POST') {
          const [part] = req.postDataJSON();
          rows.set(part.id, { ...part, realmId: user });
          counts.partWrites++;
          return reply({ ok: true });
        }
        if (table === 'catalogParts' && method === 'DELETE') {
          rows.delete(key);
          return reply({ ok: true });
        }
        const value = table === 'catalogParts' ? rows.get(key) : slots.get(key);
        if (method === 'HEAD')
          return r.fulfill({
            headers: {
              ...headers,
              'Content-Length': String(JSON.stringify(value ?? {}).length),
            },
            status: value ? 200 : 404,
          });
        if (method === 'GET')
          return value ? reply({ ...value, realmId: user }) : reply({}, 404);
      }
      if (method === 'POST') {
        const body = req.postDataJSON();
        if (url.pathname === '/token' && body.grant_type === 'otp') {
          counts.otp++;
          return reply(
            body.otp
              ? {
                  type: 'tokens',
                  claims: { sub: user },
                  userType: 'client',
                  accessToken: token,
                  accessTokenExpiration: new Date(Date.now() + 3_600_000),
                  refreshToken: 'fixture-refresh',
                }
              : { type: 'otp-sent', otp_id: 'fixture-challenge' },
          );
        }
        if (url.pathname === '/sync') {
          counts.sync++;
          const snapshot = body.schema?.libraries && body.schema?.catalogSlots;
          if (snapshot && !authorized) throw Error('Unauthorized snapshot');
          if (snapshot && body.changes?.length) {
            counts.slotWrites++;
            counts.partWrites++;
          }
          if (!snapshot)
            for (const change of body.changes ?? []) {
              if (change.table !== 'catalogSlots' || !authorized)
                throw Error('Unexpected mock sync write.');
              for (const mut of change.muts) {
                if (mut.type !== 'insert' || mut.userId !== user)
                  throw Error('Expected a scoped slot insertion.');
                for (const slot of mut.values as Slot[]) {
                  if (!slots.has(slot.id)) {
                    slots.set(slot.id, slot);
                    counts.slotWrites++;
                  }
                }
              }
            }
          return reply({
            dbId: 'fixture-db',
            schema: body.schema,
            serverRevision: '1',
            changes: snapshot ? snapshotReply(body, user, slots, rows) : [],
            realms: authorized ? [user] : [],
            inviteRealms: [],
          });
        }
      }
    }
    blocked.push(url.origin + url.pathname);
    throw Error('An unexpected request reached the mock endpoint.');
  }
  return {
    route,
    counts,
    blocked,
    snapshot: () => ({ slots: [...slots.values()], parts: [...rows.values()] }),
    head: () => [...slots.values()].at(-1)?.head,
  };
}

export function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true });
}

export async function signIn(page: Page) {
  await button(page, 'Sign in').click();
  await page.getByRole('textbox', { name: 'Email address' }).fill(email);
  await button(page, 'Send code').click();
  await page.getByRole('textbox', { name: 'Email code' }).fill('000000');
  await button(page, 'Verify code').click();
  await button(page, 'Sign out').waitFor({ timeout: 45_000 });
}
