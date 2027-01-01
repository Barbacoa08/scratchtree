import { snapshotReply } from '../fixtures/catalog-snapshot';
import { randomUUID, verify } from 'node:crypto';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
import { catalogSyncConfig } from '../../scripts/staging-sync.mjs';
import { pilotCache as signedOutCache } from '../../src/lib/catalog/profile-inventory';
import { assemble } from '../../src/lib/catalog/cloud-journal';
import type { Slot } from '../../src/lib/catalog/cloud-dexie';
import { installNativeAccount } from '../fixtures/catalog-native';
const nativeAccount = process.env.SCRATCHTREE_NATIVE_CATALOG_SYNC === '1';
test.skip(
  !nativeAccount && process.env.SCRATCHTREE_CATALOG_SYNC !== '1',
  'Requires the isolated account build.',
);
const account = 'fixture-user';
const token = 'fixture-bearer';
const issuer =
  'https://invalid-synthetic-scratchtree-database-with-a-label-longer-than-63-characters.dexie.cloud';
const email = 'fixture@example.test';
const otherEmail = 'different@example.test';

const button = (p: Page, name: string) =>
  p.getByRole('button', {
    name:
      name === 'Sign in' &&
      process.env.SCRATCHTREE_CATALOG_SETUP === '1' &&
      process.env.SCRATCHTREE_STAGING_REGISTRATION !== 'off'
        ? 'Sign in / sign up'
        : name,
    exact: true,
  });
const saved = (p: Page, text: string) =>
  p.locator('[data-entry-id] .note-body').filter({ hasText: text });
async function save(p: Page, text: string) {
  await p.getByRole('textbox', { name: 'New note Markdown' }).fill(text);
  await button(p, 'Save note').click();
  await expect(saved(p, text)).toBeVisible();
}
async function login(p: Page, address = email) {
  await button(p, 'Sign in').click();
  await p.getByRole('textbox', { name: 'Email address' }).fill(address);
  await button(p, 'Send code').click();
  await p.getByRole('textbox', { name: 'Email code' }).fill('000000');
  await button(p, 'Verify code').click();
}
type Pilot = typeof import('../fixtures/catalog-pilot');
declare const probe: Pilot;
function trial(
  origin: string,
  frozen?: Awaited<ReturnType<Pilot['original']>>['remote'],
) {
  const receipts = new Map<string, object>();
  const rows = new Map<string, Record<string, unknown>>();
  const slots = new Map<string, Slot>();
  const port = { head: async () => [...slots.values()].at(-1)?.head };
  const unexpected: string[] = [];
  const control = {
    setup: false,
    setupExpired: false,
    restartRequests: 0,
    lostRestart: false,
    ready: 0,
    lostReady: false,
    deny: false,
    denied: 0,
    grants: 0,
    failNextSlot: false,
    batchFault: undefined as 'corrupt-proof' | 'lost-reply' | undefined,
    beforeCommit: undefined as (() => Promise<void>) | undefined,
    warmChecks: 0,
    contentPulls: [] as string[],

    losePartReply: false,
    beforePublisher: undefined as (() => Promise<void>) | undefined,
    serverOffset: 0,
    serverAt: undefined as number | undefined,
    legacy: false,
    legacyOnRead: false,
    legacyChecks: 0,
    uploadedParts: 0,
    blockedRetirementKeys: new Set<string>(),
    retirementRejections: 0,
    rejectRefresh: false,
    refreshAttempts: 0,
    renewedControls: 0,
    slotAttempts: 0,
    parts: 0,
  };
  async function install(page: Page, operator = false) {
    if (nativeAccount) await installNativeAccount(page);
    let calls = 0;
    let subject = account;
    let bearer = token;
    // A short-lived operator login may be renewed in this browser profile.
    let devicePublicKey: string | undefined;
    let refreshed: string | undefined;
    page.on('pageerror', (e) => unexpected.push(e.message));
    await page.context().route('**/*', async (r) => {
      const req = r.request();
      const url = new URL(req.url());
      if (url.origin === origin) return r.continue();
      calls++;
      const authorization = req.headers().authorization;
      const renewed = !!refreshed && authorization === 'Bearer ' + refreshed;
      const authorized = renewed || authorization === 'Bearer ' + token;
      const headers = {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Headers': 'authorization,content-type',
        'Access-Control-Allow-Methods': 'GET,POST,HEAD,DELETE,OPTIONS',
      };
      const ready = url.href === 'https://catalog.invalid/api/account/ready';
      const restart = url.href === 'https://catalog.invalid/api/account/setup';
      if (
        url.href === 'https://catalog.invalid/api/account/status' ||
        ready ||
        restart
      ) {
        if (req.method() === 'OPTIONS')
          return r.fulfill({ status: 204, headers });
        control.grants++;
        if (req.method() !== 'POST' || !authorized) {
          unexpected.push('Unexpected account request');
          return r.fulfill({ status: 401, headers });
        }
        if (control.deny) {
          control.denied++;
          return r.fulfill({ status: 403, headers, json: {} });
        }
        if (restart) {
          if (
            !control.setup ||
            !control.setupExpired ||
            control.restartRequests ||
            req.postData() !== '{}'
          ) {
            unexpected.push('Unexpected setup restart');
            return r.fulfill({ status: 409, headers, json: {} });
          }
          control.restartRequests++;
          control.setupExpired = false;
          if (control.lostRestart) return r.abort();
        }
        if (ready) {
          const head = await port.head();
          const proof = req.postDataJSON();
          const slot = [...slots.values()].at(-1);
          if (
            !control.setup ||
            control.setupExpired ||
            !head ||
            !slot ||
            proof.epoch !== head.id ||
            proof.libraryId !== slot.id.split('-')[1] ||
            proof.catalog?.version !== 1 ||
            proof.catalog?.library !== head.library ||
            proof.catalog?.revision !== head.revision
          ) {
            unexpected.push('Incorrect readiness proof');
            return r.fulfill({ status: 409, headers, json: {} });
          }
          control.ready++;
          control.setup = false;
          if (control.lostReady) return r.abort();
        }
        const now = control.serverAt ?? Date.now() + control.serverOffset;
        const expired = control.setup && control.setupExpired;
        const accessUntil = new Date(
          now + (expired ? -1000 : 3600000),
        ).toISOString();
        return r.fulfill({
          headers,
          json: {
            subject: account,
            email,
            state: control.setup
              ? expired
                ? 'expired'
                : 'setup'
              : control.ready
                ? 'trial'
                : 'lifetime',
            canSync: !expired,
            accessUntil: control.setup || control.ready ? accessUntil : null,
            ...(control.setup && {
              setupEndsAt: accessUntil,
              canResumeSetup: expired && !control.restartRequests,
            }),
            ...(control.ready && {
              trialEndsAt: accessUntil,
              trialTerm: '14-days',
            }),
            retainUntil: null,
            automaticUpdates: !control.setup && !control.ready,
            version: 1,
            serverTime: new Date(now).toISOString(),
          },
        });
      }
      if (url.origin === issuer) {
        if (req.method() === 'OPTIONS')
          return r.fulfill({ status: 204, headers });
        if (url.pathname.startsWith('/my/')) {
          control.parts++;
          if (!authorized) return r.fulfill({ status: 401, headers });
          const [, , table, key] = url.pathname.split('/');
          if (
            frozen &&
            ['libraries', 'orders', 'notes', 'purges'].includes(table)
          ) {
            if (req.method() !== 'GET') throw Error('V8 write attempted');
            if (table === 'libraries') {
              control.legacyChecks++;
              const data = [frozen.pointer, frozen.favorites].find(
                (row) => row.id === decodeURIComponent(key),
              );
              if (!data) throw Error('Unknown V8 row');
              return r.fulfill({
                headers,
                json: { ...data, realmId: account },
              });
            }
            if (url.searchParams.get('epoch') !== frozen.pointer.epoch)
              throw Error('Wrong epoch');
            return r.fulfill({
              headers,
              json: frozen[table as 'orders' | 'notes' | 'purges'].map(
                (row) => ({ ...row, realmId: account }),
              ),
            });
          }
          if (table === 'libraries' && req.method() === 'GET') {
            control.legacyChecks++;
            return control.legacy
              ? r.fulfill({ headers, json: { id: key, realmId: account } })
              : r.fulfill({ headers, status: 404, json: {} });
          }
          if (
            control.legacyOnRead &&
            table === 'catalogParts' &&
            req.method() === 'GET'
          )
            control.legacy = true;
          if (table === 'catalogParts' && req.method() === 'POST') {
            control.uploadedParts++;
            const [part] = req.postDataJSON();
            rows.set(part.id, { ...part, realmId: account });
            if (control.losePartReply) {
              control.losePartReply = false;
              return r.abort();
            }
            return r.fulfill({ headers, json: { ok: true } });
          }
          if (table === 'catalogParts' && req.method() === 'DELETE') {
            if (control.blockedRetirementKeys.has(key)) {
              control.retirementRejections++;
              return r.fulfill({ status: 401, headers });
            }
            rows.delete(key);
            return r.fulfill({ headers, json: { ok: true } });
          }
          if (table === 'catalogParts' && req.method() === 'HEAD') {
            const part = rows.get(key);
            return r.fulfill({
              headers: {
                ...headers,
                'Content-Length': String(JSON.stringify(part ?? {}).length),
              },
              status: part ? 200 : 404,
            });
          }
          if (req.method() === 'GET') {
            const value =
              table === 'catalogSlots'
                ? (slots.get(key) ?? receipts.get(key))
                : rows.get(key);
            return value
              ? r.fulfill({ headers, json: { ...value, realmId: account } })
              : r.fulfill({ headers, status: 404, json: {} });
          }
          return r.abort();
        }
        const body = req.postDataJSON();
        if (url.pathname === '/sync') {
          if (
            control.beforePublisher &&
            body.schema?.catalogSlots &&
            !body.changes?.length
          ) {
            const hook = control.beforePublisher;
            control.beforePublisher = undefined;
            await hook();
          }
          if (
            Object.keys(body.schema).some((k) =>
              /notes|items|drafts|purges/.test(k),
            )
          )
            unexpected.push('App tables in SDK sync');
          if (body.changes?.length) {
            control.slotAttempts++;
            if (control.failNextSlot) {
              control.failNextSlot = false;
              // Fail after the slot is queued in the SDK. The account service
              // refuses the next pass, including the one on cold reopen.
              control.deny = true;
              return r.fulfill({ status: 503, headers, json: {} });
            }
          }
          const snapshot = body.schema?.libraries && body.schema?.catalogSlots;
          if (snapshot && !authorized) throw Error('Unauthorized snapshot');
          if (snapshot && body.changes?.length) control.uploadedParts++;
          if (!snapshot)
            for (const change of body.changes ?? []) {
              if (change.table !== 'catalogSlots' || !authorized)
                throw Error('Unexpected SDK write');
              for (const mut of change.muts) {
                if (mut.type !== 'insert' || mut.userId !== account)
                  throw Error('Expected a scoped insertion');
                for (const value of mut.values as Slot[]) {
                  if (frozen && /^[abcr]1-/.test(value.id)) {
                    if (receipts.has(value.id))
                      throw Error('Duplicate control');
                    if (renewed) control.renewedControls++;
                    receipts.set(value.id, value);
                  } else if (!slots.has(value.id)) slots.set(value.id, value);
                  else if (frozen) unexpected.push('Duplicate upgrade slot');
                }
              }
            }
          const writing = snapshot && body.changes?.length;
          if (writing && control.beforeCommit) {
            const hook = control.beforeCommit;
            control.beforeCommit = undefined;
            await hook();
          }
          const incremental = snapshot && !writing && body.lastPull;
          if (snapshot && !writing && body.schema.catalogParts)
            control.contentPulls.push(
              incremental?.serverRevision === String(slots.size + 1)
                ? 'incremental'
                : 'fresh',
            );
          if (
            incremental &&
            !body.schema.catalogParts &&
            incremental.serverRevision === String(slots.size + 1)
          )
            control.warmChecks++;
          const changes = snapshot
            ? snapshotReply(
                body,
                account,
                slots,
                rows,
                [...receipts.values()],
                frozen
                  ? [frozen.pointer, frozen.favorites]
                  : control.legacy
                    ? [{ id: [...slots.keys()][0]?.split('-')[1] }]
                    : [],
              )
            : [];
          if (writing && control.batchFault === 'lost-reply') {
            control.batchFault = undefined;
            return r.abort();
          }
          if (
            snapshot &&
            body.schema.catalogParts &&
            !writing &&
            control.batchFault === 'corrupt-proof' &&
            slots.size === 2
          ) {
            control.batchFault = undefined;
            const part = changes.find((c) => c.table === 'catalogParts')!
              .muts[0].values[0];
            Object.assign(part, { data: 'AAAA' });
          }
          return r.fulfill({
            headers,
            json: {
              dbId: 'fixture-db',
              schema: body.schema,
              serverRevision: String(slots.size + 1),
              changes:
                incremental &&
                incremental.serverRevision === String(slots.size + 1) &&
                !control.legacy
                  ? []
                  : changes,
              realms: req.headers().authorization ? [subject] : [],
              inviteRealms: [],
            },
          });
        }
        if (
          url.pathname === '/token' &&
          body.grant_type === 'refresh_token' &&
          control.rejectRefresh
        ) {
          control.refreshAttempts++;
          return r.fulfill({ status: 401, headers });
        }
        if (
          frozen &&
          url.pathname === '/token' &&
          body.grant_type === 'refresh_token'
        ) {
          if (
            req.method() !== 'POST' ||
            subject !== account ||
            body.refresh_token !== 'fixture-refresh' ||
            body.scopes?.length !== 1 ||
            body.scopes[0] !== 'ACCESS_DB' ||
            !Number.isSafeInteger(body.time_stamp) ||
            Math.abs(Date.now() - body.time_stamp) > 30_000 ||
            body.signing_algorithm !== 'RSASSA-PKCS1-v1_5' ||
            !devicePublicKey ||
            typeof body.signature !== 'string' ||
            !verify(
              'sha256',
              Buffer.from(body.refresh_token + body.time_stamp),
              devicePublicKey,
              Buffer.from(body.signature, 'base64'),
            )
          )
            throw Error('Unexpected transfer renewal');
          refreshed = 'renewed-fixture-' + randomUUID();
          return r.fulfill({
            headers,
            json: {
              type: 'tokens',
              claims: { sub: subject },
              userType: 'client',
              accessToken: refreshed,
              accessTokenExpiration: new Date(Date.now() + 600000),
              refreshToken: 'fixture-refresh',
            },
          });
        }
        if (url.pathname === '/token' && body.grant_type === 'otp') {
          if (body.otp && frozen) {
            devicePublicKey = body.public_key;
            refreshed = undefined;
          }
          if (!body.otp) {
            subject = body.email === otherEmail ? 'different-user' : account;
            bearer = subject === account ? token : 'different-bearer';
          }
          return r.fulfill({
            headers,
            json: body.otp
              ? {
                  type: 'tokens',
                  claims: { sub: subject },
                  userType: 'client',
                  accessToken: bearer,
                  // A seven-minute login permits reads but requires renewal
                  // before an operator can publish each transfer decision.
                  accessTokenExpiration: new Date(
                    Date.now() + (frozen ? 420000 : 600000),
                  ),
                  refreshToken: 'fixture-refresh',
                }
              : { type: 'otp-sent', otp_id: 'fixture-challenge' },
          });
        }
      }
      unexpected.push(url.origin + url.pathname);
      return r.abort();
    });
    if (operator) return () => calls;
    await page.goto('/');
    await expect(button(page, 'Sign in')).toBeVisible();
    expect(calls).toBe(0);
    return () => calls;
  }
  return {
    install,
    port,
    unexpected,
    control,
    controls: () => [...receipts.keys()].map((id) => id.slice(0, 2)),
    history: () => [...slots.values()],
    partKeys: () => [...rows.keys()],
    async readShared() {
      const current = [...slots.values()].at(-1)!;
      const { head, sources } = current;
      return (
        await assemble(head, async (i) => {
          const part = rows.get('p1-' + sources[i] + '-' + head.chunks[i]);
          expect(part?.realmId).toBe(account);
          return new Uint8Array(Buffer.from(String(part?.data), 'base64'));
        })
      ).data;
    },
    close: () => rows.clear(),
  };
}
test('two compiled editors publish local changes, reopen, sign out, and retain detached notes @native-account', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(90000);
  const pair = trial(baseURL!);
  const other = await browser.newPage({ baseURL });
  try {
    const calls = await pair.install(page);
    await pair.install(other);
    await save(page, 'From A');
    await login(page);
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 18000 });
    await expect(button(page, 'Sign out')).toBeVisible({ timeout: 12000 });
    await expect
      .poll(async () => (await pair.port.head())?.bytes, { timeout: 15000 })
      .toBe(6);
    await login(other);
    await expect(saved(other, 'From A')).toBeVisible({ timeout: 12000 });
    await save(other, 'From B');
    await expect
      .poll(async () => (await pair.port.head())?.bytes, { timeout: 15000 })
      .toBe(12);
    await page.reload();
    await expect(saved(page, 'From B')).toBeVisible({ timeout: 15000 });
    await button(page, 'Sign out').click();
    await expect(button(page, 'Sign in')).toBeVisible({ timeout: 12000 });
    const before = calls();
    await page.reload();
    await save(page, 'Local only');
    await expect(saved(page, 'From B')).toBeVisible();
    expect(calls()).toBe(before);
    expect((await pair.port.head())?.bytes).toBe(12);
    await login(page);
    await expect
      .poll(async () => (await pair.port.head())?.bytes, { timeout: 15000 })
      .toBe(22);
    expect(pair.unexpected).toEqual([]);
  } finally {
    await other.close();
    pair.close();
  }
});

test('joining existing notes requires consent and cancellation leaves both copies alone @native-account', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(70000);
  const cloud = trial(baseURL!);
  const other = await browser.newPage({ baseURL });
  try {
    await cloud.install(page);
    await cloud.install(other);
    await save(page, 'First');
    await login(page);
    await expect
      .poll(async () => (await cloud.port.head())?.bytes, { timeout: 15000 })
      .toBe(5);
    await save(other, 'Second');
    await login(other);
    await expect(button(other, 'Merge notes')).toBeVisible({
      timeout: 12000,
    });
    expect((await cloud.port.head())?.revision).toBe(1);
    await expect(other.getByRole('dialog')).toHaveAccessibleDescription(
      /1 note\. Synced notes: 1.*latest saved edit wins.*synced copy wins a tie.*exceed 36 MB/,
    );
    await button(other, 'Cancel sync setup').click();
    await expect(button(other, 'Sign in')).toBeVisible({ timeout: 12000 });
    await expect(saved(other, 'Second')).toBeVisible();
    await expect(saved(other, 'First')).toHaveCount(0);
    expect((await cloud.port.head())?.revision).toBe(1);
    await login(other);
    await button(other, 'Merge notes').click({ timeout: 12000 });
    await expect(saved(other, 'First')).toBeVisible({ timeout: 15000 });
    await expect(saved(other, 'Second')).toBeVisible();
    await expect
      .poll(async () => (await cloud.port.head())?.bytes, { timeout: 15000 })
      .toBe(11);
    await page.reload();
    await expect(saved(page, 'Second')).toBeVisible({ timeout: 15000 });
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await other.close();
    cloud.close();
  }
});
async function seedAtLimit(page: Page) {
  const policy = catalogSyncConfig({
    SCRATCHTREE_CATALOG_SYNC: '1',
    SCRATCHTREE_STAGING_DATABASE_URL: issuer,
    SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://catalog.invalid',
  })!;
  await installCatalogProbe(page, './catalog-local.ts');
  await page.evaluate(
    (id) =>
      (
        window as unknown as {
          probe: typeof import('../fixtures/catalog-local');
        }
      ).probe.seedStorageLimit(false, id),
    policy.storageId,
  );
  await page.unrouteAll();
}
test('over allowance at sign-in, continue locally, then resume with the complete library after shrinking', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(120000);
  const cloud = trial(baseURL!);
  await seedAtLimit(page);
  try {
    await cloud.install(page);
    await save(page, '雪🌲');
    await login(page);
    await expect(button(page, 'Sign out')).toBeVisible({ timeout: 15000 });
    await save(page, 'AB');
    await page.reload();
    await expect(saved(page, 'AB')).toBeVisible({ timeout: 15000 });
    await expect(saved(page, '雪🌲')).toBeVisible();
    await button(page, 'Show Help & support').click();
    await page
      .getByRole('region', { name: 'Sync storage' })
      .getByRole('button', { name: 'View Storage' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'View Storage' });
    await expect(dialog).toContainText('Free up at least 9 bytes');
    await button(page, 'Close').click();
    await button(page, 'Hide Help & support').click();
    expect(await cloud.port.head()).toBeUndefined();
    await saved(page, 'Large notes').dblclick();
    const edit = page.getByRole('textbox', { name: 'Edit Markdown' });
    await edit.fill('Y');
    await edit.press('Enter');
    await expect(saved(page, 'Y')).toBeVisible();
    await expect
      .poll(async () => (await cloud.port.head())?.bytes, { timeout: 65000 })
      .toBe(35_999_999);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    cloud.close();
  }
});

test('an attached offline editor survives reload and a denied renewal without publishing work', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(65000);
  const cloud = trial(baseURL!);
  try {
    await cloud.install(page);
    await save(page, 'Initial');
    await login(page);
    await expect
      .poll(async () => (await cloud.port.head())?.bytes, { timeout: 15000 })
      .toBe(7);
    await expect(button(page, 'Sign out')).toBeVisible({ timeout: 15000 });
    await page.context().setOffline(true);
    await save(page, 'Offline');
    await page.reload();
    await expect(saved(page, 'Offline')).toBeVisible({ timeout: 15000 });
    const before = cloud.control.parts;
    cloud.control.deny = true;
    await page.context().setOffline(false);
    await expect
      .poll(() => cloud.control.denied, { timeout: 15000 })
      .toBeGreaterThan(0);
    await save(page, 'Denied');
    expect((await cloud.port.head())?.revision).toBe(1);
    expect(cloud.control.parts).toBe(before);
    cloud.control.deny = false;
    await page.reload();
    await expect(saved(page, 'Denied')).toBeVisible();
    await expect
      .poll(async () => (await cloud.port.head())?.bytes, { timeout: 15000 })
      .toBe(20);
    expect((await cloud.port.head())?.revision).toBe(2);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await page.context().setOffline(false);
    cloud.close();
  }
});

async function interceptCommit(page: Page) {
  await page.addInitScript(() => {
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener('message', (event) => {
          if (
            event.data?.kind !== 'committed' ||
            sessionStorage.getItem('incoming-acknowledgment') !== 'armed'
          )
            return;
          event.stopImmediatePropagation();
          sessionStorage.setItem('incoming-acknowledgment', 'dropped');
          this.dispatchEvent(new Event('error'));
        });
      }
    };
  });
  return {
    async arm() {
      await page.evaluate(() =>
        sessionStorage.setItem('incoming-acknowledgment', 'armed'),
      );
    },
    async expectDropped() {
      expect(
        await page.evaluate(() =>
          sessionStorage.getItem('incoming-acknowledgment'),
        ),
      ).toBe('dropped');
    },
  };
}

test('an interrupted incoming commit rebinds the open editor and lets Retry confirm it', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(45000);
  const commit = await interceptCommit(page);
  const cloud = trial(baseURL!);
  const peer = await browser.newPage({ baseURL });
  try {
    await cloud.install(page);
    await cloud.install(peer);
    await save(page, 'Initial');
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await login(peer);
    await expect(saved(peer, 'Initial')).toBeVisible({ timeout: 15000 });
    await expect(peer.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await save(peer, 'Incoming');
    await expect.poll(async () => (await cloud.port.head())?.revision).toBe(2);

    await commit.arm();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(button(page, 'Retry sync')).toBeVisible({ timeout: 15000 });
    await commit.expectDropped();
    await expect(saved(page, 'Incoming')).toBeVisible();
    await button(page, 'Retry sync').click();
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await save(page, 'Saved after rebinding');
    await expect.poll(async () => (await cloud.port.head())?.revision).toBe(3);
    await page.reload();
    await expect(saved(page, 'Saved after rebinding')).toBeVisible();
    await expect(saved(page, 'Incoming')).toBeVisible();
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await peer.close();
    cloud.close();
  }
});

test('an interrupted first-join commit retains the adopted library and can finish setup', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(45000);
  const commit = await interceptCommit(page);
  const cloud = trial(baseURL!);
  const peer = await browser.newPage({ baseURL });
  try {
    await cloud.install(page);
    await cloud.install(peer);
    await save(peer, 'Existing synced note');
    await login(peer);
    await expect(peer.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await commit.arm();
    await login(page);
    const retry = page.getByRole('dialog').getByRole('button', {
      name: 'Retry sync',
      exact: true,
    });
    await expect(retry).toBeVisible({ timeout: 15000 });
    await commit.expectDropped();
    await expect(saved(page, 'Existing synced note')).toBeVisible();
    expect((await cloud.port.head())?.revision).toBe(1);
    await retry.click();
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await save(page, 'Saved after setup');
    await expect.poll(async () => (await cloud.port.head())?.revision).toBe(2);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await peer.close();
    cloud.close();
  }
});

test('a routine same-account pull keeps the open tree, inline editor, and private composer draft', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(45000);
  const cloud = trial(baseURL!);
  const peer = await browser.newPage({ baseURL });
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  const edit = page.getByRole('textbox', { name: 'Edit Markdown' });
  try {
    await cloud.install(page);
    await cloud.install(peer);
    await save(page, 'Working tree');
    await saved(page, 'Working tree').click();
    await page.keyboard.press('ArrowRight');
    await save(page, 'Inline source');
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await login(peer);
    await expect(saved(peer, 'Working tree')).toBeVisible({ timeout: 15000 });
    await expect(peer.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });

    await composer.fill('Private tree draft');
    await button(page, 'Root').click();
    await button(page, 'Open tree Working tree').click();
    await saved(page, 'Inline source').dblclick();
    await expect(edit).toBeFocused();
    await expect(edit).toHaveText('Inline source');
    await expect(composer).toHaveText('Private tree draft');

    await save(peer, 'Peer Root note');
    await expect.poll(async () => (await cloud.port.head())?.revision).toBe(2);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(
      page.getByText('Synced notes updated', { exact: true }),
    ).toBeAttached({
      timeout: 15000,
    });
    await expect(button(page, 'Open tree Working tree')).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(composer).toHaveText('Private tree draft');
    await expect(edit).toBeFocused();
    await expect(edit).toHaveText('Inline source');
    await expect(saved(page, 'Peer Root note')).toHaveCount(0);
    await composer.press('End');
    await composer.press('!');
    await expect(composer).toHaveText('Private tree draft!');
    await composer.press('Escape');
    await button(page, 'Root').click();
    await expect(saved(page, 'Peer Root note')).toBeVisible();
    await page.reload();
    await button(page, 'Open tree Working tree').click();
    await expect(composer).toHaveText('Private tree draft!');
    expect((await cloud.port.head())?.revision).toBe(2);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await peer.close();
    cloud.close();
  }
});

test('denying sync after a failed slot push keeps its revision private across reopen and Retry', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(45000);
  const cloud = trial(baseURL!);
  try {
    await cloud.install(page);
    await save(page, 'Initial');
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    const baseline = await cloud.port.head();
    const slotAttempts = cloud.control.slotAttempts;
    cloud.control.failNextSlot = true;
    await save(page, 'Unpublished after slot failure');
    await expect(button(page, 'Retry sync')).toBeVisible({ timeout: 15000 });
    expect(cloud.control.slotAttempts).toBe(slotAttempts + 1);
    expect(await cloud.port.head()).toEqual(baseline);

    const before = { denied: cloud.control.denied, parts: cloud.control.parts };
    await page.reload();
    await expect(saved(page, 'Unpublished after slot failure')).toBeVisible();
    await expect(
      page.getByText('Sync is paused. You can keep editing.', { exact: true }),
    ).toBeVisible({
      timeout: 15000,
    });
    await button(page, 'Retry sync').click();
    await expect
      .poll(() => cloud.control.denied)
      .toBeGreaterThanOrEqual(before.denied + 2);
    expect(cloud.control.parts).toBe(before.parts);
    expect(cloud.control.slotAttempts).toBe(slotAttempts + 1);
    expect(await cloud.port.head()).toEqual(baseline);

    cloud.control.deny = false;
    await button(page, 'Retry sync').click();
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    expect((await cloud.port.head())?.revision).toBe(2);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    cloud.close();
  }
});

test('a different account cannot start catalog sync for a detached library @native-account', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(45000);
  const cloud = trial(baseURL!);
  try {
    await cloud.install(page);
    await save(page, 'Original account note');
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    const baseline = await cloud.port.head();
    await button(page, 'Sign out').click();
    await expect(button(page, 'Sign in')).toBeVisible({ timeout: 15000 });
    await save(page, 'Detached note');
    const before = {
      parts: cloud.control.parts,
      grants: cloud.control.grants,
      slotAttempts: cloud.control.slotAttempts,
    };
    await login(page, otherEmail);
    await expect(page.getByRole('dialog')).toContainText(
      'The account or library changed. Sign out and use the original account.',
      { timeout: 15000 },
    );
    expect(cloud.control).toMatchObject(before);
    expect(await cloud.port.head()).toEqual(baseline);
    await button(page, 'Cancel sync setup').click();
    await expect(button(page, 'Sign in')).toBeVisible({ timeout: 15000 });
    await expect(saved(page, 'Detached note')).toBeVisible();
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    expect((await cloud.port.head())?.revision).toBe(2);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    cloud.close();
  }
});

async function copy(p: Page, previous = false) {
  if (previous) await button(p, 'Restore backup').click();
  await button(
    p,
    previous ? 'Prepare previous notes' : 'Export backup',
  ).click();
  const done = p.waitForEvent('download');
  await p
    .getByRole('link', {
      name: previous ? 'Download previous notes' : 'Download backup',
      exact: true,
    })
    .click();
  const file = await readFile(await (await done).path());
  if (previous) await p.keyboard.press('Escape');
  return file;
}
async function restoreCopy(page: Page, file: Buffer) {
  const choose = page.waitForEvent('filechooser');
  await button(page, 'Restore backup').click();
  if (await button(page, 'Choose backup file').isVisible())
    await button(page, 'Choose backup file').click();
  await (
    await choose
  ).setFiles({
    name: 'older.jsonl',
    mimeType: 'application/x-ndjson',
    buffer: file,
  });
  await expect(
    page.getByText(/replaces the shared notes on every device/),
  ).toBeVisible();
  await button(page, 'Replace library').click();
}
test('a confirmed backup replaces linked notes and fences offline edits on the other device', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(75000);
  const cloud = trial(baseURL!);
  const other = await browser.newPage({ baseURL });
  try {
    await cloud.install(page);
    await cloud.install(other);
    await save(page, 'From the backup');
    const file = await copy(page);
    await save(page, 'Newer saved note');
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await login(other);
    await expect(saved(other, 'Newer saved note')).toBeVisible({
      timeout: 15000,
    });
    await expect(other.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await other.setViewportSize({ width: 900, height: 390 });
    await other.context().setOffline(true);
    await save(other, 'Private offline changes');
    const old = await copy(other);
    await restoreCopy(page, file);
    await expect(saved(page, 'Newer saved note')).toHaveCount(0);
    await expect
      .poll(async () => (await cloud.port.head())?.revision, { timeout: 15000 })
      .toBe(2);
    await other.context().setOffline(false);
    await other.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(saved(other, 'Newer saved note')).toHaveCount(0, {
      timeout: 15000,
    });
    await expect(saved(other, 'Private offline changes')).toHaveCount(0);
    await expect(saved(other, 'From the backup')).toBeVisible();
    const notice = other.getByText(/A backup restored on another device/);
    await expect(notice).toBeInViewport();
    await other.reload();
    await expect(notice).toBeInViewport();
    const previous = button(other, 'Previous notes');
    await previous.press('Enter');
    await expect(
      other.getByRole('heading', { name: 'Previous notes' }),
    ).toBeFocused();
    await other.keyboard.press('Escape');
    await expect(previous).toBeFocused();
    await button(other, 'Dismiss replacement notice').click();
    await expect(button(other, 'Restore backup')).toBeFocused();
    await other.reload();
    await expect(saved(other, 'From the backup')).toBeVisible();
    await expect(button(other, 'Prepare previous notes')).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    expect(await copy(other, true)).toEqual(old);
    await save(other, 'Saved after replacement');
    await expect
      .poll(async () => (await cloud.port.head())?.revision, { timeout: 15000 })
      .toBe(3);
    await page.reload();
    await expect(saved(page, 'Saved after replacement')).toBeVisible({
      timeout: 15000,
    });
    await expect(saved(page, 'Newer saved note')).toHaveCount(0);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await other.close();
    cloud.close();
  }
});

test('an offline replacement loses a race safely and the exact restored copy can be recovered', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(70000);
  const cloud = trial(baseURL!);
  const peer = await browser.newPage({ baseURL });
  try {
    await cloud.install(page);
    await cloud.install(peer);
    await save(page, 'Saved before the backup');
    const first = await copy(page);
    await save(page, 'In the initial sync');
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await login(peer);
    await expect(peer.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await button(page, 'Sign out').click();
    await expect(button(page, 'Sign in')).toBeVisible();
    await restoreCopy(page, first);
    await expect(saved(page, 'In the initial sync')).toHaveCount(0);
    await save(page, 'Private after restore');
    const detached = await copy(page);
    await page.reload();
    await expect(saved(page, 'Private after restore')).toBeVisible();
    await button(page, 'Restore backup').click();
    await button(page, 'Prepare previous notes').click();
    await expect(
      page.getByRole('link', { name: 'Download previous notes' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await save(peer, 'Newer remote note');
    await expect
      .poll(async () => (await cloud.port.head())?.revision, { timeout: 15000 })
      .toBe(2);
    await login(page);
    await expect(saved(page, 'Newer remote note')).toBeVisible({
      timeout: 15000,
    });
    await expect(saved(page, 'In the initial sync')).toBeVisible();
    await expect(saved(page, 'Private after restore')).toHaveCount(0);
    await expect(page.getByText(/Another device synced first/)).toBeVisible();
    expect(await copy(page, true)).toEqual(detached);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    expect((await cloud.port.head())?.revision).toBe(2);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await peer.close();
    cloud.close();
  }
});

test('a replacement above the allowance stays local across restart and then accepts a newer cloud winner', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(150000);
  const cloud = trial(baseURL!);
  const peer = await browser.newPage({ baseURL });
  const source = await browser.newPage({ baseURL });
  try {
    await seedAtLimit(source);
    await cloud.install(source);
    await save(source, 'Beyond 36 MB');
    const large = await copy(source);
    await source.close();
    await cloud.install(page);
    await cloud.install(peer);
    await save(page, 'Initial account');
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await login(peer);
    await expect(peer.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    const attempts = cloud.control.slotAttempts;
    await restoreCopy(page, large);
    await expect(saved(page, 'Beyond 36 MB')).toBeVisible({ timeout: 30000 });
    await page.reload();
    await expect(saved(page, 'Beyond 36 MB')).toBeVisible({ timeout: 15000 });
    await save(page, 'Saved above limit');
    const prior = await copy(page);
    expect(cloud.control.slotAttempts).toBe(attempts);
    await save(peer, 'Peer won');
    await expect
      .poll(async () => (await cloud.port.head())?.revision, { timeout: 15000 })
      .toBe(2);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(saved(page, 'Peer won')).toBeVisible({ timeout: 30000 });
    expect(await copy(page, true)).toEqual(prior);
    expect(cloud.control.slotAttempts).toBe(attempts + 1);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await peer.close();
    await source.close();
    cloud.close();
  }
});

test('a detached restore preserves the old upload and waits for a separate replacement receipt', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60000);
  const cloud = trial(baseURL!);
  try {
    await cloud.install(page);
    await save(page, 'Kept in backup');
    const file = await copy(page);
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    cloud.control.failNextSlot = true;
    await save(page, 'From a frozen upload');
    await expect(button(page, 'Retry sync')).toBeVisible({ timeout: 15000 });
    await button(page, 'Sign out').click();
    await expect(button(page, 'Sign in')).toBeVisible();
    const prior = await copy(page);
    await restoreCopy(page, file);
    await expect(saved(page, 'From a frozen upload')).toHaveCount(0);
    await page.reload();
    await expect(saved(page, 'Kept in backup')).toBeVisible();
    expect(await copy(page, true)).toEqual(prior);
    expect((await cloud.port.head())?.revision).toBe(1);
    cloud.control.deny = false;
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 20000,
    });
    expect((await cloud.port.head())?.revision).toBe(3);
    expect((await cloud.port.head())?.bytes).toBe('Kept in backup'.length);
    await expect(saved(page, 'From a frozen upload')).toHaveCount(0);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    cloud.close();
  }
});

test('another device wins the first upload while the signed-out device restores', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(60000);
  const cloud = trial(baseURL!);
  const peer = await browser.newPage({ baseURL });
  try {
    await cloud.install(page);
    await cloud.install(peer);
    await save(page, 'Saved before joining');
    const file = await copy(page);
    await save(page, 'Part of first upload');
    cloud.control.failNextSlot = true;
    await login(page);
    await button(page, 'Cancel sync setup').click({ timeout: 15000 });
    await expect(button(page, 'Sign in')).toBeVisible();
    await restoreCopy(page, file);
    await expect(saved(page, 'Part of first upload')).toHaveCount(0);
    const restored = await copy(page);
    cloud.control.deny = false;
    await save(peer, 'Other first device');
    await login(peer);
    await expect(peer.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await login(page);
    await expect(saved(page, 'Other first device')).toBeVisible({
      timeout: 20000,
    });
    await expect(page.getByText(/Another device synced first/)).toBeVisible();
    expect(await copy(page, true)).toEqual(restored);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    expect((await cloud.port.head())?.revision).toBe(1);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await peer.close();
    cloud.close();
  }
});

test.describe('test-only Catalog trial setup', () => {
  test.skip(
    process.env.SCRATCHTREE_CATALOG_SETUP !== '1',
    'Requires the opt-in setup build',
  );
  test('expired setup clears merge consent and Retry requires a fresh review', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(70000);
    const cloud = trial(baseURL!);
    const other = await browser.newPage({ baseURL });
    try {
      await cloud.install(page);
      await save(page, 'From original editor');
      await login(page);
      await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
        timeout: 20000,
      });
      await page.close();
      cloud.control.setup = true;
      await cloud.install(other);
      await save(other, 'New local content');
      await login(other);
      const dialog = other.getByRole('dialog');
      const merge = button(other, 'Merge notes');
      await expect(merge).toBeFocused({ timeout: 15000 });
      cloud.control.setupExpired = true;
      // This fixture already used its one restart on another device.
      cloud.control.restartRequests = 1;
      await other.keyboard.press('Enter');
      const retry = dialog.getByRole('button', { name: 'Retry sync' });
      await expect(retry).toBeFocused({ timeout: 15000 });
      await expect(merge).toHaveCount(0);
      await expect(dialog).not.toHaveAttribute(
        'aria-describedby',
        /join-counts/,
      );
      await expect(
        dialog.getByRole('button', { name: 'Restart sync setup' }),
      ).toHaveCount(0);
      expect(cloud.control.slotAttempts).toBe(1);
      cloud.control.setupExpired = false;
      await other.keyboard.press('Enter');
      await expect(merge).toBeFocused({ timeout: 15000 });
      await expect(dialog).toHaveAttribute(
        'aria-describedby',
        'join-counts join-policy',
      );
      expect(cloud.control.slotAttempts).toBe(1);
      expect(cloud.control.restartRequests).toBe(1);
      expect(cloud.control.ready).toBe(0);
      expect(cloud.unexpected).toEqual([]);
    } finally {
      await other.close();
      cloud.close();
    }
  });

  test('an expired first setup needs a deliberate restart, and a lost restart reply only needs sync retry', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(70_000);
    const cloud = trial(baseURL!);
    try {
      cloud.control.setup = true;
      cloud.control.setupExpired = true;
      cloud.control.lostRestart = true;
      await cloud.install(page);
      await save(page, 'Local before setup');
      await login(page);
      const dialog = page.getByRole('dialog');
      const restart = dialog.getByRole('button', {
        name: 'Restart sync setup',
      });
      const retry = dialog.getByRole('button', { name: 'Retry sync' });
      await expect(restart).toBeFocused({ timeout: 15_000 });
      const grants = cloud.control.grants;
      await retry.click();
      await expect.poll(() => cloud.control.grants).toBeGreaterThan(grants);
      await expect(restart).toBeVisible();
      expect(cloud.control.restartRequests).toBe(0);
      expect(cloud.control.slotAttempts).toBe(0);
      expect(cloud.control.ready).toBe(0);
      await restart.click();
      await expect.poll(() => cloud.control.restartRequests).toBe(1);
      await expect(retry).toBeVisible();
      await expect(restart).toHaveCount(0);
      expect(cloud.control.ready).toBe(0);
      await retry.click();
      await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
        timeout: 20_000,
      });
      await expect(saved(page, 'Local before setup')).toBeVisible();
      expect(cloud.control.restartRequests).toBe(1);
      expect(cloud.control.ready).toBe(1);
      expect(cloud.control.slotAttempts).toBe(1);
      expect(cloud.unexpected).toEqual([]);
    } finally {
      cloud.close();
    }
  });

  for (const lost of [false, true])
    test(
      'confirm a verified publication before the trial starts' +
        (lost ? ' after a lost readiness reply' : ''),
      async ({ page, baseURL }) => {
        test.setTimeout(50000);
        const cloud = trial(baseURL!);
        try {
          cloud.control.setup = true;
          cloud.control.lostReady = lost;
          await cloud.install(page);
          await save(page, 'Local before trial');
          await login(page);
          if (lost) {
            const dialog = page.getByRole('dialog');
            await dialog
              .getByRole('button', { name: 'Retry sync' })
              .click({ timeout: 15000 });
          }
          await expect(
            page.getByText('Up to date', { exact: true }),
          ).toBeVisible({ timeout: 20000 });
          await page.reload();
          await expect(saved(page, 'Local before trial')).toBeVisible();
          await expect(
            page.getByText('Up to date', { exact: true }),
          ).toBeVisible({ timeout: 20000 });
          expect(cloud.control.ready).toBe(1);
          expect(cloud.control.slotAttempts).toBe(1);
          expect(cloud.unexpected).toEqual([]);
        } finally {
          cloud.close();
        }
      },
    );
  test('a lost trial reply after a successful merge only offers sync retry', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(70000);
    const cloud = trial(baseURL!);
    const other = await browser.newPage({ baseURL });
    try {
      await cloud.install(page);
      await save(page, 'First');
      await login(page);
      await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
        timeout: 20000,
      });
      await page.close();
      cloud.control.setup = true;
      cloud.control.lostReady = true;
      await cloud.install(other);
      await save(other, 'Second');
      await login(other);
      await button(other, 'Merge notes').click({ timeout: 15000 });
      const dialog = other.getByRole('dialog');
      await expect(
        dialog.getByRole('button', { name: 'Retry sync' }),
      ).toBeVisible({ timeout: 15000 });
      await expect(button(other, 'Merge notes')).toHaveCount(0);
      await dialog.getByRole('button', { name: 'Retry sync' }).click();
      await expect(other.getByText('Up to date', { exact: true })).toBeVisible({
        timeout: 20000,
      });
      await expect(saved(other, 'First')).toHaveCount(1);
      await expect(saved(other, 'Second')).toHaveCount(1);
      expect(cloud.control.ready).toBe(1);
      expect(cloud.control.slotAttempts).toBe(2);
      expect(cloud.unexpected).toEqual([]);
    } finally {
      await other.close();
      cloud.close();
    }
  });
  test('an oversized first library keeps local changes and defers trial activation', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(120000);
    const cloud = trial(baseURL!);
    try {
      cloud.control.setup = true;
      await seedAtLimit(page);
      await cloud.install(page);
      await save(page, '雪🌲');
      await login(page);
      await expect(button(page, 'Sign out')).toBeVisible({ timeout: 15000 });
      await page.reload();
      await expect(saved(page, '雪🌲')).toBeVisible();
      expect(cloud.control.ready).toBe(0);
      expect(cloud.control.slotAttempts).toBe(0);
      await saved(page, 'Large notes').dblclick();
      const edit = page.getByRole('textbox', { name: 'Edit Markdown' });
      await edit.fill('Y');
      await edit.press('Enter');
      await expect.poll(() => cloud.control.ready, { timeout: 65000 }).toBe(1);
      await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
        timeout: 15000,
      });
      expect(cloud.unexpected).toEqual([]);
    } finally {
      cloud.close();
    }
  });
});

type V8Probe = { probe: typeof import('../fixtures/profile-transfer') };
test('an interrupted detached upgrade reaches a second editor and rolls back without losing the original journal', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(100000);
  const cloud = trial(baseURL!);
  const other = await browser.newPage({ baseURL });
  const profile = catalogSyncConfig({
    SCRATCHTREE_CATALOG_SYNC: '1',
    SCRATCHTREE_STAGING_DATABASE_URL: issuer,
    SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://catalog.invalid',
  })!;
  const name = 'scratchtree-synthetic-catalog-editor-' + profile.storageId;
  async function inspect(p: Page, rollback: boolean) {
    const context = p.context();
    await button(p, 'Sign out').click();
    await expect(button(p, 'Sign in')).toBeVisible({ timeout: 15000 });
    await p.evaluate(async () => {
      for (const worker of await navigator.serviceWorker.getRegistrations())
        await worker.unregister();
    });
    await p.goto('about:blank');
    const reader = p;
    await context.unrouteAll();
    try {
      await installCatalogProbe(reader, './profile-transfer.ts');
      return await reader.evaluate(
        ({ name, account, rollback }) =>
          (window as unknown as V8Probe).probe.inspectEditor(
            name,
            account,
            rollback,
          ),
        { name, account, rollback },
      );
    } finally {
      await reader.unrouteAll();
    }
  }
  const confirmed = (p: Page) =>
    expect(p.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 20000,
    });
  try {
    await installCatalogProbe(page, './profile-transfer.ts');
    const original = await page.evaluate(
      async ({ name, account }) => {
        const f = (window as unknown as V8Probe).probe;
        const source = await f.seed(account);
        const db = new f.CatalogDatabase(name);
        db.manifest.hook('creating', (key) => {
          if (key === 'active') {
            db.close();
            throw Error('Interrupted before activation');
          }
        });
        await f.transferV8Profile(db, { ...f.options(), account }).then(
          () => {
            throw Error('Activation unexpectedly succeeded');
          },
          () => {},
        );
        return source;
      },
      { name, account },
    );
    await page.unrouteAll();
    await installCatalogProbe(page, './profile-transfer.ts');
    const result = await page.evaluate(
      async ({ name, account }) => {
        const f = (window as unknown as V8Probe).probe;
        const db = new f.CatalogDatabase(name);
        try {
          if (await db.manifest.get('active'))
            throw Error('Premature activation');
          const staged = await db.sources.count();
          const options = { ...f.options(), account };
          const first = await f.transferV8Profile(db, options);
          const replay = await f.transferV8Profile(db, options);
          return { first, replay, staged };
        } finally {
          db.close();
        }
      },
      { name, account },
    );
    expect(result.staged).toBe(original.library.items.length);
    expect(result.replay).toEqual(result.first);
    await page.unrouteAll();
    await cloud.install(page);
    await expect(saved(page, 'Parent')).toBeVisible();
    await save(page, 'After upgrade');
    await login(page);
    await confirmed(page);
    await cloud.install(other);
    await login(other);
    await confirmed(other);
    await expect(saved(other, 'After upgrade')).toBeVisible();
    await save(other, 'From peer');
    await expect
      .poll(async () => (await cloud.port.head())?.revision, { timeout: 20000 })
      .toBe(2);
    await confirmed(other);
    await page.reload();
    await expect(saved(page, 'From peer')).toBeVisible({ timeout: 20000 });
    await confirmed(page);
    const peer = await inspect(other, false);
    const local = await inspect(page, true);
    await cloud.install(page);
    await expect(saved(page, 'From peer')).toBeVisible();
    expect(local.library).toEqual(peer.library);
    expect(local.purges).toEqual(peer.purges);
    expect(local.ledger?.baseline).toEqual(await cloud.port.head());
    expect(peer.ledger?.baseline).toEqual(await cloud.port.head());
    expect(peer.device.drafts).toEqual([]);
    expect(peer.device.recovery).toEqual([]);
    expect(local.device.drafts).toEqual(original.device.drafts);
    expect(local.device.recovery).toEqual(original.device.recovery);
    expect(local.library.items).toHaveLength(original.library.items.length + 2);
    expect(local.library.items).toEqual(
      expect.arrayContaining(original.library.items),
    );
    expect(local.library.groups).toEqual(original.library.groups);
    expect(local.library.purgedIds).toEqual(original.library.purgedIds);
    if (!('restored' in local)) throw Error('Expected rollback');
    expect(local.old).toEqual(original);
    expect(local.restored.library).toEqual(local.library);
    expect(local.restored.device).toEqual(local.device);
    expect(local.restored.pending.slice(0, original.pending.length)).toEqual(
      original.pending,
    );
    expect(local.restored.pending.at(-1)?.command.kind).toBe('replaceLibrary');
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await other.close();
    cloud.close();
  }
});

test('native saved sign-in can be skipped for one launch without losing the next edit @native-account', async ({
  page,
  baseURL,
}) => {
  test.skip(!nativeAccount, 'Requires the isolated native account frontend.');
  test.setTimeout(60000);
  const cloud = trial(baseURL!);
  try {
    const calls = await cloud.install(page);
    await save(page, 'Before offline launch');
    await login(page);
    const confirmed = page.getByText('Up to date', { exact: true });
    await expect(confirmed).toBeVisible({ timeout: 15000 });
    expect((await cloud.port.head())?.revision).toBe(1);
    const initial = calls();
    await page.evaluate(() => sessionStorage.setItem('delay-resume', 'yes'));
    await page.reload();
    await expect(
      page.getByText(/Scratchtree WebCrypto Master Key/),
    ).toBeVisible();
    await page.waitForFunction(
      () => sessionStorage.getItem('delay-resume') === null,
    );
    await button(page, 'Open local notes').click();
    await expect(saved(page, 'Before offline launch')).toBeVisible();
    await page.evaluate(() =>
      window.dispatchEvent(new Event('release-resume')),
    );
    await save(page, 'While local only');
    await expect(button(page, 'Sign out')).toHaveCount(0);
    expect(calls()).toBe(initial);
    await page.reload();
    await expect(saved(page, 'While local only')).toBeVisible();
    await expect(confirmed).toBeVisible({ timeout: 15000 });
    await expect
      .poll(async () => (await cloud.port.head())?.revision, {
        timeout: 15000,
      })
      .toBe(2);
    expect(
      (await cloud.readShared()).items.map((i) => i.markdown).sort(),
    ).toEqual(['Before offline launch', 'While local only']);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    cloud.close();
  }
});

for (const kind of ['profile', 'cache', 'cache with an unreleased copy'])
  test(`an unclaimed V8 ${kind} blocks editing before the transfer operator starts @native-account`, async ({
    page,
    baseURL,
  }) => {
    const cloud = trial(baseURL!);
    try {
      await installCatalogProbe(page, './profile-transfer.ts');
      const profile = catalogSyncConfig({
        SCRATCHTREE_CATALOG_SYNC: '1',
        SCRATCHTREE_STAGING_DATABASE_URL: issuer,
        SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://catalog.invalid',
      })!;
      const before = await page.evaluate(
        async ({ cache, destination }) => {
          const f = (window as unknown as V8Probe).probe;
          if (destination) {
            await f.seed();
            const db = new f.CatalogDatabase(destination);
            try {
              // Valid transfer companions alone must not authorize an
              // editor beside a signed-out cache. No paired decision exists.
              await f.transferV8Profile(db, f.options());
            } finally {
              db.close();
            }
          }
          const source = cache ?? f.sourceName;
          const request = indexedDB.open(source);
          request.onupgradeneeded = () =>
            request.result.createObjectStore('sentinel');
          await new Promise<void>((resolve, reject) => {
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              request.result.close();
              resolve();
            };
          });
          return (await indexedDB.databases()).map((row) => row.name).sort();
        },
        {
          cache: kind === 'profile' ? null : signedOutCache,
          destination:
            kind === 'cache with an unreleased copy'
              ? 'scratchtree-synthetic-catalog-editor-' + profile.storageId
              : null,
        },
      );
      await page.unrouteAll();
      const calls = await cloud.install(page, true);
      await page.goto('/');
      const held = page.getByText(
        /transfer has not been released for editing/i,
      );
      await expect(held).toBeVisible();
      await button(page, 'Try again').click();
      await expect(held).toBeVisible();
      await expect(button(page, 'Open local notes')).toHaveCount(0);
      await expect(
        page.getByRole('textbox', { name: 'New note Markdown' }),
      ).toHaveCount(0);
      expect(
        await page.evaluate(async () =>
          (await indexedDB.databases())
            .map((row) => row.name)
            .filter((name) => name?.startsWith('scratchtree-'))
            .sort(),
        ),
      ).toEqual(before.filter((name) => name?.startsWith('scratchtree-')));
      expect(calls()).toBe(0);
      expect(cloud.unexpected).toEqual([]);
    } finally {
      cloud.close();
    }
  });
test('a reserved transfer blocks ordinary editor creation across reload and retry @native-account', async ({
  page,
  baseURL,
}) => {
  const profile = catalogSyncConfig({
    SCRATCHTREE_CATALOG_SYNC: '1',
    SCRATCHTREE_STAGING_DATABASE_URL: issuer,
    SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://catalog.invalid',
  })!;
  const name = 'scratchtree-synthetic-catalog-editor-' + profile.storageId;
  await installCatalogProbe(page, './catalog-pilot.ts');
  const station = await page.evaluate((name) => probe.reserve(name), name);
  await page.unrouteAll();
  const cloud = trial(baseURL!);
  const calls = await cloud.install(page, true);
  await page.goto('/');
  const held = page.getByText(/transfer has not been released for editing/i);
  await expect(held).toBeVisible();
  await button(page, 'Try again').click();
  await expect(held).toBeVisible();
  await page.reload();
  await expect(held).toBeVisible();
  await expect(
    page.getByRole('textbox', { name: 'New note Markdown' }),
  ).toHaveCount(0);
  expect(calls()).toBe(0);
  await page.evaluate(async () => {
    for (const worker of await navigator.serviceWorker.getRegistrations())
      await worker.unregister();
  });
  await page.goto('about:blank');
  await page.context().unrouteAll();
  await installCatalogProbe(page, './catalog-pilot.ts');
  expect(
    await page.evaluate((name) => probe.inspectReservation(name), name),
  ).toEqual({ station, active: false, rows: 1 });
  expect(cloud.unexpected).toEqual([]);
});
test('two frozen stations activate through the SDK and reopen in separate compiled editors @native-account', async ({
  page,
  browser,
  baseURL,
}) => {
  const large = process.env.SCRATCHTREE_SCALE_UPGRADE === '1';
  test.setTimeout(large ? 1_200_000 : 120_000);
  const phaseTimeout = (normal: number) => (large ? 90_000 : normal);
  const otherContext = await browser.newContext({ baseURL });
  try {
    const other = await otherContext.newPage();
    let lead = await page.context().newPage();
    let peer = await otherContext.newPage();
    const profile = catalogSyncConfig({
      SCRATCHTREE_CATALOG_SYNC: '1',
      SCRATCHTREE_STAGING_DATABASE_URL: issuer,
      SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://catalog.invalid',
    })!;
    const name = 'scratchtree-synthetic-catalog-editor-' + profile.storageId;
    for (const station of [lead, peer]) {
      await installCatalogProbe(station, './catalog-pilot.ts');
      await station.unrouteAll();
    }
    const source = await lead.evaluate((large) => probe.original(large), large);
    expect(source.library.items).toHaveLength(large ? 19_999 : 3);
    const cloud = trial(baseURL!, source.remote);
    const confirmed = (p: Page) =>
      expect(p.getByText('Up to date', { exact: true })).toBeVisible({
        timeout: phaseTimeout(20000),
      });
    async function snapshot(p: Page) {
      await button(p, 'Sign out').click();
      await expect(button(p, 'Sign in')).toBeVisible({
        timeout: phaseTimeout(15000),
      });
      await p.evaluate(async () => {
        for (const worker of await navigator.serviceWorker.getRegistrations())
          await worker.unregister();
      });
      await p.goto('about:blank');

      await installCatalogProbe(p, './profile-transfer.ts');
      return p.evaluate(
        async ({ name, account }) => {
          const f = (window as unknown as V8Probe).probe;
          return {
            original: await f.readV8(f.sourceName),
            copy: await f.inspectEditor(name, account, false),
          };
        },
        { name, account },
      );
    }
    try {
      await cloud.install(lead, true);
      await cloud.install(peer, true);
      const connect = () =>
        lead.exposeFunction(
          'askPeer',
          (phase: Parameters<Pilot['answer']>[0], challenge: string) =>
            peer.evaluate(
              ({ phase, challenge }) => probe.answer(phase, challenge),
              { phase, challenge },
            ),
        );
      await connect();
      await lead.evaluate((source) => probe.freeze(source, 'A'), source);
      await peer.evaluate((source) => probe.freeze(source, 'B'), source);
      // Observe subsequent operator and ordinary editor pages. The SDK
      // cache must survive sign-out without being opened or deleted.
      const cacheAccess: string[] = [];
      for (const station of [lead, peer]) {
        expect(
          await station.evaluate(
            async (cache) =>
              (await indexedDB.databases()).some(({ name }) => name === cache),
            signedOutCache,
          ),
        ).toBe(true);
        const context = station.context();
        await context.exposeFunction('recordCacheAccess', (action: string) => {
          cacheAccess.push(action);
        });
        function monitorCache(cache: string) {
          for (const key of ['open', 'deleteDatabase'] as const) {
            const method = IDBFactory.prototype[key];
            Object.defineProperty(IDBFactory.prototype, key, {
              configurable: true,
              writable: true,
              value: new Proxy(method, {
                apply(target, receiver, args) {
                  if (args[0] === cache)
                    void (
                      window as unknown as {
                        recordCacheAccess: (action: string) => Promise<void>;
                      }
                    ).recordCacheAccess(key);
                  return Reflect.apply(target, receiver, args);
                },
              }),
            });
          }
        }
        await station.evaluate(monitorCache, signedOutCache);
        await context.addInitScript(monitorCache, signedOutCache);
      }
      const a = await lead.evaluate((name) => probe.prepare(name), name);
      const b = await peer.evaluate((name) => probe.prepare(name), name);
      expect(a.shared).toBe(b.shared);
      expect(a.id).not.toBe(b.id);
      const initialLead = await lead.evaluate(() => probe.initialSnapshot());
      const initialPeer = await peer.evaluate(() => probe.initialSnapshot());
      const pair = { lead: a.id, peer: b.id };
      async function restart(role: 'lead' | 'peer', checkMismatch = false) {
        const old = role === 'lead' ? lead : peer;
        const context = old.context();
        await old.close();
        const fresh = await context.newPage();
        fresh.on('pageerror', (e) => cloud.unexpected.push(e.message));
        await installCatalogProbe(fresh, './catalog-pilot.ts');
        await fresh.unrouteAll();
        if (role === 'lead') {
          lead = fresh;
          await connect();
        } else peer = fresh;
        const reviewed = { name, pair, shared: a.shared };
        if (checkMismatch) {
          cloud.control.deny = true;
          try {
            await expect(
              fresh.evaluate(
                ({ name, pair, shared }) => probe.resume(name, pair, shared),
                reviewed,
              ),
            ).rejects.toThrow('Sync is paused.');
            expect(cloud.control.denied).toBeGreaterThan(0);
          } finally {
            cloud.control.deny = false;
          }
          expect(
            await fresh.evaluate(
              ({ name, pair, shared }) =>
                probe.challengePrivate(name, pair, shared),
              reviewed,
            ),
          ).toBe('The reviewed V8 transfer does not match this catalog.');
          expect(cloud.control.uploadedParts).toBe(0);
          expect(cloud.control.slotAttempts).toBe(0);
          await expect(
            fresh.evaluate(
              ({ name, pair }) => probe.resume(name, pair, 'wrong review'),
              { name, pair },
            ),
          ).rejects.toThrow('The reviewed library changed.');
        }
        const grants = cloud.control.grants;
        await fresh.evaluate(
          ({ name, pair, shared }) => probe.resume(name, pair, shared),
          reviewed,
        );
        expect(cloud.control.grants).toBeGreaterThan(grants);
      }
      await lead.evaluate(({ pair, shared }) => probe.stage(pair, shared), {
        pair,
        shared: b.shared,
      });
      await peer.evaluate(({ pair, shared }) => probe.stage(pair, shared), {
        pair,
        shared: a.shared,
      });
      await restart('lead', true);
      expect(cloud.controls()).toEqual([]);
      await lead.evaluate((shared) => probe.prepareUpload(shared), b.shared);
      expect(cloud.controls()).toEqual(['b1']);
      await restart('lead');
      const seed = await lead.evaluate(
        (shared) => probe.seed(shared),
        b.shared,
      );
      const uploaded = cloud.control.uploadedParts;
      await restart('lead');
      expect(
        await lead.evaluate((shared) => probe.seed(shared), b.shared),
      ).toEqual(seed);
      expect(cloud.control.uploadedParts).toBe(uploaded);
      expect(cloud.control.slotAttempts).toBe(2);
      await lead.evaluate(() => probe.ready());
      await restart('peer');
      await peer.evaluate((seed) => probe.join(seed), seed);
      await restart('peer');
      await peer.evaluate(() => probe.ready());
      await restart('peer');
      expect(cloud.controls()).toEqual(['b1', 'c1']);
      expect(cloud.control.slotAttempts).toBe(3);
      await restart('lead');
      // The second installation discovers a separate recovery profile
      // after staging. No activation may be published while it is present.
      const recovery = signedOutCache + '-recovery';
      await peer.evaluate(
        (name) =>
          new Promise<void>((resolve, reject) => {
            const request = indexedDB.open(name);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              request.result.close();
              resolve();
            };
          }),
        recovery,
      );
      await expect(lead.evaluate(() => probe.activate())).rejects.toThrow(
        /unexpected database/i,
      );
      expect(cloud.controls()).toEqual(['b1', 'c1']);
      await peer.evaluate(
        (name) =>
          new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(name);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve();
          }),
        recovery,
      );
      expect(await lead.evaluate(() => probe.activate())).toEqual(seed);
      expect(cloud.controls()).toEqual(['b1', 'c1', 'a1']);
      await lead.close();
      await page.goto('/');
      await expect(
        page.getByText(/transfer has not been released for editing/i),
      ).toBeVisible();
      await expect(
        page.getByRole('textbox', { name: 'New note Markdown' }),
      ).toHaveCount(0);
      await page.goto('about:blank');
      await restart('lead');
      await lead.evaluate(() => probe.releaseLead());
      await lead.close();
      expect(cloud.controls()).toEqual(['b1', 'c1', 'a1', 'r1']);
      expect(cloud.control.renewedControls).toBe(4);
      expect(cloud.control.slotAttempts).toBe(5);

      await page.goto('/');
      await expect(saved(page, 'Shared before transfer')).toBeVisible({
        timeout: phaseTimeout(5000),
      });
      await login(page);
      await confirmed(page);
      expect(cloud.history()).toHaveLength(1);
      const oldParts = cloud.partKeys();
      expect(oldParts.length).toBeGreaterThan(large ? 1 : 0);
      await save(page, 'Lead after activation 雪');
      await expect
        .poll(async () => (await cloud.port.head())?.revision, {
          timeout: phaseTimeout(20000),
        })
        .toBe(2);
      await confirmed(page);
      // Shared blocks still referenced by revision two must survive.
      const [previous, current] = cloud.history();
      // A new random UUID can change every later block. Require reuse only
      // for a digest that actually survived the insertion.
      const priorSources = new Map(
        previous.head.chunks.map((hash, i) => [hash, previous.sources[i]]),
      );
      for (const [i, hash] of current.head.chunks.entries()) {
        if (priorSources.has(hash))
          expect(current.sources[i]).toBe(priorSources.get(hash));
      }
      const activeKeys = new Set(
        current.sources.map(
          (id, i) => 'p1-' + id + '-' + current.head.chunks[i],
        ),
      );
      expect(oldParts.some((key) => !activeKeys.has(key))).toBe(true);
      await expect
        .poll(() => cloud.partKeys().sort(), { timeout: phaseTimeout(20000) })
        .toEqual([...activeKeys].sort());
      await restart('peer');
      const second = await peer.evaluate(() => probe.finishPeer());
      expect(cloud.control.slotAttempts).toBe(6);
      expect(second.before).toEqual(initialPeer);
      expect(second.after).toEqual(second.before);
      expect(initialLead.device.drafts).not.toEqual(
        second.before.device.drafts,
      );
      await peer.close();
      await other.goto('/');
      await expect(saved(other, 'Shared before transfer')).toBeVisible({
        timeout: phaseTimeout(5000),
      });
      await login(other);
      await confirmed(other);
      await other.reload();
      await expect(saved(other, 'Lead after activation 雪')).toBeVisible({
        timeout: phaseTimeout(20000),
      });
      await confirmed(other);
      const shared = await cloud.readShared();
      const local = await snapshot(page),
        remote = await snapshot(other);
      for (const station of [page, other])
        expect(
          await station.evaluate(
            async (cache) =>
              (await indexedDB.databases()).some(({ name }) => name === cache),
            signedOutCache,
          ),
        ).toBe(true);
      expect(cacheAccess).toEqual([]);
      expect(local.original).toEqual(initialLead);
      expect(remote.original).toEqual(second.before);
      expect(local.copy.device).toEqual(initialLead.device);
      expect(remote.copy.device).toEqual(second.before.device);
      expect(remote.copy.library).toEqual(local.copy.library);
      // Compare every row by ID without a quadratic arrayContaining scan.
      const rows = new Map(shared.items.map((row) => [row.id, row]));
      expect(rows.size).toBe(shared.items.length);
      expect(rows.size).toBe(source.library.items.length + 1);
      expect(local.copy.library.items).toHaveLength(rows.size);
      expect(new Set(local.copy.library.items.map((row) => row.id)).size).toBe(
        rows.size,
      );
      const byId = (items: typeof source.library.items) =>
        items.map(({ id }) => rows.get(id));
      expect(byId(local.copy.library.items)).toEqual(local.copy.library.items);
      expect(byId(source.library.items)).toEqual(source.library.items);
      expect(
        shared.items.some(
          (item) => item.markdown === 'Lead after activation 雪',
        ),
      ).toBe(true);
      expect(shared.purges).toEqual(
        source.remote.purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
      );
      expect(local.copy.library.purgedIds).toEqual(source.library.purgedIds);
      expect(remote.copy.purges).toEqual(local.copy.purges);
      expect(shared.groups).toEqual(source.library.groups);
      expect(local.copy.library.groups).toEqual(shared.groups);
      expect(shared.purges).toEqual(local.copy.purges);
      expect(cloud.control.ready).toBe(0);
      expect(cloud.control.restartRequests).toBe(0);
      expect(cloud.unexpected).toEqual([]);
    } finally {
      await lead.close();
      await peer.close();
      cloud.close();
    }
  } finally {
    await otherContext.close();
  }
});

test('synced Trash waits through sign-out and catches up only with a fresh authorized clock', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(85000);
  const cloud = trial(baseURL!);
  const text = 'A tree in Trash';
  const head = () => cloud.port.head();
  try {
    const calls = await cloud.install(page);
    await save(page, text);
    await login(page);
    await expect
      .poll(async () => (await head())?.revision, { timeout: 15000 })
      .toBe(1);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await saved(page, text).click();
    await page.keyboard.press('Meta+Backspace');
    await expect(saved(page, text)).toHaveCount(0);
    await expect
      .poll(async () => (await head())?.revision, { timeout: 15000 })
      .toBe(2);
    const trashed = await head();
    expect(trashed?.bytes).toBe(text.length);
    await button(page, 'Sign out').click();
    await expect(button(page, 'Sign in')).toBeVisible({ timeout: 12000 });
    const offline = calls();
    cloud.control.serverOffset = 181 * 86_400_000;
    await page.reload();
    await expect(button(page, 'Sign in')).toBeVisible();
    expect(calls()).toBe(offline);
    expect(await head()).toEqual(trashed);
    cloud.control.serverOffset = 179 * 86_400_000;
    await login(page);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    expect(await head()).toEqual(trashed);
    cloud.control.serverOffset = 181 * 86_400_000;
    await page.reload();
    await expect
      .poll(async () => (await head())?.bytes, { timeout: 30000 })
      .toBe(0);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    expect((await head())?.revision).toBe(3);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    cloud.close();
  }
});

for (const denyRetirement of [false, true]) {
  test(
    denyRetirement
      ? 'denied abandoned-part cleanup preserves confirmation and retries later'
      : 'a new save during SDK startup supersedes automatic cleanup before its insert',
    async ({ page, baseURL }) => {
      test.setTimeout(60000);
      const cloud = trial(baseURL!);
      let resume!: () => void;
      const wait = new Promise<void>((resolve) => (resume = resolve));
      try {
        await cloud.install(page);
        await save(page, 'Old deleted text');
        await login(page);
        const confirmed = page.getByText('Up to date', { exact: true });
        await expect(confirmed).toBeVisible({ timeout: 15000 });
        await saved(page, 'Old deleted text').click();
        await page.keyboard.press('Meta+Backspace');
        await expect
          .poll(async () => (await cloud.port.head())?.revision, {
            timeout: 15000,
          })
          .toBe(2);
        const previous = await cloud.port.head();
        const attempts = cloud.control.slotAttempts;
        const originalParts = new Set(cloud.partKeys());
        cloud.control.serverOffset = 181 * 86_400_000;
        cloud.control.beforePublisher = () => wait;
        await page.reload();
        await expect
          .poll(() => !!cloud.control.beforePublisher, { timeout: 12000 })
          .toBe(false);
        const cancelledParts = cloud
          .partKeys()
          .filter((key) => !originalParts.has(key));
        expect(cancelledParts.length).toBeGreaterThan(0);
        await save(page, 'Local checkpoint during cleanup');
        expect(cloud.partKeys()).toEqual(
          expect.arrayContaining(cancelledParts),
        );
        if (denyRetirement) {
          cloud.control.blockedRetirementKeys = new Set(cancelledParts);
          cloud.control.rejectRefresh = true;
        }
        resume();
        await expect
          .poll(async () => (await cloud.port.head())?.revision, {
            timeout: 20000,
          })
          .toBeGreaterThan(2);
        // The first new revision must include the later local save before any
        // re-evaluated cleanup can run. An empty sweep here was stale.
        expect(cloud.history()[2]?.head.bytes).toBe(
          previous!.bytes + 'Local checkpoint during cleanup'.length,
        );
        expect(cloud.control.slotAttempts).toBeGreaterThan(attempts);
        if (denyRetirement) {
          await expect
            .poll(() => cloud.control.retirementRejections)
            .toBeGreaterThan(0);
          await expect(confirmed).toBeVisible({ timeout: 15000 });
          expect(cloud.control.refreshAttempts).toBe(0);
          expect(cloud.partKeys()).toEqual(
            expect.arrayContaining(cancelledParts),
          );
          cloud.control.blockedRetirementKeys.clear();
          await page.reload();
        }
        await expect
          .poll(() =>
            cloud.partKeys().filter((key) => cancelledParts.includes(key)),
          )
          .toEqual([]);
        expect(
          (await cloud.readShared()).items.some(
            ({ markdown }) => markdown === 'Local checkpoint during cleanup',
          ),
        ).toBe(true);
        await expect(confirmed).toBeVisible({ timeout: 15000 });
        expect(cloud.unexpected).toEqual([]);
      } finally {
        resume();
        cloud.close();
      }
    },
  );
}

for (const during of [
  'first check',
  'preparation',
  'publisher startup',
] as const) {
  test(
    'a V8 library at ' + during + ' prevents a second cloud copy',
    async ({ page, baseURL }) => {
      test.setTimeout(45000);
      const cloud = trial(baseURL!);
      try {
        await cloud.install(page);
        await save(page, 'Preserve this source');
        if (during === 'first check') cloud.control.legacy = true;
        else if (during === 'preparation') cloud.control.legacyOnRead = true;
        else
          cloud.control.beforePublisher = async () => {
            cloud.control.legacy = true;
          };
        await login(page);
        await expect(
          page.getByText(/This account uses the earlier sync format/).first(),
        ).toBeVisible({ timeout: 15000 });
        const dialog = page.getByRole('dialog', { name: 'Sign in to sync' });
        await expect(dialog.getByRole('alert')).toContainText(
          'Export backup in the sidebar',
        );
        await dialog
          .getByRole('button', { name: 'Close', exact: true })
          .click();
        const backup = await copy(page);
        expect(backup.toString('utf8')).toContain('Preserve this source');
        expect(cloud.control.legacyChecks).toBeGreaterThan(0);
        if (during !== 'publisher startup')
          expect(cloud.control.uploadedParts).toBe(0);
        expect(cloud.control.slotAttempts).toBe(0);
        expect(await cloud.port.head()).toBeUndefined();
        expect(cloud.control.ready).toBe(0);
        expect(cloud.unexpected).toEqual([]);
        await page.reload();
        await expect(saved(page, 'Preserve this source')).toBeVisible({
          timeout: 12000,
        });
      } finally {
        cloud.close();
      }
    },
  );
}

// Age the actual app's saved records and the mock account clock. The SDK
// credentials and provider retention policy are outside this simulation.
for (const days of [89, 90, 91, 365]) {
  test(
    'a signed-out editor rejoins after ' +
      days +
      ' days without reviving purged notes',
    async ({ page, browser, baseURL }) => {
      test.setTimeout(90000);
      const cloud = trial(baseURL!);
      const peer = await browser.newPage({ baseURL });
      const initial = 'Shared before sign-out';
      const offline = 'Remote purge, offline text 雪';
      const live = 'Retained on the active device';
      const span = days * 86_400_000;
      const now = Date.now();
      const upToDate = (p: Page) =>
        expect(p.getByText('Up to date', { exact: true })).toBeVisible({
          timeout: 15000,
        });
      const download = async (p: Page) =>
        (await copy(p))
          .toString('utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
      const revision = async () => (await cloud.port.head())?.revision;
      try {
        cloud.control.serverAt = now - span;
        await cloud.install(page);
        const calls = await cloud.install(peer);
        // Keep native Date objects for SDK serialization. Only the app's
        // timestamp source is shifted, and reload restores the real clock.
        for (const p of [page, peer])
          await p.evaluate(
            (value) => {
              Date.now = () => value;
            },
            now - span - 1000,
          );
        await save(page, initial);
        await login(page);
        await upToDate(page);
        await page.evaluate((value) => {
          Date.now = () => value;
        }, now - span);
        await saved(page, initial).click();
        await page.keyboard.press('Meta+Backspace');
        await expect.poll(revision, { timeout: 15000 }).toBe(2);
        const [trash] = (await cloud.readShared()).items;
        expect(trash).toMatchObject({
          markdown: initial,
          deletedAt: now - span,
        });
        await login(peer);
        await upToDate(peer);
        await button(peer, 'Sign out').click();
        await expect(button(peer, 'Sign in')).toBeVisible({ timeout: 12000 });
        const detached = calls();
        await button(page, 'Trash').click();
        await saved(page, initial).click();
        await page.keyboard.press('Meta+Backspace');
        await expect.poll(revision, { timeout: 15000 }).toBe(3);
        const [fact] = (await cloud.readShared()).purges;
        expect(fact).toEqual({ id: trash.id, purgedAt: now - span });
        await button(page, 'Root').click();
        await save(page, live);
        await expect.poll(revision, { timeout: 15000 }).toBe(4);
        await peer.reload();
        await button(peer, 'Trash').click();
        await saved(peer, initial).dblclick();
        const edit = peer.getByRole('textbox', { name: 'Edit Markdown' });
        await edit.fill(offline);
        await edit.press('Enter');
        await expect(saved(peer, offline)).toBeVisible();
        expect(calls()).toBe(detached);
        const { uploadedParts, slotAttempts } = cloud.control;
        cloud.control.serverAt = now;
        await login(peer);
        await upToDate(peer);
        await peer.reload();
        await upToDate(peer);
        await page.reload();
        await upToDate(page);
        const accepted = await cloud.readShared();
        expect(accepted.purges).toEqual([fact]);
        expect(accepted.items).toEqual([
          expect.objectContaining({ markdown: live }),
        ]);
        expect(await revision()).toBe(4);
        for (const client of [peer, page]) {
          const rows = await download(client);
          expect(rows.filter((r) => r[0] === 'item')).toEqual([
            ['item', accepted.items[0]],
          ]);
          expect(rows.filter((r) => r[0] === 'purge')).toEqual([
            ['purge', fact.id, fact.purgedAt],
          ]);
          expect(rows.filter((r) => r[0] === 'recovery')).toEqual(
            client === peer
              ? [
                  [
                    'recovery',
                    expect.objectContaining({
                      kind: 'source',
                      itemId: trash.id,
                      markdown: offline,
                    }),
                  ],
                ]
              : [],
          );
        }
        expect(cloud.control).toMatchObject({ uploadedParts, slotAttempts });
        expect(await revision()).toBe(4);
        expect(await cloud.readShared()).toEqual(accepted);
        expect(cloud.unexpected).toEqual([]);
      } finally {
        await peer.close();
        cloud.close();
      }
    },
  );
}

type MigrationProbe = typeof import('../fixtures/cloud-migration');
test('cloud-only migration admits two clean editors without local V8 state @native-account', async ({
  page,
  browser,
  baseURL,
}) => {
  const large = process.env.SCRATCHTREE_SCALE_UPGRADE === '1';
  test.setTimeout(large ? 1_200_000 : 180_000);
  const timeout = large ? 100_000 : 20_000;
  const openOperator = async () => {
    const p = await browser.newPage({ baseURL });
    await installCatalogProbe(p, './cloud-migration.ts');
    await p.unrouteAll();
    return p;
  };
  let operator = await openOperator();
  const source = await operator.evaluate(
    (large) => probe.original(large),
    large,
  );
  const cloud = trial(baseURL!, source.remote);
  const other = await browser.newPage({ baseURL });
  const restart = async () => {
    await operator.close();
    operator = await openOperator();
    await cloud.install(operator, true);
  };
  const confirmed = (p: Page) =>
    expect(p.getByText('Up to date', { exact: true })).toBeVisible({ timeout });
  try {
    await cloud.install(operator, true);
    const backup = await operator.evaluate(
      (source) => probe.personalBackup(source),
      source,
    );
    const archive = await operator.evaluate(
      (backup) => (probe as unknown as MigrationProbe).capture(backup),
      backup,
    );
    // Persist each synthetic export outside the disposable operator profile.
    const persistFixture = async (name: string, text: string) => {
      const path = test.info().outputPath(name + '.json');
      await writeFile(path, text, { flag: 'wx', mode: 0o600 });
      return path;
    };
    const personalPath = await persistFixture('personal', backup);
    const archivePath = await persistFixture('frozen', archive);
    await restart();
    const files = {
      backup: await readFile(personalPath, 'utf8'),
      archive: await readFile(archivePath, 'utf8'),
    };
    await Promise.all([unlink(personalPath), unlink(archivePath)]);
    expect(archive).not.toContain('Private draft');
    expect(archive).not.toContain('Recovery personal');
    const review = await operator.evaluate(
      (files) => (probe as unknown as MigrationProbe).verify(files),
      files,
    );
    expect(review).toMatchObject({
      items: large ? 19999 : 3,
      purges: 1,
      groups: 1,
    });
    expect(cloud.controls()).toEqual([]);
    expect(cloud.partKeys()).toEqual([]);
    const publish = (interrupt?: 'seed' | 'release') =>
      operator.evaluate(
        (input) => (probe as unknown as MigrationProbe).publish(input),
        { ...files, interrupt, review: review.review },
      );
    if (!large) {
      await expect(
        operator.evaluate(
          (input) => (probe as unknown as MigrationProbe).publish(input),
          { ...files, review: '0'.repeat(64) },
        ),
      ).rejects.toThrow(/reviewed migration/);
      const changed = backup.replace(
        'Private draft personal',
        'A different private draft',
      );
      expect(changed).not.toBe(backup);
      await expect(
        operator.evaluate(
          (input) => (probe as unknown as MigrationProbe).publish(input),
          { ...files, backup: changed, review: review.review },
        ),
      ).rejects.toThrow(/reviewed migration/);
      expect(cloud.controls()).toEqual([]);
      expect(cloud.partKeys()).toEqual([]);
    }
    // Simulate storage accepting the first part and dropping the reply.
    cloud.control.losePartReply = true;
    await expect(publish()).rejects.toThrow();
    expect(cloud.controls()).toEqual(['b1']);
    expect(cloud.partKeys()).toHaveLength(1);
    expect(cloud.history()).toHaveLength(0);
    await restart();
    if (!large) {
      await expect(publish('seed')).rejects.toThrow(/Lost seed confirmation/);
      expect(cloud.controls()).toEqual(['b1']);
      expect(cloud.history()).toHaveLength(1);
      await expect(
        operator.evaluate(
          (files) => (probe as unknown as MigrationProbe).verify(files),
          files,
        ),
      ).rejects.toThrow(/Keep the original profiles/);
      const early = await browser.newPage({ baseURL });
      try {
        await cloud.install(early);
        await login(early);
        await expect(
          early.getByText(/This account uses the earlier sync format/).first(),
        ).toBeVisible({ timeout });
        await expect(saved(early, 'Shared before transfer')).toHaveCount(0);
      } finally {
        await early.close();
      }
      await restart();
      // A purge timestamp can change without changing the personal backup.
      cloud.control.beforePublisher = async () => {
        source.remote.purges[0].purgedAt++;
      };
      await expect(publish()).rejects.toThrow();
      expect(source.remote.purges[0].purgedAt).toBe(192);
      expect(cloud.controls()).toEqual(['b1']);
      source.remote.purges[0].purgedAt--;
      await restart();
      await expect(publish('release')).rejects.toThrow(
        /Lost release confirmation/,
      );
      await restart();
    }
    expect(await publish()).toEqual({
      items: review.items,
      revision: 1,
      shared: review.shared,
    });
    expect(cloud.controls()).toEqual(['b1', 'r1']);
    expect(cloud.control.slotAttempts).toBe(3);
    expect(cloud.control.renewedControls).toBe(2);
    expect(cloud.history()).toHaveLength(1);
    expect(cloud.control.uploadedParts).toBe(cloud.partKeys().length);
    if (large) expect(cloud.partKeys().length).toBeGreaterThan(1);
    const first = await cloud.readShared();
    const itemsById = new Map(first.items.map((item) => [item.id, item]));
    expect(itemsById.size).toBe(review.items);
    expect(source.library.items.map((row) => itemsById.get(row.id))).toEqual(
      source.library.items,
    );
    expect(first.groups).toEqual(source.library.groups);
    expect(first.purges).toEqual(
      source.remote.purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
    );
    await operator.close();
    const oldKeys = cloud.partKeys();
    await cloud.install(page);
    await login(page);
    await confirmed(page);
    await expect(saved(page, 'Shared before transfer')).toBeVisible();
    await save(page, 'After fresh installation');
    await expect.poll(() => cloud.history().length, { timeout }).toBe(2);
    await confirmed(page);
    await expect
      .poll(() => oldKeys.some((key) => !cloud.partKeys().includes(key)), {
        timeout,
      })
      .toBe(true);
    await cloud.install(other);
    await login(other);
    await confirmed(other);
    await expect(saved(other, 'After fresh installation')).toBeVisible({
      timeout,
    });
    await expect(saved(other, 'Shared before transfer')).toBeVisible();
    await other.reload();
    await confirmed(other);
    await expect(saved(other, 'After fresh installation')).toBeVisible();
    if (!large) {
      await restart();
      expect(await publish()).toEqual({
        shared: review.shared,
        revision: 2,
        items: review.items + 1,
      });
    }
    expect(cloud.history()).toHaveLength(2);
    expect(cloud.control.slotAttempts).toBe(4);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await operator.close();
    await other.close();
    cloud.close();
  }
});

test('ordinary publication and checks stay bounded during a private checkpoint', async ({
  page,
  baseURL,
}) => {
  const cloud = trial(baseURL!);
  const current = page.getByText('Up to date', { exact: true });
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  const requests: string[] = [];
  let unblock!: () => void;
  const barrier = new Promise<void>((r) => (unblock = r));
  try {
    await cloud.install(page);
    await save(page, 'First synthetic note');
    await login(page);
    await expect(current).toBeVisible({ timeout: 20000 });
    await page.context().route('**/*', async (r) => {
      const req = r.request(),
        url = new URL(req.url());
      if (url.origin !== baseURL && req.method() !== 'OPTIONS') {
        requests.push(url.pathname.split('/')[1]);
        if (requests.length === 2) await barrier;
      }
      await r.fallback();
    });
    await save(page, 'Another note');
    await expect.poll(() => requests.length).toBeGreaterThanOrEqual(2);
    await composer.fill('Private checkpoint');
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const name = (await indexedDB.databases()).find((x) =>
            x.name?.startsWith('scratchtree-synthetic-catalog-editor-'),
          )?.name;
          if (!name) return false;
          return new Promise<boolean>((resolve, reject) => {
            const open = indexedDB.open(name);
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const db = open.result;
              const get = db
                .transaction('drafts')
                .objectStore('drafts')
                .getAll();
              get.onsuccess = () =>
                resolve(
                  get.result.some((x) => x.markdown === 'Private checkpoint'),
                );
              get.onerror = () => reject(get.error);
              db.close();
            };
          });
        }),
      )
      .toBe(true);
    unblock();
    await expect(current).toBeVisible({ timeout: 20000 });
    expect(cloud.history()).toHaveLength(2);
    expect(requests).toHaveLength(4);
    expect(cloud.partKeys()).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      if (i === 2) {
        // Another tab's startup can sweep this closed metadata store.
        await page.evaluate(async () => {
          const cursors = (await indexedDB.databases()).filter(({ name }) =>
            name?.startsWith('scratchtree-catalog-publication-'),
          );
          if (!cursors.length) throw Error('Expected a closed cursor');
          for (const cursor of cursors) {
            const deletion = indexedDB.deleteDatabase(cursor.name!);
            await new Promise<void>((resolve, reject) => {
              deletion.onsuccess = () => resolve();
              deletion.onerror = () => reject(deletion.error);
              deletion.onblocked = () => reject(Error('Cursor still open'));
            });
          }
        });
      }
      const last = page.locator('.sync-confirmation time').first();
      const before = await last.getAttribute('datetime');
      expect(before).toBeTruthy();
      requests.length = 0;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(last).not.toHaveAttribute('datetime', before!, {
        timeout: 15000,
      });
      await expect(current).toBeVisible({ timeout: 15000 });
      expect(requests).toHaveLength(2);
    }
    expect(cloud.control.warmChecks).toBe(1);
    await expect(composer).toHaveText('Private checkpoint');
    const shared = JSON.stringify(await cloud.readShared());
    expect(shared).toContain('Another note');
    expect(shared).not.toContain('Private checkpoint');
    // The first save after eviction starts empty. The following save
    // can use its proof for discovery, but still verifies in a fresh store.
    for (const [index, text] of ['After sweep', 'Another save'].entries()) {
      requests.length = 0;
      await save(page, text);
      await expect
        .poll(() => cloud.history().length, { timeout: 15000 })
        .toBe(3 + index);
      await expect(current).toBeVisible({ timeout: 20000 });
      expect(requests).toHaveLength(4);
    }
    expect(cloud.control.contentPulls).toEqual([
      'fresh',
      'fresh',
      'fresh',
      'fresh',
      'incremental',
      'fresh',
    ]);
    expect(JSON.stringify(await cloud.readShared())).not.toContain(
      'Private checkpoint',
    );
    expect(cloud.unexpected).toEqual([]);
    await button(page, 'Sign out').click();
    await expect(button(page, 'Sign in')).toBeVisible({ timeout: 15000 });
    expect(
      await page.evaluate(async () =>
        (await indexedDB.databases()).some((db) =>
          db.name?.startsWith('scratchtree-catalog-publication-'),
        ),
      ),
    ).toBe(false);
  } finally {
    unblock();
    cloud.close();
  }
});

for (const fault of ['lost-reply', 'corrupt-proof'] as const) {
  test(
    'an ordinary batch requires independent proof after ' + fault,
    async ({ page, baseURL }) => {
      const cloud = trial(baseURL!);
      const current = page.getByText('Up to date', { exact: true });
      try {
        await cloud.install(page);
        await save(page, 'Before batch');
        await login(page);
        await expect(current).toBeVisible({ timeout: 20000 });
        cloud.control.batchFault = fault;
        await save(page, 'After batch');
        await expect(button(page, 'Retry sync')).toBeVisible({
          timeout: 15000,
        });
        expect(cloud.control.batchFault).toBeUndefined();
        expect(cloud.history()).toHaveLength(2);
        await expect(saved(page, 'After batch')).toBeVisible();
        await button(page, 'Retry sync').click();
        await expect(current).toBeVisible({ timeout: 15000 });
        expect(cloud.history()).toHaveLength(2);
        expect(cloud.control.slotAttempts).toBe(2);
        expect(JSON.stringify(await cloud.readShared())).toContain(
          'After batch',
        );
        expect(cloud.unexpected).toEqual([]);
      } finally {
        cloud.close();
      }
    },
  );
}

for (const conflicting of [true, false])
  test(
    'a losing ordinary batch protects the winner during ' +
      (conflicting ? 'competing additions' : 'a separate edit'),
    async ({ page, browser, baseURL }) => {
      test.setTimeout(90000);
      const cloud = trial(baseURL!);
      const peer = await browser.newPage({ baseURL });
      const confirmed = (p: Page) =>
        expect(p.getByText('Up to date', { exact: true })).toBeVisible({
          timeout: 20000,
        });
      try {
        await cloud.install(page);
        await cloud.install(peer);
        await save(page, 'Common base');
        await login(page);
        await confirmed(page);
        await login(peer);
        await confirmed(peer);
        cloud.control.beforeCommit = async () => {
          if (conflicting) await save(peer, 'From peer');
          else {
            await saved(peer, 'Common base').dblclick();
            const editor = peer.getByRole('textbox', { name: 'Edit Markdown' });
            await editor.fill('From peer');
            await editor.press('Enter');
            await expect(saved(peer, 'From peer')).toBeVisible();
          }
          await expect
            .poll(() => cloud.history().length, { timeout: 20000 })
            .toBe(2);
          await confirmed(peer);
        };
        await save(page, 'Local addition');
        if (conflicting) {
          await expect(
            page.getByText(/Notes changed on both devices/),
          ).toBeVisible({ timeout: 20000 });
          await expect(saved(page, 'Local addition')).toBeVisible();
          expect(cloud.history()).toHaveLength(2);
          expect(cloud.partKeys()).toHaveLength(1);
          expect(
            (await cloud.readShared()).items.map((i) => i.markdown).sort(),
          ).toEqual(['Common base', 'From peer']);
          expect(cloud.unexpected).toEqual([]);
          return;
        }
        await expect(saved(page, 'From peer')).toBeVisible({ timeout: 25000 });
        await confirmed(page);
        expect(cloud.control.beforeCommit).toBeUndefined();
        expect(cloud.history()).toHaveLength(3);
        expect(cloud.partKeys()).toHaveLength(1);
        const shared = await cloud.readShared();
        expect(shared.items.map((i) => i.markdown).sort()).toEqual([
          'From peer',
          'Local addition',
        ]);
        expect(cloud.unexpected).toEqual([]);
      } finally {
        await peer.close();
        cloud.close();
      }
    },
  );

test('incoming work waits for live composer input at the adoption permit', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(70000);
  const cloud = trial(baseURL!);
  const peer = await browser.newPage({ baseURL });
  try {
    await page.addInitScript(() => {
      window.Worker = class extends Worker {
        constructor(url: URL | string, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener('message', (event) => {
            if (
              event.data?.kind !== 'ready' ||
              sessionStorage.getItem('permit') !== 'armed'
            )
              return;
            event.stopImmediatePropagation();
            sessionStorage.setItem('permit', 'waiting');
            window.addEventListener(
              'input',
              () => {
                sessionStorage.setItem('permit', 'released');
                queueMicrotask(() =>
                  this.dispatchEvent(
                    new MessageEvent('message', { data: event.data }),
                  ),
                );
              },
              { once: true },
            );
          });
        }
      };
    });
    await cloud.install(page);
    await cloud.install(peer);
    await save(page, 'Base note');
    await login(page);
    const confirmed = (p: Page) =>
      expect(p.getByText('Up to date', { exact: true })).toBeVisible({
        timeout: 18000,
      });
    await confirmed(page);
    await login(peer);
    await confirmed(peer);
    await save(peer, 'Incoming note');
    await confirmed(peer);
    await page.evaluate(() => {
      sessionStorage.setItem('permit', 'armed');
      window.dispatchEvent(new Event('focus'));
    });
    await expect
      .poll(() => page.evaluate(() => sessionStorage.getItem('permit')), {
        timeout: 12000,
      })
      .toBe('waiting');
    const composer = page.getByRole('textbox', { name: 'New note Markdown' });
    await composer.fill('Still editing');
    await expect
      .poll(() => page.evaluate(() => sessionStorage.getItem('permit')))
      .toBe('released');
    const incoming = saved(page, 'Incoming note');
    const retry = button(page, 'Retry sync');
    await expect(incoming.or(retry)).toBeVisible({ timeout: 15000 });
    await expect(retry).toHaveCount(0);
    await confirmed(page);
    await expect(incoming).toBeVisible();
    await expect(composer).toHaveText('Still editing');
    expect(JSON.stringify(await cloud.readShared())).not.toContain(
      'Still editing',
    );
    expect(cloud.history()).toHaveLength(2);
    expect(cloud.unexpected).toEqual([]);
  } finally {
    await peer.close();
    cloud.close();
  }
});
