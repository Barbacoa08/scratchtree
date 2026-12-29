import { expect, it, vi } from 'vitest';
import { handleSeat } from '../../deploy/seats/runtime';
import { seatChannel, seatSites } from '../../server/seats/channel';
import { accountKey } from '../../server/billing/service';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { dexieSeats } from '../../server/seats/dexie';

const subject = 'fixture@example.invalid',
  secret = 'a'.repeat(64);
const database = 'https://example.dexie.cloud',
  key = accountKey(database, subject);
const site = seatSites.sandbox.worker;
const context = {
  site: { url: site },
  deploy: { context: 'production', published: true },
};
const env = {
  URL: site,
  SCRATCHTREE_SEAT_SECRET: secret,
  SCRATCHTREE_DEXIE_DATABASE_URL: database,
  SCRATCHTREE_SEAT_CLIENT_ID: 'fixture',
  SCRATCHTREE_SEAT_CLIENT_SECRET: 'fixture',
};
const request = (body = key, bearer = secret) =>
  new Request(site + '/internal/reconcile', {
    method: 'POST',
    body,
    headers: { Authorization: 'Bearer ' + bearer },
  });
const store = () => ({ read: async () => null, write: async () => false });
it('rejects drafts, other sites, production database mixups, bad authorization, and caller identities before dispatch', async () => {
  const send = vi.fn<typeof fetch>();
  for (const [req, ctx, config] of [
    [
      request(),
      { ...context, deploy: { ...context.deploy, published: false } },
      env,
    ],
    [request(), { ...context, site: { url: seatSites.live.worker } }, env],
    [
      request(),
      context,
      {
        ...env,
        SCRATCHTREE_DEXIE_DATABASE_URL: cloudConfiguration.databaseUrl,
      },
    ],
    [request(key, 'b'.repeat(64)), context, env],
    [request(subject), context, env],
  ] as const) {
    expect((await handleSeat(req, ctx, config, store, send)).ok).toBe(false);
  }
  expect(send).not.toHaveBeenCalled();
});
it('uses the pinned callback and checks the exact subject before contacting Dexie', async () => {
  const send = vi.fn<typeof fetch>(async () =>
    Response.json({ decision: 'production', subject: 'other' }),
  );
  expect((await handleSeat(request(), context, env, store, send)).status).toBe(
    503,
  );
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith(
    seatSites.sandbox.billing + '/api/account/seat-plan',
    expect.objectContaining({ body: key, redirect: 'error' }),
  );
});
it('keeps both sides authenticated and does no work on an unknown or protected account', async () => {
  const answer = vi.fn(async () => null);
  const pair = seatChannel('sandbox', secret);
  expect((await pair.answer(request(key, 'bad'), answer)).status).toBe(401);
  expect(answer).not.toHaveBeenCalled();
  const send = vi.fn<typeof fetch>(async (url, options) =>
    pair.answer(new Request(url, options), answer),
  );
  const result = await handleSeat(request(), context, env, store, send);
  expect(result.status).toBe(204);
  expect(send).toHaveBeenCalledOnce();
  expect(answer).toHaveBeenCalledWith(key);
});
it('refuses management tokens from another database or with extra privileges', async () => {
  for (const changed of [
    { aud: ['other', database] },
    { scopes: ['ACCESS_DB', 'GLOBAL_WRITE', 'GLOBAL_READ', 'MANAGE_DB'] },
    { client_id: 'other' },
  ]) {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ accessToken: 'synthetic' }))
      .mockResolvedValueOnce(
        Response.json({
          valid: true,
          claims: {
            iss: 'https://dexie.cloud',
            client_id: 'fixture',
            aud: ['example', database],
            scopes: ['ACCESS_DB', 'GLOBAL_READ', 'GLOBAL_WRITE'],
            ...changed,
          },
        }),
      );
    await expect(
      dexieSeats(database, 'fixture', 'fixture', send)(subject),
    ).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  }
});
it('rechecks a production decision, writes only the verified user, and reads balance back', async () => {
  let receipt: { etag: string; value: unknown } | null = null;
  let type = 'eval';
  const changes: unknown[] = [];
  const send = vi.fn<typeof fetch>(async (url, options) => {
    if (url === seatSites.sandbox.billing + '/api/account/seat-plan')
      return Response.json({ subject, decision: 'production' });
    if (url === database + '/token')
      return Response.json({ accessToken: 'synthetic' });
    if (url === database + '/token/validate')
      return Response.json({
        valid: true,
        claims: {
          iss: 'https://dexie.cloud',
          aud: [database, 'example'],
          client_id: 'fixture',
          scopes: ['ACCESS_DB', 'GLOBAL_READ', 'GLOBAL_WRITE'],
        },
      });
    if (url === database + '/users/' + encodeURIComponent(subject))
      return Response.json({
        type,
        userId: subject,
        deactivated: null,
        created: '2026-01-01T00:00:00Z',
        evalDaysLeft: 7,
      });
    if (url === database + '/users' && options?.method === 'POST') {
      changes.push(JSON.parse(String(options.body)));
      type = 'prod';
      return new Response(null, { status: 200 });
    }
    throw Error('Unexpected provider request');
  });
  const result = await handleSeat(
    request(),
    context,
    env,
    () => ({
      read: async () => receipt,
      write: async (_, value, etag) => {
        if ((receipt?.etag ?? null) !== etag) return false;
        receipt = { etag: String(Number(etag) + 1), value };
        return true;
      },
    }),
    send,
  );
  expect(result.status).toBe(204);
  expect(receipt).toMatchObject({
    value: { state: 'managed', balance: { evalDaysLeft: 7 } },
  });
  expect(changes).toEqual([
    [{ userId: subject, type: 'prod', validUntil: null }],
  ]);
});
