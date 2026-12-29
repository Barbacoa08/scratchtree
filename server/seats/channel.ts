import { timingSafeEqual } from 'node:crypto';
import { liveAccount } from '../../src/lib/sync/production';
import { isAccountKey } from '../billing/service';
import type { SeatPlan } from './lifecycle';

export const seatSites = {
  live: {
    billing: liveAccount,
    worker: 'https://scratchtree-seats.netlify.app',
  },
  sandbox: {
    billing: 'https://scratchtree-sync-account-staging.netlify.app',
    worker: 'https://scratchtree-seats-staging.netlify.app',
  },
} as const;

const noStore = { 'Cache-Control': 'no-store' };
export const reply = (status: number) =>
  new Response(null, { status, headers: noStore });
export function seatChannel(
  environment: keyof typeof seatSites,
  secret: string,
  send = fetch,
) {
  if (!/^[a-f0-9]{64}$/.test(secret))
    throw Error('Invalid seat configuration.');
  const authorization = 'Bearer ' + secret;
  const { billing, worker } = seatSites[environment];
  async function post(url: string, key: string) {
    if (!isAccountKey(key)) throw Error('Invalid account key.');
    return send(url, {
      method: 'POST',
      headers: { Authorization: authorization },
      body: key,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(url.startsWith(worker + '/') ? 24000 : 4000),
    });
  }
  async function receive(request: Request) {
    const header = Buffer.from(request.headers.get('Authorization') ?? '');
    if (
      request.method !== 'POST' ||
      header.length !== authorization.length ||
      !timingSafeEqual(header, Buffer.from(authorization))
    )
      return;
    const key = await request.text();
    if (isAccountKey(key)) return key;
  }
  return {
    receive,
    async wake(key: string) {
      const result = await post(worker + '/internal/reconcile', key);
      if (result.status !== 204) throw Error('Seat verification pending.');
    },
    async answer(
      request: Request,
      getPlan: (key: string) => Promise<SeatPlan | null>,
    ) {
      const key = await receive(request);
      if (!key) return reply(401);
      return Response.json(await getPlan(key), { headers: noStore });
    },
    async plan(key: string): Promise<SeatPlan | null> {
      const res = await post(billing + '/api/account/seat-plan', key);
      if (res.status !== 200) throw Error('Seat status unavailable.');
      const data = await res.json();
      if (data === null) return null;
      if (
        typeof data?.subject !== 'string' ||
        !['hold', 'production', 'evaluation', 'release'].includes(data.decision)
      )
        throw Error('Invalid seat decision.');
      return data;
    },
  };
}
