import { seatSites, seatChannel } from '../../server/seats/channel';
import {
  liveAccount,
  liveCheckout,
  liveEditor,
} from '../../src/lib/sync/production';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import {
  paymentPage,
  paddleEnvironment,
  type BillingEnvironment,
} from '../../server/billing/environment';
import { refreshDueAccounts } from '../../server/billing/due-accounts';
import { reconcileBillingEvents } from '../../server/billing/reconcile';
import { getStore } from '@netlify/blobs';
import { createDexieVerification } from '../../server/billing/dexie';
import { createPaddleBilling } from '../../server/billing/paddle';
import { createPaymentHandoff } from '../../server/billing/payment';
import {
  createStagingReminders,
  isResendKey,
  stagingReminderStatus,
} from '../../server/billing/reminders';
import {
  accountKey,
  createAccountService,
  checkoutDeadline,
  offers,
  providerId,
  type Catalog,
  type EarlyPreparation,
  type OfferName,
  type StrongStore,
} from '../../server/billing/service';

const entries = (value: string | undefined) =>
  new Set(
    value
      ?.split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );

const publishedServiceHosts = new Set(
  [
    liveAccount,
    liveCheckout,
    liveEditor,
    cloudConfiguration.accountCheckUrl,
    seatSites.live.worker,
    seatSites.sandbox.billing,
    seatSites.sandbox.worker,
  ].map((value) => new URL(value).hostname),
);

function catalogTestOrigin(value: string | undefined) {
  const url = URL.parse(value ?? '');
  return (
    !!url &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.origin === value &&
    !url.hostname.endsWith('.') &&
    !publishedServiceHosts.has(url.hostname)
  );
}

export type DeployContext = {
  deploy: { context: string; published: boolean };
  site?: { url: string };
  waitUntil?(work: Promise<unknown>): void;
};
function accountMode(
  env: NodeJS.ProcessEnv,
):
  | { environment: BillingEnvironment; catalogSetup: boolean; records: boolean }
  | undefined {
  const environment = env.SCRATCHTREE_BILLING_ENVIRONMENT ?? 'sandbox';
  if (environment !== 'sandbox' && environment !== 'live') return;
  const live = environment === 'live';
  if (live !== (env.URL === liveAccount)) return;
  const forbidden = live
    ? 'SCRATCHTREE_PADDLE_SANDBOX_'
    : 'SCRATCHTREE_PADDLE_LIVE_';
  if (Object.keys(env).some((k) => k.startsWith(forbidden) && env[k])) return;
  const catalogSetup = !live && env.SCRATCHTREE_CATALOG_SETUP === '1';
  const records = env.SCRATCHTREE_RECORD_SYNC === '1';
  if (records && !live && !catalogSetup) return;
  return { environment, catalogSetup, records };
}
function deploymentEnabled(
  context: DeployContext,
  env: NodeJS.ProcessEnv,
  allowCatalogSetup: boolean,
) {
  const mode = accountMode(env);
  if (!mode || (mode.catalogSetup && !allowCatalogSetup)) return false;
  return (
    context.deploy.context === 'production' &&
    context.deploy.published &&
    (mode.environment === 'live'
      ? context.site?.url === liveAccount
      : context.site?.url !== liveAccount &&
        env.SCRATCHTREE_ACCOUNT_ENABLED === 'true' &&
        (!mode.catalogSetup || (!!env.URL && context.site?.url === env.URL)))
  );
}
export function enabled(context: DeployContext, env = process.env) {
  return deploymentEnabled(context, env, true);
}
export function billingEnabled(context: DeployContext, env = process.env) {
  return deploymentEnabled(context, env, false);
}

export function createAccountRuntime(env = process.env) {
  const mode = accountMode(env);
  if (!mode) throw Error('Billing environment unavailable.');
  const { environment, catalogSetup, records } = mode;
  const live = environment === 'live';
  const liveCatalog = live && env.SCRATCHTREE_LIVE_CATALOG_READY === '1';
  const provider = paddleEnvironment[environment];
  const prefix = 'SCRATCHTREE_PADDLE_' + environment.toUpperCase() + '_';
  const database = new URL(env.SCRATCHTREE_DEXIE_DATABASE_URL ?? '');
  if (
    !/^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(database.origin) ||
    live !== (database.origin === cloudConfiguration.databaseUrl) ||
    database.href !== `${database.origin}/`
  )
    throw Error('Dexie configuration is unavailable.');
  const origins = entries(env.SCRATCHTREE_ACCOUNT_ORIGINS);
  const stagingSubjects = entries(env.SCRATCHTREE_STAGING_SUBJECTS);
  if (
    catalogSetup &&
    (!stagingSubjects.size ||
      !origins.size ||
      !env.URL?.startsWith('https://') ||
      !catalogTestOrigin(env.URL) ||
      env.URL === database.origin ||
      [...origins].some((origin) => !catalogTestOrigin(origin)))
  )
    throw Error('Isolated Catalog setup configuration unavailable.');
  if (
    live &&
    (!env.SCRATCHTREE_LIFETIME_SUBJECT?.trim() ||
      stagingSubjects.size ||
      !origins.size ||
      [...origins].some(
        (origin) => origin !== liveEditor && origin !== 'tauri://localhost',
      ))
  )
    throw Error('Production account configuration unavailable.');
  const blobs = getStore({
    name: `scratchtree-${environment}-accounts-v1`,
    consistency: 'strong',
  });
  const store: StrongStore = {
    async read(key) {
      const entry = await blobs.getWithMetadata(key, { type: 'json' });
      if (!entry) return null;
      if (!entry.etag) throw Error('Missing storage revision.');
      return { etag: entry.etag, value: entry.data };
    },
    async write(key, value, expectedVersion) {
      const result = await blobs.setJSON(
        key,
        value,
        expectedVersion
          ? { onlyIfMatch: expectedVersion }
          : { onlyIfNew: true },
      );
      return result.modified;
    },
  };
  const key = env[prefix + 'API_KEY'];
  const checkoutUrl = paymentPage(
    env.SCRATCHTREE_PADDLE_CHECKOUT_URL,
    environment,
  )?.href;
  const signatureSecret = env[prefix + 'WEBHOOK_SECRET'];
  const configuredToken = env[prefix + 'CLIENT_TOKEN'];
  const clientToken =
    configuredToken && provider.clientToken.test(configuredToken)
      ? configuredToken
      : undefined;
  const productId = env[prefix + 'PRODUCT_ID'];
  const selling = live || env.SCRATCHTREE_CHECKOUT_ENABLED === 'true';
  const catalog: Catalog = {};
  const pricePrefix = live ? prefix : 'SCRATCHTREE_PADDLE_';
  const priceIds = new Set<string>();
  if (providerId(productId, 'pro')) {
    for (const name of Object.keys(offers) as OfferName[]) {
      const id =
        env[`${pricePrefix}${name.toUpperCase().replace('-', '_')}_PRICE_ID`];
      if (providerId(id, 'pri')) {
        catalog[name] = { ...offers[name], priceId: id, productId };
        priceIds.add(id);
      }
    }
  }
  const checkoutReady = !!(checkoutUrl && clientToken && priceIds.size === 4);
  const earlyCatalog: Catalog = {};
  if (providerId(productId, 'pro')) {
    for (const name of Object.keys(offers) as OfferName[]) {
      const id =
        env[
          `${pricePrefix}${name.toUpperCase().replace('-', '_')}_TRIAL_PRICE_ID`
        ];
      if (providerId(id, 'pri') && !priceIds.has(id)) {
        earlyCatalog[name] = {
          ...offers[name],
          productId,
          priceId: id,
          cardless: true,
        };
        priceIds.add(id);
      }
    }
  }
  const early = {
    catalog: earlyCatalog,
    enabled:
      checkoutReady &&
      Object.keys(earlyCatalog).length === 4 &&
      (live || env.SCRATCHTREE_EARLY_CHECKOUT_ENABLED === 'true'),
  };
  const billing =
    !catalogSetup && key?.startsWith(provider.keyPrefix) && signatureSecret
      ? {
          ...createPaddleBilling({
            environment,
            key,
            early,
            checkoutUrl,
            catalog,
            diagnostic: (entry) => console.warn('Scratchtree billing', entry),
          }),
          signatureSecret,
          catalog,
          selling: selling && checkoutReady,
        }
      : undefined;
  const payment =
    billing && checkoutReady && checkoutUrl && clientToken
      ? createPaymentHandoff({
          environment,
          store,
          checkoutUrl,
          clientToken,
          early: {
            pendingDeadline: (intent): Promise<number | false> =>
              handle.pendingDeadline(intent),
            prepareEarly: (
              intent,
              country,
              postal,
            ): Promise<EarlyPreparation> =>
              handle.prepareEarly(intent, country, postal),
          },
          current: async (account, transaction, offer, firstChargeAt) => {
            if (!billing.selling) return false;
            if (!offer.cardless)
              return checkoutDeadline(
                store,
                catalog,
                account,
                transaction,
                offer,
              );
            if (!early.enabled) return false;
            return checkoutDeadline(
              store,
              earlyCatalog,
              account,
              transaction,
              offer,
              Date.now,
              async (k, q) =>
                q.early?.end === firstChargeAt &&
                !!(await billing.early?.current?.(k, q)),
            );
          },
        })
      : undefined;
  const reminderSubject = env.SCRATCHTREE_REMINDER_TEST_SUBJECT;
  const reminderKind = env.SCRATCHTREE_REMINDER_TEST_KIND;
  const resendKey = env.SCRATCHTREE_REMINDER_RESEND_KEY;
  const reminders =
    !live &&
    billing &&
    reminderSubject &&
    stagingSubjects.has(reminderSubject) &&
    isResendKey(resendKey) &&
    (reminderKind === 'renewal-failed' || reminderKind === 'renewal-final')
      ? createStagingReminders({
          store,
          accountKey: accountKey(database.origin, reminderSubject, environment),
          kind: reminderKind,
          resendKey,
          diagnostic: (entry) =>
            console.warn('Scratchtree staging renewal reminder', entry),
        })
      : undefined;
  const secret = env.SCRATCHTREE_SEAT_SECRET;
  const seats =
    !catalogSetup &&
    secret &&
    env.URL === seatSites[environment].billing &&
    /^[a-f0-9]{64}$/.test(secret)
      ? seatChannel(environment, secret)
      : undefined;
  const changed = new Set<string>();
  const dexie = createDexieVerification({
    databaseUrl: database.origin,
    catalogReady:
      catalogSetup || liveCatalog || records ? environment : undefined,
  });
  const handle = createAccountService({
    seatChanged(key) {
      changed.add(key);
    },
    environment,
    syncFormat: records ? 'catalog-v2' : liveCatalog ? 'catalog-v1' : undefined,
    store,
    origins,
    databaseUrl: database.origin,
    enabled: true,
    signupAllowed: (subject) =>
      live ||
      (env.SCRATCHTREE_SIGNUP_ENABLED === 'true' &&
        (!stagingSubjects.size || stagingSubjects.has(subject))),
    lifetimeSubject: catalogSetup
      ? ''
      : (env.SCRATCHTREE_LIFETIME_SUBJECT ?? ''),
    ...dexie,
    verifyReady: catalogSetup ? async () => false : dexie.verifyReady,
    authenticate: catalogSetup
      ? async (token) => {
          const identity = await dexie.authenticate(token);
          // The service can return an existing grant before it checks a proof.
          return identity && stagingSubjects.has(identity.subject)
            ? identity
            : null;
        }
      : dexie.authenticate,
    billing,
    reminders,
    checkoutDiagnostic: (entry) => console.warn('Scratchtree billing', entry),
    paymentHandoff: payment?.issue,
    earlyHandoff: payment?.issueEarly,
  });
  async function* list(prefix: string) {
    for await (const page of blobs.list({ prefix, paginate: true }))
      yield page.blobs;
  }
  return {
    handle,
    // Only dispatch after the request's final account write. A payment callback
    // may take several steps to move from setup to a verified schedule.
    finishSeats(context: DeployContext) {
      if (!seats || !context.waitUntil) return;
      for (const key of changed)
        context.waitUntil(
          seats
            .wake(key)
            .catch(() => console.warn('Scratchtree seat retry pending.')),
        );
    },
    seatPlan: seats
      ? (request: Request) => seats.answer(request, handle.seatPlan)
      : undefined,
    payment,
    reconcile: billing
      ? async () => {
          const [events, accounts, seatSweep] = await Promise.allSettled([
            reconcileBillingEvents({
              store,
              listEvents: billing.listEvents,
              process: handle.processEvent,
            }),
            refreshDueAccounts({
              store,
              list,
              refresh: handle.refreshDueAccount,
            }),
            seats
              ? refreshDueAccounts(
                  {
                    store,
                    list,
                    async refresh(key) {
                      const plan = await handle.seatPlan(key);
                      if (plan && plan.decision !== 'hold')
                        await seats.wake(key);
                      return 'skipped';
                    },
                  },
                  'seats',
                )
              : 'disabled',
          ]);
          const reminderStatus = live
            ? 'off'
            : await stagingReminderStatus(store);
          if (events.status === 'rejected' || accounts.status === 'rejected')
            throw Error(
              `Billing reconciliation could not finish. Reminders ${reminderStatus}.`,
            );
          const seatStatus =
            seatSweep.status === 'fulfilled' ? seatSweep.value : 'pending';
          const summary = `events ${events.value}, accounts ${accounts.value}, reminders ${reminderStatus}`;
          return seats ? summary + ', seats ' + seatStatus : summary;
        }
      : undefined,
  };
}
