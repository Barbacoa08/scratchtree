import { expect, it, vi } from 'vitest';
import { createAccountRuntime, enabled } from '../../deploy/account/runtime';
import { offers } from '../../server/billing/service';
import { getStore } from '@netlify/blobs';
vi.mock('@netlify/blobs', () => ({ getStore: vi.fn(() => ({})) }));
const host = 'https://scratchtree-sync-account.netlify.app';
const origin = 'https://app.scratchtree.barbajoe.tech';
const payment = 'https://scratchtree.barbajoe.tech/payments/';
const id = (prefix: string, n: number) => prefix + '_' + String(n).repeat(26);
function live() {
  const env: NodeJS.ProcessEnv = {
    URL: host,
    SCRATCHTREE_BILLING_ENVIRONMENT: 'live',
    SCRATCHTREE_DEXIE_DATABASE_URL: 'https://z9hvfxrwq.dexie.cloud',
    SCRATCHTREE_LIFETIME_SUBJECT: 'alpha@example.invalid',
    SCRATCHTREE_ACCOUNT_ORIGINS: origin + ',tauri://localhost',
    SCRATCHTREE_PADDLE_LIVE_API_KEY: 'pdl_live_apikey_fixture',
    SCRATCHTREE_PADDLE_LIVE_WEBHOOK_SECRET: 'fixture',
    SCRATCHTREE_PADDLE_LIVE_CLIENT_TOKEN: 'live_' + 'a'.repeat(27),
    SCRATCHTREE_PADDLE_LIVE_PRODUCT_ID: id('pro', 1),
    SCRATCHTREE_PADDLE_CHECKOUT_URL: payment,
  };
  Object.keys(offers).forEach((name, i) => {
    const key =
      'SCRATCHTREE_PADDLE_LIVE_' + name.toUpperCase().replace('-', '_');
    env[key + '_PRICE_ID'] = id('pri', i + 1);
    env[key + '_TRIAL_PRICE_ID'] = id('pri', i + 5);
  });
  return env;
}
it('confines live access to the isolated published deployment', () => {
  const env = live();
  const ctx = {
    deploy: { context: 'production', published: true },
    site: { url: host },
  };
  expect(enabled(ctx, env)).toBe(true);
  expect(
    enabled({ ...ctx, site: { url: 'https://other.example.invalid' } }, env),
  ).toBe(false);
  expect(
    enabled(
      { ...ctx, deploy: { context: 'deploy-preview', published: true } },
      env,
    ),
  ).toBe(false);
  expect(
    enabled(
      { ...ctx, deploy: { context: 'production', published: false } },
      env,
    ),
  ).toBe(false);
  expect(
    enabled(ctx, { ...env, SCRATCHTREE_BILLING_ENVIRONMENT: undefined }),
  ).toBe(false);
  const sandbox = { URL: 'https://sandbox.example.invalid' };
  const stage = { ...ctx, site: { url: sandbox.URL } };
  expect(enabled(stage, sandbox)).toBe(false);
  expect(
    enabled(stage, { ...sandbox, SCRATCHTREE_ACCOUNT_ENABLED: 'true' }),
  ).toBe(true);
  expect(
    enabled(ctx, { ...sandbox, SCRATCHTREE_ACCOUNT_ENABLED: 'true' }),
  ).toBe(false);
});
it('uses separate protected production records, exact identity, and trusted origins', () => {
  const rt = createAccountRuntime(live());
  expect(rt.payment).toBeDefined();
  expect(rt.reconcile).toBeDefined();
  expect(getStore).toHaveBeenCalledWith({
    name: 'scratchtree-live-accounts-v1',
    consistency: 'strong',
  });
  for (const overrides of [
    { SCRATCHTREE_BILLING_ENVIRONMENT: 'wrong' },
    { URL: 'https://other.example.invalid' },
    { SCRATCHTREE_DEXIE_DATABASE_URL: 'https://fixture.dexie.cloud' },
    { SCRATCHTREE_ACCOUNT_ORIGINS: origin + ',http://localhost:3000' },
    { SCRATCHTREE_LIFETIME_SUBJECT: '' },
    { SCRATCHTREE_STAGING_SUBJECTS: 'alpha@example.invalid' },
    { SCRATCHTREE_PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_fixture' },
  ])
    expect(() => createAccountRuntime({ ...live(), ...overrides })).toThrow();
});
it('preserves reconciliation while disabling checkout with mismatched clients or incomplete catalog', () => {
  for (const overrides of [
    { SCRATCHTREE_PADDLE_LIVE_CLIENT_TOKEN: 'test_fixture' },
    {
      SCRATCHTREE_PADDLE_CHECKOUT_URL:
        'https://elsewhere.example.invalid/payments/',
    },
    { SCRATCHTREE_PADDLE_LIVE_STANDARD_MONTHLY_PRICE_ID: '' },
  ]) {
    const rt = createAccountRuntime({ ...live(), ...overrides });
    expect(rt.payment).toBeUndefined();
    expect(rt.reconcile).toBeDefined();
  }
});

it('dispatches only to the published API site, independently of the public payment proxy', async () => {
  const { default: hourly } =
    await import('../../deploy/account/functions/billing-hourly');
  const secret = 'x'.repeat(40);
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  try {
    for (const [name, value] of Object.entries(live())) vi.stubEnv(name, value);
    vi.stubEnv('SCRATCHTREE_BILLING_WORKER_SECRET', secret);
    vi.stubGlobal('fetch', send);
    const request = new Request(host);
    const deploy = { context: 'production', published: true };
    await hourly(request, { deploy, site: { url: payment } });
    expect(send).not.toHaveBeenCalled();
    await hourly(request, { deploy, site: { url: host } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].href).toBe(
      host + '/.netlify/functions/billing-reconcile',
    );
    expect(send.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: 'Bearer ' + secret },
      redirect: 'error',
    });
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it('does not enable live sales from unscoped Sandbox prices', () => {
  const env = live();
  for (const k of Object.keys(env))
    if (k.endsWith('_PRICE_ID')) {
      env[k.replace('_LIVE_', '_')] = env[k];
      delete env[k];
    }
  const runtime = createAccountRuntime(env);
  expect(runtime.payment).toBeUndefined();
  expect(runtime.reconcile).toBeDefined();
});
it('enrolls verified users while reserving lifetime access for the original subject', async () => {
  const env = live();
  const owner = env.SCRATCHTREE_LIFETIME_SUBJECT!;
  const db = env.SCRATCHTREE_DEXIE_DATABASE_URL!;
  const claims = {
    iss: 'https://dexie.cloud',
    aud: ['z9hvfxrwq', db],
    sub: owner,
    email: owner,
    email_verified: true,
    scopes: ['ACCESS_DB'],
    exp: Date.now() / 1000 + 900,
  };
  const verify = vi.fn(async () => Response.json({ valid: true, claims }));
  const write = vi.fn(async () => ({ modified: true }));
  vi.mocked(getStore).mockReturnValueOnce({
    getWithMetadata: async () => null,
    setJSON: write,
  } as unknown as ReturnType<typeof getStore>);
  vi.stubGlobal('fetch', verify);
  try {
    const rt = createAccountRuntime(env);
    const status = (source = origin) =>
      rt.handle(
        new Request(host + '/api/account/status', {
          method: 'POST',
          headers: { Origin: source, Authorization: 'Bearer synthetic' },
        }),
      );
    expect((await status('https://untrusted.example.invalid')).status).toBe(
      403,
    );
    expect(verify).not.toHaveBeenCalled();
    expect(await (await status()).json()).toMatchObject({ state: 'lifetime' });
    expect(verify).toHaveBeenCalledWith(
      new URL(db + '/token/validate'),
      expect.objectContaining({
        redirect: 'error',
        headers: { Authorization: 'Bearer synthetic' },
      }),
    );
    claims.sub = 'another@example.invalid';
    expect(await (await status('tauri://localhost')).json()).toMatchObject({
      state: 'setup',
    });
    claims.sub = 'new@example.invalid';
    expect(await (await status()).json()).toMatchObject({ state: 'setup' });
    claims.email_verified = false;
    expect((await status()).status).toBe(401);
    claims.email_verified = true;
    claims.aud = ['staging', 'https://staging.dexie.cloud'];
    expect((await status()).status).toBe(401);
    expect(write).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('acknowledges authenticated Paddle simulations without reading or recording a real billing event', async () => {
  const { createHmac } = await import('node:crypto');
  const env = live();
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  try {
    const runtime = createAccountRuntime(env);
    const call = (event: string, notification: string, secret = 'fixture') => {
      const raw = JSON.stringify({
        event_id: id(event, 1),
        notification_id: id(notification, 2),
        event_type: 'subscription.updated',
        occurred_at: new Date().toISOString(),
        data: { id: id('sub', 3) },
      });
      const ts = Math.floor(Date.now() / 1000);
      const h1 = createHmac('sha256', secret)
        .update(ts + ':' + raw)
        .digest('hex');
      return runtime.handle(
        new Request(host + '/api/account/webhook', {
          method: 'POST',
          headers: { 'Paddle-Signature': 'ts=' + ts + ';h1=' + h1 },
          body: raw,
        }),
      );
    };
    expect((await call('ntfsimevt', 'ntfsimntf', 'wrong')).status).toBe(401);
    expect((await call('ntfsimevt', 'ntf')).status).toBe(400);
    expect((await call('evt', 'ntfsimntf')).status).toBe(400);
    expect((await call('ntfsimevt', 'ntfsimntf')).status).toBe(200);
    expect(send).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('offers live early and ordinary checkout from the validated catalog alone', async () => {
  const env = live();
  const now = Date.now();
  const subject = 'subscriber@example.invalid';
  const claims = {
    iss: 'https://dexie.cloud',
    aud: ['z9hvfxrwq', env.SCRATCHTREE_DEXIE_DATABASE_URL],
    sub: subject,
    email: subject,
    email_verified: true,
    scopes: ['ACCESS_DB'],
    exp: now / 1000 + 900,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ valid: true, claims })),
  );
  const status = async (endsAt: number, settings = env) => {
    vi.mocked(getStore).mockReturnValueOnce({
      getWithMetadata: async () => ({
        etag: '1',
        data: {
          version: 1,
          setupUntil: now - 3600000,
          trial: {
            startedAt: endsAt - 31 * 86400000,
            endsAt,
            epoch: 'first',
            libraryId: 'one',
          },
        },
      }),
    } as unknown as ReturnType<typeof getStore>);
    const response = await createAccountRuntime(settings).handle(
      new Request(host + '/api/account/status', {
        method: 'POST',
        headers: { Origin: origin, Authorization: 'Bearer synthetic' },
      }),
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    const future = now + 86400000;
    expect(await status(future)).toMatchObject({
      state: 'trial',
      canSubscribeEarly: true,
      canCheckout: false,
    });
    expect(await status(now - 1000)).toMatchObject({
      state: 'expired',
      canSubscribeEarly: false,
      canCheckout: true,
    });
    expect(
      await status(future, {
        ...env,
        SCRATCHTREE_PADDLE_LIVE_STANDARD_MONTHLY_TRIAL_PRICE_ID:
          env.SCRATCHTREE_PADDLE_LIVE_STANDARD_MONTHLY_PRICE_ID,
      }),
    ).toMatchObject({ canSubscribeEarly: false });
    expect(
      await status(now - 1000, {
        ...env,
        SCRATCHTREE_PADDLE_LIVE_STANDARD_MONTHLY_PRICE_ID: '',
      }),
    ).toMatchObject({ canCheckout: false });
  } finally {
    vi.unstubAllGlobals();
  }
});
