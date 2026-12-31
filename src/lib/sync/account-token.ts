import type { UserLogin } from 'dexie-cloud-addon';

const expired = () =>
  new Error('Your sign-in expired. Sign out and sign in again.');

/** Only the SDK can tell whether the server still accepts these credentials. */
export function refreshCredentials(login: UserLogin, now: number) {
  const key = login.nonExportablePrivateKey;
  const refresh = login.refreshToken;
  if (
    !login.isLoggedIn ||
    !login.userId ||
    !key ||
    key.extractable !== false ||
    !refresh ||
    (login.refreshTokenExpiration && !(+login.refreshTokenExpiration > now))
  )
    return;
  return { key, refresh };
}

/** Obtain a credential for an account request without opening Dexie sync. */
export async function renewAccountTokenWithExpiry(
  databaseUrl: string,
  login: UserLogin,
  checkBinding: () => void,
  signal: AbortSignal,
  request: typeof fetch,
) {
  const url = new URL(databaseUrl);
  if (
    url.href !== url.origin + '/' ||
    !/^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(url.origin)
  )
    throw new Error('The configured sync service could not be verified.');
  const credentials = refreshCredentials(login, Date.now());
  if (!credentials) throw expired();
  const { key, refresh } = credentials;

  // Dexie Cloud's documented device-bound refresh grant. Only its issuer
  // receives this proof. The wire fields follow Dexie's RefreshTokenRequest
  // (dexie-cloud-common). The account service receives the short-lived token.
  const timestamp = Date.now();
  const algorithm = 'RSASSA-PKCS1-v1_5';
  signal.throwIfAborted();
  checkBinding();
  // Web Crypto does not accept an AbortSignal. Release the account queue even
  // if the platform keystore is still signing after the request deadline.
  const signature = await new Promise<ArrayBuffer>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    crypto.subtle
      .sign(algorithm, key, new TextEncoder().encode(refresh + timestamp))
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
  signal.throwIfAborted();
  checkBinding();
  const response = await request(new URL('/token', url), {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      scopes: ['ACCESS_DB'],
      refresh_token: refresh,
      time_stamp: timestamp,
      signing_algorithm: algorithm,
      signature: btoa(String.fromCharCode(...new Uint8Array(signature))),
    }),
    signal,
  });
  if (response.status === 401 || response.status === 403) throw expired();
  if (!response.ok)
    throw new Error('Could not renew sign-in. Try again when connected.');
  const value = await response.json();
  signal.throwIfAborted();
  checkBinding();
  const expiresAt = new Date(value?.accessTokenExpiration).getTime();
  if (
    value?.type !== 'tokens' ||
    value.claims?.sub !== login.userId ||
    typeof value.accessToken !== 'string' ||
    !value.accessToken ||
    !(expiresAt > Date.now())
  )
    throw expired();
  return { token: value.accessToken as string, expiresAt };
}

export async function renewAccountToken(
  ...args: Parameters<typeof renewAccountTokenWithExpiry>
): Promise<string> {
  return (await renewAccountTokenWithExpiry(...args)).token;
}
