import { getStore } from '@netlify/blobs';
import { accountKey, type StrongStore } from '../../server/billing/service';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { seatChannel, seatSites, reply } from '../../server/seats/channel';
import { dexieSeats } from '../../server/seats/dexie';
import { reconcileSeat } from '../../server/seats/lifecycle';

export interface SeatContext {
  deploy: { context: string; published: boolean };
  site: { url: string };
}
function receipts(): StrongStore {
  const store = getStore({
    name: 'scratchtree-seat-receipts',
    consistency: 'strong',
  });
  return {
    async read(key) {
      const entry = await store.getWithMetadata(key, { type: 'json' });
      if (!entry) return null;
      if (!entry.etag) throw Error('Missing seat revision.');
      return { etag: entry.etag, value: entry.data };
    },
    async write(key, value, etag) {
      return (
        await store.setJSON(
          key,
          value,
          etag ? { onlyIfMatch: etag } : { onlyIfNew: true },
        )
      ).modified;
    },
  };
}
export async function handleSeat(
  request: Request,
  context: SeatContext,
  env = process.env,
  store = receipts,
  send = fetch,
) {
  try {
    const environment = env.URL === seatSites.live.worker ? 'live' : 'sandbox';
    const site = seatSites[environment].worker;
    if (
      context.deploy.context !== 'production' ||
      !context.deploy.published ||
      context.site.url !== site ||
      env.URL !== site
    )
      return reply(503);
    // Bound all provider calls and billing callbacks together, reserving
    // time for the final store acknowledgment.
    const budget = AbortSignal.timeout(20000);
    const bounded: typeof fetch = (url, init) =>
      send(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([budget, init.signal]) : budget,
      });
    const channel = seatChannel(
      environment,
      env.SCRATCHTREE_SEAT_SECRET ?? '',
      bounded,
    );
    const key = await channel.receive(request);
    if (!key) return reply(401);
    const database = env.SCRATCHTREE_DEXIE_DATABASE_URL ?? '';
    if (
      (database === cloudConfiguration.databaseUrl) !==
      (environment === 'live')
    )
      return reply(503);
    const result = await reconcileSeat({
      key,
      store: store(),
      provider: dexieSeats(
        database,
        env.SCRATCHTREE_SEAT_CLIENT_ID ?? '',
        env.SCRATCHTREE_SEAT_CLIENT_SECRET ?? '',
        bounded,
      ),
      async plan() {
        const plan = await channel.plan(key);
        if (plan && accountKey(database, plan.subject, environment) !== key)
          throw Error('Mismatched seat identity.');
        return plan;
      },
    });
    if (result !== 'unchanged') console.info('Scratchtree seat', result);
    return reply(
      result === 'review' || result === 'retry' || result === 'changed'
        ? 503
        : 204,
    );
  } catch {
    console.warn('Scratchtree seat reconciliation pending.');
    return reply(503);
  }
}
