import { createHash } from 'node:crypto';

const privateDatabase = 'https://z9hvfxrwq.dexie.cloud';
const privateAccount = 'https://scratchtree.netlify.app';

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
    [privateDatabase, privateAccount].some((origin) =>
      [database.origin, account.origin].includes(origin),
    ) ||
    account.origin === database.origin ||
    account.hostname === 'app.scratchtree.barbajoe.tech' ||
    account.hostname === 'scratchtree.barbajoe.tech'
  )
    throw new Error(
      'Use a disposable Dexie database and a separate staging account origin.',
    );
  if (registration && registration !== 'off')
    throw new Error(
      'Set SCRATCHTREE_STAGING_REGISTRATION to off to disable new registration.',
    );
  const policy = {
    databaseOrigin: database.origin,
    accountOrigin: account.origin,
    // Increment when the app requires a new route or a changed request contract.
    protocol: 1,
  };
  return {
    databaseUrl: database.origin,
    accountUrl: account.origin,
    register: registration !== 'off',
    policy: {
      ...policy,
      id: createHash('sha256').update(JSON.stringify(policy)).digest('hex'),
    },
  };
}
