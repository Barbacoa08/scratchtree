import { getStore } from '@netlify/blobs';
import { afterEach, expect, it, vi } from 'vitest';
import billingHourly from '../../deploy/account/functions/billing-hourly';
import billingReconcile from '../../deploy/account/functions/billing-reconcile';
import { createAccountRuntime, enabled } from '../../deploy/account/runtime';
import { offers } from '../../server/billing/service';
import { seatSites } from '../../server/seats/channel';
import { catalogSlotId } from '../../src/lib/catalog/cloud-head';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { libraryIdForUser } from '../../src/lib/sync/intents';
import {
  liveAccount,
  liveCheckout,
  liveEditor,
} from '../../src/lib/sync/production';
import { createStagingAccount } from '../../src/lib/sync/staging-account';

vi.mock('@netlify/blobs', () => ({ getStore: vi.fn() }));

const account = 'https://catalog-account.example.test';
const editor = 'https://catalog-editor.example.test';
const database = 'https://catalog-test.dexie.cloud';
const subject = 'synthetic-catalog-writer';
const outsider = 'synthetic-ordinary-writer';
const identity = { subject, token: subject };
const start = Date.parse('2026-12-30T12:00:00Z');
const hour = 3_600_000;

function sandbox(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    URL: account,
    SCRATCHTREE_ACCOUNT_ENABLED: 'true',
    SCRATCHTREE_DEXIE_DATABASE_URL: database,
    SCRATCHTREE_ACCOUNT_ORIGINS: editor,
    SCRATCHTREE_SIGNUP_ENABLED: 'true',
    SCRATCHTREE_CATALOG_SETUP: '1',
    SCRATCHTREE_STAGING_SUBJECTS: `another-synthetic-writer, ${subject}`,
    ...overrides,
  };
}

function production(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    URL: liveAccount,
    SCRATCHTREE_BILLING_ENVIRONMENT: 'live',
    SCRATCHTREE_DEXIE_DATABASE_URL: cloudConfiguration.databaseUrl,
    SCRATCHTREE_ACCOUNT_ORIGINS: liveEditor,
    SCRATCHTREE_LIFETIME_SUBJECT: 'synthetic-lifetime-subject',
    ...overrides,
  };
}

async function fixture(settings: NodeJS.ProcessEnv = sandbox()) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const rows = new Map<string, { etag: string; data: unknown }>();
  const blobs = {
    getWithMetadata: vi.fn(async (key: string) =>
      structuredClone(rows.get(key)),
    ),
    setJSON: vi.fn(
      async (
        key: string,
        data: unknown,
        guard: { onlyIfNew?: true; onlyIfMatch?: string },
      ) => {
        const previous = rows.get(key);
        if (
          previous
            ? guard.onlyIfMatch !== previous.etag
            : guard.onlyIfNew !== true
        )
          return { modified: false };
        rows.set(key, {
          etag: String(Number(previous?.etag ?? 0) + 1),
          data: structuredClone(data),
        });
        return { modified: true };
      },
    ),
  };
  vi.mocked(getStore).mockReturnValue(
    blobs as unknown as ReturnType<typeof getStore>,
  );
  const libraryId = await libraryIdForUser(subject);
  const epoch = '20000000-0000-4000-8000-000000000002';
  const library = '10000000-0000-4000-8000-000000000001';
  const proof = {
    libraryId,
    epoch,
    catalog: { version: 1, library, revision: 1 },
  };
  const slot = catalogSlotId(libraryId, 1);
  const slotPath = '/my/catalogSlots/' + slot;
  const legacyPath = '/my/libraries/' + libraryId;
  const databaseOrigin = settings.SCRATCHTREE_DEXIE_DATABASE_URL!;
  const replies = new Map([
    [
      slotPath,
      () =>
        Response.json({
          id: slot,
          realmId: subject,
          sources: [epoch],
          head: {
            account: subject,
            library,
            id: epoch,
            revision: 1,
            base: 0,
            size: 20,
            chunks: ['a'.repeat(64)],
            bytes: 0,
          },
        }),
    ],
  ]);
  let audience = databaseOrigin;
  const provider = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(databaseOrigin);
    const token = new Headers(init?.headers).get('Authorization')?.slice(7);
    expect([subject, outsider]).toContain(token);
    if (url.pathname === '/token/validate')
      return Response.json({
        valid: true,
        claims: {
          sub: token,
          email: `${token}@example.test`,
          iss: 'https://dexie.cloud',
          aud: [new URL(audience).hostname.split('.')[0], audience],
          exp: start / 1000 + 10_800,
          scopes: ['ACCESS_DB'],
        },
      });
    return replies.get(url.pathname)?.() ?? new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', provider);

  function connect(overrides: NodeJS.ProcessEnv = {}) {
    const env = { ...settings, ...overrides };
    const runtime = createAccountRuntime(env);
    const request = vi.fn<typeof fetch>(async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('Origin', env.SCRATCHTREE_ACCOUNT_ORIGINS!);
      return runtime.handle(new Request(input, { ...init, headers }));
    });
    return {
      client: createStagingAccount(env.URL!, request),
      post: (action: string, body: object) =>
        request(env.URL + '/api/account/' + action, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + subject,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
      response: async () => request.mock.results.at(-1)?.value,
      runtime,
    };
  }
  return {
    blobs,
    connect,
    proof,
    recordSlot(revision: number) {
      const id = catalogSlotId(libraryId, revision);
      return {
        id,
        format: 4,
        owner: subject,
        realmId: subject,
        head: {
          account: subject,
          library,
          id: epoch,
          revision,
          base: revision - 1,
          size: 20,
          bytes: 0,
          digest: 'a'.repeat(64),
        },
      };
    },
    replies,
    slotPath,
    legacyPath,
    setAudience: (value: string) => {
      audience = value;
    },
    reads: () =>
      provider.mock.calls.map(([input]) => new URL(String(input)).pathname),
    clearReads: () => provider.mockClear(),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(getStore).mockReset();
});

it('opens and restarts setup, retries a temporary proof failure, and issues one trial through the account client', async () => {
  const f = await fixture();
  const { client, response } = f.connect();
  const slot = f.replies.get(f.slotPath)!;
  expect(await client.status(identity)).toMatchObject({
    state: 'setup',
    setupEndsAt: new Date(start + hour).toISOString(),
  });
  vi.setSystemTime(start + hour);
  expect(await client.status(identity)).toMatchObject({ state: 'expired' });
  expect(await client.resumeSetup(identity)).toMatchObject({
    state: 'setup',
    setupEndsAt: new Date(start + 2 * hour).toISOString(),
  });
  f.replies.set(f.slotPath, () => new Response(null, { status: 503 }));
  await expect(client.ready(identity, f.proof)).rejects.toThrow('Try again');
  expect((await response())?.status).toBe(503);
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(2);

  f.replies.set(f.slotPath, slot);
  expect(await client.ready(identity, f.proof)).toMatchObject({
    state: 'trial',
    canCheckout: false,
    trialTerm: '14-days',
    trialEndsAt: new Date(start + hour + 14 * 24 * hour).toISOString(),
    version: 3,
  });
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(3);
  f.clearReads();
  expect(await client.ready(identity, f.proof)).toMatchObject({
    state: 'trial',
    version: 3,
  });
  expect(f.reads()).toEqual(['/token/validate']);
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(3);
});

it('ignores an inherited lifetime subject even when the subject is listed for Catalog setup', async () => {
  const f = await fixture(sandbox({ SCRATCHTREE_LIFETIME_SUBJECT: subject }));
  const closed = f.connect({ SCRATCHTREE_SIGNUP_ENABLED: 'false' });
  await expect(closed.client.status(identity)).rejects.toThrow(
    'Could not check sync access',
  );
  expect((await closed.response())?.status).toBe(403);
  expect(f.blobs.setJSON).not.toHaveBeenCalled();

  const { client } = f.connect();
  expect(await client.status(identity)).toMatchObject({ state: 'setup' });
  expect(await client.ready(identity, f.proof)).toMatchObject({
    state: 'trial',
    trialTerm: '14-days',
    trialEndsAt: new Date(start + 14 * 24 * hour).toISOString(),
  });
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(2);
  for (const [, record] of f.blobs.setJSON.mock.calls)
    expect(record).toMatchObject({ lifetime: false });
});

it('preserves the configured lifetime grant in ordinary Sandbox', async () => {
  const f = await fixture(
    sandbox({
      SCRATCHTREE_CATALOG_SETUP: undefined,
      SCRATCHTREE_SIGNUP_ENABLED: 'false',
      SCRATCHTREE_LIFETIME_SUBJECT: subject,
    }),
  );
  const { client } = f.connect();
  expect(await client.status(identity)).toMatchObject({
    state: 'lifetime',
    accessUntil: null,
  });
  expect(f.blobs.setJSON.mock.calls[0]?.[1]).toMatchObject({ lifetime: true });
});

it('keeps billing and reminder effects out of account requests with inherited provider settings', async () => {
  const settings = sandbox({
    SCRATCHTREE_CHECKOUT_ENABLED: 'true',
    SCRATCHTREE_PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_fixture',
    SCRATCHTREE_PADDLE_SANDBOX_WEBHOOK_SECRET: 'synthetic-webhook-secret',
    SCRATCHTREE_PADDLE_SANDBOX_CLIENT_TOKEN: 'test_fixture',
    SCRATCHTREE_PADDLE_SANDBOX_PRODUCT_ID: 'pro_' + '1'.repeat(26),
    SCRATCHTREE_PADDLE_CHECKOUT_URL: account + '/payments/',
    SCRATCHTREE_REMINDER_TEST_SUBJECT: subject,
    SCRATCHTREE_REMINDER_TEST_KIND: 'renewal-failed',
    SCRATCHTREE_REMINDER_RESEND_KEY: 're_synthetic_fixture',
  });
  Object.keys(offers).forEach((offer, index) => {
    const name = offer.toUpperCase().replace('-', '_');
    settings[`SCRATCHTREE_PADDLE_${name}_PRICE_ID`] =
      'pri_' + String(index + 1).repeat(26);
  });
  const f = await fixture(settings);
  const { client, response, runtime } = f.connect();
  const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await client.status(identity, true)).toMatchObject({
    state: 'setup',
    canCheckout: false,
    canManage: false,
    canSubscribeEarly: false,
  });
  expect(f.blobs.setJSON.mock.calls[0]?.[1]).toMatchObject({
    reminderEmail: undefined,
  });
  await expect(client.checkout(identity, 'standard-monthly')).rejects.toThrow(
    'Could not open payments',
  );
  expect((await response())?.status).toBe(503);
  expect(diagnostic).toHaveBeenCalledWith('Scratchtree billing', {
    stage: 'checkout-configuration',
    reason: 'selling-disabled',
  });
  const webhook = new Request(account + '/api/account/webhook', {
    method: 'POST',
  });
  expect((await runtime.handle(webhook)).status).toBe(503);
  expect(runtime.payment).toBeUndefined();
  expect(f.reads()).toEqual(['/token/validate', '/token/validate']);
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(1);

  const ordinary = f.connect({ SCRATCHTREE_CATALOG_SETUP: undefined });
  expect(ordinary.runtime.payment).toBeDefined();
  await ordinary.client.status(identity);
  expect(f.blobs.setJSON.mock.calls[1]?.[1]).toMatchObject({
    reminderEmail: `${subject}@example.test`,
  });
});

it('rejects an unlisted authenticated subject even when it already has a trial', async () => {
  const f = await fixture();
  const unlisted = { subject: outsider, token: outsider };
  const libraryId = await libraryIdForUser(outsider);
  const path = '/my/libraries/' + libraryId;
  f.replies.set(path, () =>
    Response.json({
      id: libraryId,
      epoch: f.proof.epoch,
      owner: outsider,
      realmId: outsider,
    }),
  );
  const ordinary = f.connect({
    SCRATCHTREE_CATALOG_SETUP: undefined,
    SCRATCHTREE_STAGING_SUBJECTS: undefined,
  }).client;
  await ordinary.status(unlisted);
  expect(
    await ordinary.ready(unlisted, { libraryId, epoch: f.proof.epoch }),
  ).toMatchObject({ state: 'trial' });

  const { client, response } = f.connect();
  f.clearReads();
  f.blobs.getWithMetadata.mockClear();
  for (const attempt of [
    () => client.status(unlisted),
    () => client.resumeSetup(unlisted),
    () => client.ready(unlisted, { ...f.proof, libraryId }),
  ]) {
    await expect(attempt()).rejects.toThrow('Your sign-in expired');
    expect((await response())?.status).toBe(401);
  }
  expect(f.reads()).toEqual(Array(3).fill('/token/validate'));
  expect(f.blobs.getWithMetadata).not.toHaveBeenCalled();
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(2);
});

it('blocks both tagged and untagged readiness when a V8 pointer exists in Catalog setup', async () => {
  const f = await fixture();
  const { client, response } = f.connect();
  await client.status(identity);
  const { libraryId, epoch } = f.proof;
  f.replies.set(f.legacyPath, () =>
    Response.json({ id: libraryId, epoch, owner: subject, realmId: subject }),
  );
  f.clearReads();
  await expect(client.ready(identity, f.proof)).rejects.toThrow(
    'Could not check sync access',
  );
  expect((await response())?.status).toBe(409);
  expect(f.reads()).toEqual(['/token/validate', f.legacyPath]);
  f.clearReads();
  await expect(client.ready(identity, { libraryId, epoch })).rejects.toThrow(
    'Could not check sync access',
  );
  expect((await response())?.status).toBe(409);
  expect(f.reads()).toEqual(['/token/validate']);
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(1);
});

it('rejects a production Dexie audience even for a listed subject', async () => {
  const f = await fixture();
  const { client, response } = f.connect();
  f.setAudience(cloudConfiguration.databaseUrl);
  await expect(client.status(identity)).rejects.toThrow('Your sign-in expired');
  expect((await response())?.status).toBe(401);
  expect(f.reads()).toEqual(['/token/validate']);
  expect(f.blobs.getWithMetadata).not.toHaveBeenCalled();
  expect(f.blobs.setJSON).not.toHaveBeenCalled();
});

it.each([undefined, 'true'])(
  'preserves ordinary Sandbox proofs with the flag set to %s',
  async (flag) => {
    const f = await fixture(sandbox({ SCRATCHTREE_CATALOG_SETUP: flag }));
    const { client, response } = f.connect();
    await client.status(identity);
    f.clearReads();
    await expect(client.ready(identity, f.proof)).rejects.toThrow(
      'Could not check sync access',
    );
    expect((await response())?.status).toBe(400);
    expect(f.reads()).toEqual(['/token/validate']);
    const { libraryId, epoch } = f.proof;
    f.replies.set(f.legacyPath, () =>
      Response.json({ id: libraryId, epoch, owner: subject, realmId: subject }),
    );
    expect(await client.ready(identity, { libraryId, epoch })).toMatchObject({
      state: 'trial',
    });
  },
);

it.each([
  { SCRATCHTREE_STAGING_SUBJECTS: ' , ' },
  { SCRATCHTREE_DEXIE_DATABASE_URL: cloudConfiguration.databaseUrl },
  { URL: undefined },
  { URL: 'http://catalog-account.example.test' },
  { URL: liveAccount + '/' },
  { URL: new URL(cloudConfiguration.accountCheckUrl).origin },
  { URL: seatSites.sandbox.billing },
  { URL: database },
  { SCRATCHTREE_ACCOUNT_ORIGINS: '' },
  { SCRATCHTREE_ACCOUNT_ORIGINS: liveEditor },
])(
  'rejects an unsafe Catalog test configuration before opening Blobs %j',
  (override) => {
    expect(() => createAccountRuntime(sandbox(override))).toThrow();
    expect(getStore).not.toHaveBeenCalled();
  },
);

it('requires the exact published Sandbox site for Catalog setup', () => {
  const env = sandbox();
  const deploy = { context: 'production', published: true };
  expect(enabled({ deploy, site: { url: account } }, env)).toBe(true);
  expect(enabled({ deploy, site: { url: editor } }, env)).toBe(false);
  expect(
    enabled(
      { deploy, site: { url: account } },
      { ...env, SCRATCHTREE_ACCOUNT_ENABLED: 'false' },
    ),
  ).toBe(false);
});

it.each([undefined, 'sandbox'])(
  'skips both billing functions during Catalog setup with environment %s',
  async (environment) => {
    const secret = 'synthetic-worker-secret'.repeat(2);
    const env = sandbox({
      SCRATCHTREE_BILLING_ENVIRONMENT: environment,
      SCRATCHTREE_BILLING_WORKER_SECRET: secret,
      SCRATCHTREE_PADDLE_CHECKOUT_URL: account + '/payments/',
    });
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const send = vi.fn(async () => new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', send);
    const context = {
      deploy: { context: 'production', published: true },
      site: { url: account },
    };
    const request = new Request(account, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}` },
    });

    expect((await billingHourly(request, context)).status).toBe(204);
    vi.stubEnv('SCRATCHTREE_PADDLE_CHECKOUT_URL', editor + '/payments/');
    await expect
      .soft(billingHourly(request, context))
      .resolves.toHaveProperty('status', 204);
    await expect
      .soft(billingReconcile(request, context))
      .resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(getStore).not.toHaveBeenCalled();
  },
);

it.each([
  { environment: 'sandbox', flag: 'true', host: account },
  { environment: 'live', flag: '1', host: liveAccount },
])(
  'preserves $environment hourly billing with the Catalog flag set to $flag',
  async ({ environment, flag, host }) => {
    const secret = 'synthetic-worker-secret'.repeat(2);
    const env = sandbox({
      URL: host,
      SCRATCHTREE_BILLING_ENVIRONMENT: environment,
      SCRATCHTREE_BILLING_WORKER_SECRET: secret,
      SCRATCHTREE_CATALOG_SETUP: flag,
      SCRATCHTREE_LIVE_CATALOG_READY: '1',
      SCRATCHTREE_PADDLE_CHECKOUT_URL: host + '/payments/',
    });
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const send = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 202 }),
    );
    vi.stubGlobal('fetch', send);
    const context = {
      deploy: { context: 'production', published: true },
      site: { url: host },
    };

    expect((await billingHourly(new Request(host), context)).status).toBe(204);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      new URL('/.netlify/functions/billing-reconcile', host),
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}` },
      }),
    );
  },
);

const catalogStatus = { syncFormat: 'catalog-v1' };
const recordsStatus = { syncFormat: 'catalog-v2' };

it.each([undefined, 'true'])(
  'serves only V8 sync grants before the explicit live switch (flag %s)',
  async (flag) => {
    const f = await fixture(
      production({
        SCRATCHTREE_CATALOG_SETUP: '1',
        SCRATCHTREE_LIVE_CATALOG_READY: flag,
      }),
    );
    const { client, post, response } = f.connect();
    expect((await post('status', catalogStatus)).status).toBe(409);
    expect((await post('status', recordsStatus)).status).toBe(409);
    expect(f.blobs.getWithMetadata).not.toHaveBeenCalled();
    expect(f.blobs.setJSON).not.toHaveBeenCalled();
    const v8Status = await (await post('status', {})).json();
    expect(v8Status).toMatchObject({ state: 'setup' });
    expect(v8Status).not.toHaveProperty('syncFormat');
    expect((await post('setup', catalogStatus)).status).toBe(409);
    expect(await client.resumeSetup(identity)).toMatchObject({
      state: 'setup',
    });
    f.clearReads();
    await expect(client.ready(identity, f.proof)).rejects.toThrow(
      'Could not check sync access',
    );
    expect((await response())?.status).toBe(400);
    expect(f.reads()).toEqual(['/token/validate']);
    const v8 = { libraryId: f.proof.libraryId, epoch: 'v8-epoch' };
    f.replies.set(f.legacyPath, () =>
      Response.json({
        id: v8.libraryId,
        epoch: v8.epoch,
        owner: subject,
        realmId: subject,
      }),
    );
    expect(f.blobs.setJSON).toHaveBeenCalledTimes(1);
    expect(await client.ready(identity, v8)).toMatchObject({ state: 'trial' });
  },
);

it('activates one live Catalog trial with the existing checkout, billing, and seat features', async () => {
  const settings = production({
    SCRATCHTREE_LIVE_CATALOG_READY: '1',
    SCRATCHTREE_RECORD_SYNC: 'true',
    SCRATCHTREE_PADDLE_LIVE_API_KEY: 'pdl_live_apikey_fixture',
    SCRATCHTREE_PADDLE_LIVE_WEBHOOK_SECRET: 'synthetic-webhook-secret',
    SCRATCHTREE_PADDLE_LIVE_CLIENT_TOKEN: 'live_' + '1'.repeat(27),
    SCRATCHTREE_PADDLE_LIVE_PRODUCT_ID: 'pro_' + '1'.repeat(26),
    SCRATCHTREE_PADDLE_CHECKOUT_URL: liveCheckout,
    SCRATCHTREE_SEAT_SECRET: 'a'.repeat(64),
  });
  Object.keys(offers).forEach((offer, index) => {
    const name = offer.toUpperCase().replace('-', '_');
    settings[`SCRATCHTREE_PADDLE_LIVE_${name}_PRICE_ID`] =
      'pri_' + String(index + 1).repeat(26);
    settings[`SCRATCHTREE_PADDLE_LIVE_${name}_TRIAL_PRICE_ID`] =
      'pri_' + String(index + 5).repeat(26);
  });
  const f = await fixture(settings);
  const { client, post, runtime } = f.connect();
  expect(await (await post('status', catalogStatus)).json()).toMatchObject({
    syncFormat: 'catalog-v1',
    state: 'setup',
  });
  f.clearReads();
  const first = await client.ready(identity, f.proof);
  expect(first).toMatchObject({
    state: 'trial',
    canSubscribeEarly: true,
    trialTerm: '14-days',
    trialEndsAt: new Date(start + 14 * 24 * hour).toISOString(),
  });
  expect(f.reads()).toEqual([
    '/token/validate',
    f.legacyPath,
    f.slotPath,
    '/my/catalogSlots/' + catalogSlotId(f.proof.libraryId, 2),
  ]);
  expect(getStore).toHaveBeenCalledWith({
    name: 'scratchtree-live-accounts-v1',
    consistency: 'strong',
  });
  expect(runtime.payment).toBeDefined();
  expect(runtime.reconcile).toBeDefined();
  expect(runtime.seatPlan).toBeDefined();

  vi.setSystemTime(start + hour);
  expect(await client.ready(identity, f.proof)).toMatchObject({
    version: first.version,
    trialEndsAt: first.trialEndsAt,
  });
  const refresh = await post('status', {
    ...catalogStatus,
    refreshSubscription: true,
  });
  expect(refresh.status).toBe(200);
  expect(await refresh.json()).toMatchObject({
    syncFormat: 'catalog-v1',
    state: 'trial',
    trialEndsAt: first.trialEndsAt,
  });
  const rolledBack = f.connect({ SCRATCHTREE_LIVE_CATALOG_READY: undefined });
  expect(await rolledBack.client.status(identity)).toMatchObject({
    version: first.version,
    trialEndsAt: first.trialEndsAt,
    canSubscribeEarly: true,
  });
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(2);
});

it('blocks both readiness formats when a V8 pointer remains after switching to Catalog', async () => {
  const f = await fixture(production({ SCRATCHTREE_LIVE_CATALOG_READY: '1' }));
  const { client, post, response } = f.connect();
  expect((await post('status', catalogStatus)).status).toBe(200);
  const v8 = { libraryId: f.proof.libraryId, epoch: 'v8-epoch' };
  f.replies.set(f.legacyPath, () =>
    Response.json({
      id: v8.libraryId,
      epoch: v8.epoch,
      owner: subject,
      realmId: subject,
    }),
  );
  f.clearReads();
  await expect(client.ready(identity, f.proof)).rejects.toThrow();
  expect((await response())?.status).toBe(409);
  expect(f.reads()).toEqual(['/token/validate', f.legacyPath]);
  f.clearReads();
  expect((await post('ready', v8)).status).toBe(409);
  expect(f.reads()).toEqual(['/token/validate']);
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(1);
});

it('blocks a late V8 client before it can load an existing live trial grant', async () => {
  const f = await fixture(production({ SCRATCHTREE_LIVE_CATALOG_READY: '1' }));
  const { client, post } = f.connect();
  expect((await post('status', catalogStatus)).status).toBe(200);
  expect(await client.ready(identity, f.proof)).toMatchObject({
    state: 'trial',
  });
  f.clearReads();
  f.blobs.getWithMetadata.mockClear();
  for (const [route, body] of [
    ['status', {}],
    ['status', { refreshSubscription: true }],
    ['status', { syncFormat: 'v8' }],
    ['setup', {}],
    ['ready', { libraryId: f.proof.libraryId, epoch: f.proof.epoch }],
  ] as const)
    expect((await post(route, body)).status).toBe(409);
  expect(f.reads()).toEqual(Array(5).fill('/token/validate'));
  expect(f.blobs.getWithMetadata).not.toHaveBeenCalled();
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(2);
});

it('restarts expired live Catalog setup only for the negotiated sync format', async () => {
  const f = await fixture(production({ SCRATCHTREE_LIVE_CATALOG_READY: '1' }));
  const { post } = f.connect();
  expect((await post('status', catalogStatus)).status).toBe(200);
  vi.setSystemTime(start + hour);
  expect((await post('setup', {})).status).toBe(409);
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(1);
  const restarted = await post('setup', catalogStatus);
  expect(restarted.status).toBe(200);
  expect(await restarted.json()).toMatchObject({
    state: 'setup',
    syncFormat: 'catalog-v1',
    setupEndsAt: new Date(start + 2 * hour).toISOString(),
  });
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(2);
});

it('does not grant the live readiness capability to a Sandbox runtime', async () => {
  const f = await fixture(
    sandbox({
      SCRATCHTREE_CATALOG_SETUP: undefined,
      SCRATCHTREE_LIVE_CATALOG_READY: '1',
    }),
  );
  const { client, response } = f.connect();
  await client.status(identity);
  await expect(client.ready(identity, f.proof)).rejects.toThrow();
  expect((await response())?.status).toBe(400);
});

it('only allows live readiness at the published production account site and issuer', () => {
  const env = production({ SCRATCHTREE_LIVE_CATALOG_READY: '1' });
  const deploy = { context: 'production', published: true };
  expect(enabled({ deploy, site: { url: liveAccount } }, env)).toBe(true);
  expect(enabled({ deploy, site: { url: account } }, env)).toBe(false);
  expect(
    enabled(
      { deploy: { ...deploy, published: false }, site: { url: liveAccount } },
      env,
    ),
  ).toBe(false);
  expect(() =>
    createAccountRuntime({ ...env, SCRATCHTREE_DEXIE_DATABASE_URL: database }),
  ).toThrow('Dexie configuration is unavailable.');
  expect(getStore).not.toHaveBeenCalled();
});

it.each([production, sandbox])(
  'negotiates record grants and rejects earlier clients before account lookup',
  async (settings) => {
    const f = await fixture(settings({ SCRATCHTREE_RECORD_SYNC: '1' }));
    const { post } = f.connect();
    for (const route of ['status', 'setup'])
      for (const body of [{}, catalogStatus])
        expect((await post(route, body)).status).toBe(409);
    expect(f.blobs.getWithMetadata).not.toHaveBeenCalled();
    expect(f.blobs.setJSON).not.toHaveBeenCalled();

    expect(await (await post('status', recordsStatus)).json()).toMatchObject({
      state: 'setup',
      ...recordsStatus,
    });
    vi.setSystemTime(start + hour);
    expect(await (await post('setup', recordsStatus)).json()).toMatchObject({
      state: 'setup',
      ...recordsStatus,
      setupEndsAt: new Date(start + 2 * hour).toISOString(),
    });
  },
);

it('requires the isolated Sandbox setup gates before enabling records there', () => {
  expect(() =>
    createAccountRuntime(
      sandbox({
        SCRATCHTREE_CATALOG_SETUP: undefined,
        SCRATCHTREE_RECORD_SYNC: '1',
      }),
    ),
  ).toThrow();
  expect(getStore).not.toHaveBeenCalled();
});

it.each([1, 2])(
  'starts one trial for a current format 4 receipt at revision %s',
  async (revision) => {
    const f = await fixture(production({ SCRATCHTREE_RECORD_SYNC: '1' }));
    const { post } = f.connect();
    expect((await post('status', recordsStatus)).status).toBe(200);
    const slot = f.recordSlot(revision);
    const tip = `n2-${slot.head.library}-tip`;
    const nextSlot = f.recordSlot(revision + 1);
    const proof = {
      ...f.proof,
      catalog: { ...f.proof.catalog, version: 2, revision },
    };
    f.replies.set('/my/catalogSlots/' + slot.id, () => Response.json(slot));
    f.replies.set('/my/catalogParts/' + tip, () =>
      Response.json({ id: tip, publication: slot.head.id, realmId: subject }),
    );
    f.replies.set('/my/catalogSlots/' + nextSlot.id, () =>
      Response.json({
        ...nextSlot,
        head: { ...nextSlot.head, id: crypto.randomUUID() },
      }),
    );
    expect((await post('ready', proof)).status).toBe(409);
    f.replies.delete('/my/catalogSlots/' + nextSlot.id);

    f.clearReads();
    const first = await post('ready', proof);
    expect(first.status).toBe(200);
    const grant = await first.json();
    expect(grant).toMatchObject({
      ...recordsStatus,
      state: 'trial',
      trialEndsAt: new Date(start + 14 * 24 * hour).toISOString(),
    });
    expect(f.reads()).toContain('/my/catalogSlots/' + nextSlot.id);
    expect(f.reads()).toContain('/my/catalogSlots/' + slot.id);
    expect(f.reads()).toContain('/my/catalogParts/' + tip);
    expect(f.reads()).toContain(f.legacyPath);

    vi.setSystemTime(start + hour);
    const replay = await post('ready', proof);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({
      ...grant,
      serverTime: new Date(start + hour).toISOString(),
    });
    expect((await post('ready', f.proof)).status).toBe(409);
    expect(f.blobs.setJSON).toHaveBeenCalledTimes(2);
  },
);

it('requires authenticated exact format 4 receipt and marker, with no V8 pointer', async () => {
  const f = await fixture(production({ SCRATCHTREE_RECORD_SYNC: '1' }));
  const { post } = f.connect();
  expect((await post('status', recordsStatus)).status).toBe(200);
  const proof = { ...f.proof, catalog: { ...f.proof.catalog, version: 2 } };
  f.blobs.getWithMetadata.mockClear();
  expect((await post('ready', f.proof)).status).toBe(409);
  expect(
    (await post('ready', { libraryId: proof.libraryId, epoch: proof.epoch }))
      .status,
  ).toBe(409);
  expect(f.blobs.getWithMetadata).not.toHaveBeenCalled();
  expect((await post('ready', proof)).status).toBe(409); // Block receipt.

  const slot = f.recordSlot(1);
  const tip = `n2-${slot.head.library}-tip`;
  const markerPath = '/my/catalogParts/' + tip;
  const marker = { id: tip, publication: slot.head.id, realmId: subject };
  f.replies.set(markerPath, () => Response.json(marker));
  for (const bad of [
    { ...slot, format: 3 },
    { ...slot, owner: outsider },
    { ...slot, realmId: outsider },
    { ...slot, head: { ...slot.head, base: 1 } },
    { ...slot, head: { ...slot.head, digest: 'not-a-digest' } },
    { ...slot, head: { ...slot.head, library: crypto.randomUUID() } },
    { ...slot, head: { ...slot.head, id: crypto.randomUUID() } },
    { ...slot, head: { ...slot.head, account: outsider } },
  ]) {
    f.replies.set(f.slotPath, () => Response.json(bad));
    expect((await post('ready', proof)).status).toBe(409);
  }

  f.replies.set(f.slotPath, () => Response.json(slot));
  f.replies.delete(markerPath);
  expect((await post('ready', proof)).status).toBe(409);
  for (const bad of [
    { ...marker, id: 'other-marker' },
    { ...marker, realmId: outsider },
    { ...marker, owner: outsider },
    { ...marker, publication: crypto.randomUUID() },
    { ...marker, data: 'unexpected' },
  ]) {
    f.replies.set(markerPath, () => Response.json(bad));
    expect((await post('ready', proof)).status).toBe(409);
  }

  f.replies.set(markerPath, () => new Response(null, { status: 503 }));
  expect((await post('ready', proof)).status).toBe(503);
  f.replies.set(markerPath, () => Response.json(marker));
  f.replies.set(f.legacyPath, () => Response.json({ id: proof.libraryId }));
  expect((await post('ready', proof)).status).toBe(409);
  f.replies.delete(f.legacyPath);

  // A writer can advance after discovery, while the marker read is in flight.
  const successor = f.recordSlot(2);
  f.replies.set(markerPath, () => {
    f.replies.set('/my/catalogSlots/' + successor.id, () =>
      Response.json(successor),
    );
    return Response.json(marker);
  });
  expect((await post('ready', proof)).status).toBe(409);
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(1);
});

it('carries the lifetime grant into record mode without testing the retained V8 pointer', async () => {
  const f = await fixture(
    production({
      SCRATCHTREE_LIVE_CATALOG_READY: '1',
      SCRATCHTREE_LIFETIME_SUBJECT: subject,
    }),
  );
  const { post: before } = f.connect();
  const previous = await (await before('status', catalogStatus)).json();
  expect(previous).toMatchObject({ state: 'lifetime', ...catalogStatus });
  f.replies.set(f.legacyPath, () =>
    Response.json({ id: f.proof.libraryId, realmId: subject }),
  );
  f.clearReads();
  const { post } = f.connect({ SCRATCHTREE_RECORD_SYNC: '1' });
  const current = await (await post('status', recordsStatus)).json();
  expect(current).toEqual({ ...previous, ...recordsStatus });
  expect(f.reads()).toEqual(['/token/validate']);
  expect(f.blobs.setJSON).toHaveBeenCalledTimes(1);
});
