import { createHash } from 'node:crypto';

import { cloudConfiguration } from '../src/lib/sync/configuration.ts';
import {
  liveAccount,
  liveCheckout,
  liveCatalogProtocol,
  liveEditor,
  recordProtocol,
} from '../src/lib/sync/production.ts';

const privateDatabase = cloudConfiguration.databaseUrl;
const privateAccount = new URL(cloudConfiguration.accountCheckUrl).origin;

/** @param {string | undefined} input */
function httpsOrigin(input) {
  const url = new URL(input ?? '');
  if (
    url.protocol !== 'https:' ||
    ![url.origin, url.origin + '/'].includes(input ?? '')
  )
    throw new Error('Staging sync requires HTTPS origins without paths.');
  return url;
}

/** @param {NodeJS.ProcessEnv} env */
export function stagingSyncConfig(env) {
  const databaseInput = env.SCRATCHTREE_STAGING_DATABASE_URL;
  const accountInput = env.SCRATCHTREE_STAGING_ACCOUNT_URL;
  const registration = env.SCRATCHTREE_STAGING_REGISTRATION;
  if (!databaseInput && !accountInput && !registration) return null;
  const database = httpsOrigin(databaseInput);
  const account = httpsOrigin(accountInput);
  if (
    !/^[a-z0-9-]+\.dexie\.cloud$/.test(database.hostname) ||
    database.port ||
    account.hostname.endsWith('.') ||
    [
      privateDatabase,
      privateAccount,
      liveAccount,
      liveCheckout,
      liveEditor,
    ].some((origin) =>
      [database.hostname, account.hostname].includes(new URL(origin).hostname),
    ) ||
    account.hostname === database.hostname
  )
    throw new Error(
      'Use a disposable Dexie database and a separate staging account origin.',
    );
  if (registration && registration !== 'off')
    throw new Error(
      'Set SCRATCHTREE_STAGING_REGISTRATION to off to disable new registration.',
    );
  return syncConfig(database.origin, account.origin, registration !== 'off');
}

/** @param {NodeJS.ProcessEnv} env */
export function liveSyncConfig(env) {
  if (
    env.SCRATCHTREE_STAGING_DATABASE_URL ||
    env.SCRATCHTREE_STAGING_ACCOUNT_URL ||
    env.SCRATCHTREE_STAGING_REGISTRATION ||
    env.SCRATCHTREE_STAGING_BUNDLE_ID ||
    env.SCRATCHTREE_CATALOG_SYNC ||
    env.SCRATCHTREE_NATIVE_CATALOG_SYNC ||
    env.SCRATCHTREE_CATALOG_SETUP
  )
    throw Error(
      'Remove staging settings before preparing the production sync profile.',
    );
  const policy = {
    databaseOrigin: privateDatabase,
    accountOrigin: liveAccount,
    protocol: selectedCatalogProtocol(env, liveCatalogProtocol),
    catalog: true,
    setup: true,
    billing: true,
  };
  return {
    databaseUrl: privateDatabase,
    accountUrl: liveAccount,
    register: true,
    policy: {
      ...policy,
      id: createHash('sha256').update(JSON.stringify(policy)).digest('hex'),
    },
  };
}

/** @param {NodeJS.ProcessEnv} env @param {number} blockProtocol */
function selectedCatalogProtocol(env, blockProtocol) {
  return env.SCRATCHTREE_RECORD_SYNC === '1' ? recordProtocol : blockProtocol;
}

/** @param {string} databaseOrigin @param {string} accountOrigin @param {boolean} register @param {number} [catalogProtocol] */
function syncConfig(databaseOrigin, accountOrigin, register, catalogProtocol) {
  const policy = {
    databaseOrigin,
    accountOrigin,
    // Increment when the app requires a new route or a changed request contract.
    protocol: catalogProtocol ?? 2,
    ...(catalogProtocol !== undefined && { catalog: true }),
  };
  return {
    databaseUrl: databaseOrigin,
    accountUrl: accountOrigin,
    register,
    policy: {
      ...policy,
      id: createHash('sha256').update(JSON.stringify(policy)).digest('hex'),
    },
  };
}

/** Only isolated catalog trials can select this isolated policy.
 * @param {NodeJS.ProcessEnv} env
 */
export function catalogSyncConfig(env) {
  if (env.SCRATCHTREE_CATALOG_SYNC !== '1') return null;
  const staging = stagingSyncConfig(env);
  if (!staging) throw Error('Catalog sync requires dedicated test origins.');
  const profile = syncConfig(
    staging.databaseUrl,
    staging.accountUrl,
    false,
    selectedCatalogProtocol(env, 6),
  );
  // A changed network allowlist requires a new worker, but it must still
  // open the same local notes for this exact pair of origins.
  // Preserve the exact original namespace independently of syncConfig.
  const storageId = createHash('sha256')
    .update(
      JSON.stringify({
        databaseOrigin: staging.databaseUrl,
        accountOrigin: staging.accountUrl,
        protocol: 2,
        catalog: true,
      }),
    )
    .digest('hex');
  if (env.SCRATCHTREE_CATALOG_SETUP !== '1') return { ...profile, storageId };
  const policy = {
    databaseOrigin: staging.databaseUrl,
    accountOrigin: staging.accountUrl,
    protocol: profile.policy.protocol,
    catalog: true,
    setup: true,
  };
  return {
    ...profile,
    storageId,
    register: staging.register,
    policy: {
      ...policy,
      id: createHash('sha256').update(JSON.stringify(policy)).digest('hex'),
    },
  };
}

/** Existing test accounts only. A native app has no browser service worker.
 * @param {NodeJS.ProcessEnv} env
 */
export function nativeCatalogSyncConfig(env) {
  if (env.SCRATCHTREE_NATIVE_CATALOG_SYNC !== '1') return null;
  if (
    env.SCRATCHTREE_CATALOG_SETUP ||
    env.SCRATCHTREE_STAGING_REGISTRATION !== 'off'
  )
    throw Error('Native Catalog testing requires registration and setup off.');
  const profile = catalogSyncConfig({ ...env, SCRATCHTREE_CATALOG_SYNC: '1' });
  if (
    !profile ||
    profile.register ||
    /(^|\.)dexie\.cloud$/.test(new URL(profile.accountUrl).hostname)
  )
    throw Error('Use a separate account service for native Catalog testing.');
  return profile;
}
