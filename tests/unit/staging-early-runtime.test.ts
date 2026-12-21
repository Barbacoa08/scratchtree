import { expect, it, vi } from 'vitest';
import { createStagingRuntime } from '../../deploy/account/runtime';
import { accountKey, offers } from '../../server/billing/service';
import { createStagingAccount } from '../../src/lib/sync/staging-account';

const subject = 'synthetic@example.invalid';
const endpoint = 'https://checkout.example.invalid';
const origin = 'https://editor.example.invalid';
const database = 'https://synthetic.dexie.cloud';
const id = (type: string, n: number) => type + '_' + String(n).repeat(26);
const end = Date.parse('2027-02-01T16:00:00Z');
vi.mock('../../server/billing/dexie', () => ({
  createDexieVerification: () => ({
    authenticate: async () => ({ subject, email: subject, libraryId: 'one' }),
    verifyReady: async () => true,
  }),
}));
const handoffs = new Map<string, { etag: string; data: unknown }>();
vi.mock('@netlify/blobs', () => ({
  getStore: () => ({
    setJSON: async (
      path: string,
      data: unknown,
      guard: { onlyIfMatch?: string },
    ) => {
      expect(path).toMatch(/^handoffs\//);
      const current = handoffs.get(path);
      if (current?.etag !== guard.onlyIfMatch) return { modified: false };
      handoffs.set(path, {
        etag: String(Number(current?.etag ?? 0) + 1),
        data,
      });
      return { modified: true };
    },
    getWithMetadata: async (path: string) => {
      if (path.startsWith('handoffs/')) return handoffs.get(path);
      expect(path).toBe('accounts/' + accountKey(database, subject));
      return {
        etag: '1',
        data: {
          version: 1,
          setupUntil: end,
          trial: {
            startedAt: Date.parse('2027-01-01T16:00:00Z'),
            endsAt: end,
            epoch: 'epoch',
            libraryId: 'one',
          },
        },
      };
    },
  }),
}));
function settings() {
  const env: NodeJS.ProcessEnv = {
    SCRATCHTREE_DEXIE_DATABASE_URL: database,
    SCRATCHTREE_ACCOUNT_ORIGINS: origin,
    SCRATCHTREE_PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_fixture',
    SCRATCHTREE_PADDLE_SANDBOX_WEBHOOK_SECRET: 'fixture',
    SCRATCHTREE_PADDLE_SANDBOX_CLIENT_TOKEN: 'test_fixture',
    SCRATCHTREE_PADDLE_SANDBOX_PRODUCT_ID: id('pro', 1),
    SCRATCHTREE_PADDLE_CHECKOUT_URL: endpoint + '/payments/',
    SCRATCHTREE_CHECKOUT_ENABLED: 'true',
  };
  Object.keys(offers).forEach((name, i) => {
    const prefix = 'SCRATCHTREE_PADDLE_' + name.toUpperCase().replace('-', '_');
    env[prefix + '_PRICE_ID'] = id('pri', i + 1);
    env[prefix + '_TRIAL_PRICE_ID'] = id('pri', i + 5);
  });
  return env;
}
it('enables trial sales only with explicit opt-in and eight distinct compatible catalog slots', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(end - 86400000));
  try {
    const env = settings();
    const check = async (expected: boolean) => {
      const runtime = createStagingRuntime(env);
      const client = createStagingAccount(endpoint, async (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('Origin', origin);
        return runtime.handle(new Request(url, { ...init, headers }));
      });
      expect(await client.status({ subject, token: 'test' })).toMatchObject({
        state: 'trial',
        canSync: true,
        canCheckout: false,
        canSubscribeEarly: expected,
      });
      if (expected) {
        const url = await client.checkout(
          { subject, token: 'test' },
          {
            mode: 'deferred',
            offer: 'standard-monthly',
            firstChargeAt: new Date(end).toISOString(),
            cancelBefore: new Date(end - 1800000).toISOString(),
            dueTodayCents: 0,
          },
        );
        const exchange = await runtime.payment!.handle(
          new Request(endpoint + '/payments/session', {
            method: 'POST',
            headers: { Origin: endpoint, 'Content-Type': 'application/json' },
            body: JSON.stringify({ handoff: new URL(url).hash.slice(1) }),
          }),
        );
        const view = await exchange.json();
        expect(view).toMatchObject({
          checkoutId: expect.any(String),
          amount: 200,
          email: subject,
          mode: 'deferred',
        });
        expect(view.transactionId).toBeUndefined();
        const cookie = exchange.headers.get('set-cookie')!.split(';')[0];
        const disabled = createStagingRuntime({
          ...env,
          SCRATCHTREE_EARLY_CHECKOUT_ENABLED: 'false',
        });
        expect(
          (
            await disabled.payment!.handle(
              new Request(endpoint + '/payments/session', {
                headers: { cookie },
              }),
            )
          ).status,
        ).toBe(401);
      }
    };
    await check(false);
    env.SCRATCHTREE_EARLY_CHECKOUT_ENABLED = 'true';
    await check(true);
    env.SCRATCHTREE_CHECKOUT_ENABLED = 'false';
    await check(false);
    env.SCRATCHTREE_CHECKOUT_ENABLED = 'true';
    env.SCRATCHTREE_PADDLE_STANDARD_MONTHLY_TRIAL_PRICE_ID = id('pri', 1);
    await check(false);
    env.SCRATCHTREE_PADDLE_STANDARD_MONTHLY_TRIAL_PRICE_ID = id('pri', 8);
    await check(false);
    delete env.SCRATCHTREE_PADDLE_STANDARD_MONTHLY_TRIAL_PRICE_ID;
    await check(false);
  } finally {
    vi.useRealTimers();
  }
});
