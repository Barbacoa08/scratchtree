import { isDeepStrictEqual } from 'node:util';
import type { SeatProvider } from './lifecycle';

const scopes = ['ACCESS_DB', 'GLOBAL_READ', 'GLOBAL_WRITE'];
const invalid = () => Error('Seat provider unavailable.');
export function dexieSeats(
  database: string,
  clientId: string,
  clientSecret: string,
  send = fetch,
) {
  if (
    !/^https:\/\/[a-z0-9-]+\.dexie\.cloud$/.test(database) ||
    !clientId ||
    !clientSecret
  )
    throw invalid();
  const id = new URL(database).hostname.split('.')[0];
  async function request(path: string, bearer?: string, data?: unknown) {
    const response = await send(database + path, {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
      headers: {
        'Content-Type': 'application/json',
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
      },
      method: data ? 'POST' : 'GET',
      body: JSON.stringify(data),
    });
    if (!response.ok || response.status === 206) throw invalid();
    return response;
  }
  return async (subject: string): Promise<SeatProvider> => {
    if (!subject || subject === '.' || subject === '..' || subject.length > 512)
      throw invalid();
    const { accessToken } = await (
      await request('/token', undefined, {
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
        scopes,
      })
    ).json();
    if (typeof accessToken !== 'string' || !accessToken) throw invalid();
    const { valid, claims } = await (
      await request('/token/validate', accessToken)
    ).json();
    if (
      valid !== true ||
      claims?.iss !== 'https://dexie.cloud' ||
      claims.client_id !== clientId ||
      !Array.isArray(claims.aud) ||
      !isDeepStrictEqual([...claims.aud].sort(), [id, database].sort()) ||
      !Array.isArray(claims.scopes) ||
      !isDeepStrictEqual([...claims.scopes].sort(), scopes)
    )
      throw invalid();
    return {
      async read() {
        const u = await (
          await request('/users/' + encodeURIComponent(subject), accessToken)
        ).json();
        if (
          u?.userId !== subject ||
          (u.deactivated !== null && u.deactivated !== false) ||
          typeof u.created !== 'string' ||
          !Number.isFinite(Date.parse(u.created))
        )
          throw invalid();
        return {
          type: u.type,
          created: u.created,
          evalDaysLeft: u.evalDaysLeft,
          validUntil: u.validUntil ?? null,
        };
      },
      async change(patch) {
        await request('/users', accessToken, [{ userId: subject, ...patch }]);
      },
    };
  };
}
