import { refreshDueAccounts } from '../../server/billing/due-accounts';
import { reconcileBillingEvents } from '../../server/billing/reconcile';
import { getStore } from '@netlify/blobs';
import { createDexieVerification } from '../../server/billing/dexie';
import {
  createPaddleBilling,
  sandboxPaymentPage,
} from '../../server/billing/paddle';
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

export type DeployContext = {
  deploy: { context: string; published: boolean };
  site?: { url: string };
};
export const enabled = (context: DeployContext) =>
  context.deploy.context === 'production' &&
  context.deploy.published &&
  process.env.SCRATCHTREE_ACCOUNT_ENABLED === 'true';

export function createStagingRuntime(env = process.env) {
  const database = new URL(env.SCRATCHTREE_DEXIE_DATABASE_URL ?? '');
  if (
    !/^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(database.origin) ||
    database.hostname === 'z9hvfxrwq.dexie.cloud' ||
    database.href !== `${database.origin}/`
  )
    throw Error('Staging Dexie configuration is unavailable.');
  const origins = entries(env.SCRATCHTREE_ACCOUNT_ORIGINS);
  const stagingSubjects = entries(env.SCRATCHTREE_STAGING_SUBJECTS);
  const blobs = getStore({
    name: 'scratchtree-sandbox-accounts-v1',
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
  const key = env.SCRATCHTREE_PADDLE_SANDBOX_API_KEY;
  const checkoutUrl = sandboxPaymentPage(
    env.SCRATCHTREE_PADDLE_CHECKOUT_URL,
  )?.href;
  const signatureSecret = env.SCRATCHTREE_PADDLE_SANDBOX_WEBHOOK_SECRET;
  const configuredToken = env.SCRATCHTREE_PADDLE_SANDBOX_CLIENT_TOKEN;
  const clientToken =
    configuredToken && /^test_[A-Za-z0-9_]+$/.test(configuredToken)
      ? configuredToken
      : undefined;
  const productId = env.SCRATCHTREE_PADDLE_SANDBOX_PRODUCT_ID;
  const selling = env.SCRATCHTREE_CHECKOUT_ENABLED === 'true';
  const catalog: Catalog = {};
  const priceIds = new Set<string>();
  if (providerId(productId, 'pro')) {
    for (const name of Object.keys(offers) as OfferName[]) {
      const id =
        env[
          `SCRATCHTREE_PADDLE_${name.toUpperCase().replace('-', '_')}_PRICE_ID`
        ];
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
          `SCRATCHTREE_PADDLE_${name.toUpperCase().replace('-', '_')}_TRIAL_PRICE_ID`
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
      env.SCRATCHTREE_EARLY_CHECKOUT_ENABLED === 'true',
  };
  const billing =
    key?.startsWith('pdl_sdbx_apikey_') && signatureSecret
      ? {
          ...createPaddleBilling({
            key,
            early,
            checkoutUrl,
            catalog,
            diagnostic: (entry) =>
              console.warn('Scratchtree Sandbox billing', entry),
          }),
          signatureSecret,
          catalog,
          selling: selling && checkoutReady,
        }
      : undefined;
  const payment =
    billing && checkoutReady && checkoutUrl && clientToken
      ? createPaymentHandoff({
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
    billing &&
    reminderSubject &&
    stagingSubjects.has(reminderSubject) &&
    isResendKey(resendKey) &&
    (reminderKind === 'renewal-failed' || reminderKind === 'renewal-final')
      ? createStagingReminders({
          store,
          accountKey: accountKey(database.origin, reminderSubject),
          kind: reminderKind,
          resendKey,
          diagnostic: (entry) =>
            console.warn('Scratchtree staging renewal reminder', entry),
        })
      : undefined;
  const handle = createAccountService({
    store,
    origins,
    databaseUrl: database.origin,
    enabled: true,
    signupAllowed: (subject) =>
      env.SCRATCHTREE_SIGNUP_ENABLED === 'true' &&
      (!stagingSubjects.size || stagingSubjects.has(subject)),
    lifetimeSubject: env.SCRATCHTREE_LIFETIME_SUBJECT ?? '',
    ...createDexieVerification({ databaseUrl: database.origin }),
    billing,
    reminders,
    checkoutDiagnostic: (entry) =>
      console.warn('Scratchtree Sandbox billing', entry),
    paymentHandoff: payment?.issue,
    earlyHandoff: payment?.issueEarly,
  });
  return {
    handle,
    payment,
    reconcile: billing
      ? async () => {
          const [events, accounts] = await Promise.allSettled([
            reconcileBillingEvents({
              store,
              listEvents: billing.listEvents,
              process: handle.processEvent,
            }),
            refreshDueAccounts({
              store,
              async *list(prefix) {
                for await (const page of blobs.list({ prefix, paginate: true }))
                  yield page.blobs;
              },
              refresh: handle.refreshDueAccount,
            }),
          ]);
          const reminderStatus = await stagingReminderStatus(store);
          if (events.status === 'rejected' || accounts.status === 'rejected')
            throw Error(
              `Staging billing reconciliation could not finish. Reminders ${reminderStatus}.`,
            );
          return `events ${events.value}, accounts ${accounts.value}, reminders ${reminderStatus}`;
        }
      : undefined,
  };
}
