import { expect, it, vi } from 'vitest';
import { createStagingRuntime } from '../../deploy/account/runtime';
import * as reminders from '../../server/billing/reminders';
import type { StrongStore } from '../../server/billing/service';

const hour = 3_600_000;
const account = 'a'.repeat(64);
const firstFailure = Date.parse('2027-01-05T18:00:00Z');
const deadline = Date.parse('2027-01-12T18:00:00Z');
const candidate = {
  accountKey: account,
  email: 'fixture@example.test',
  subscriptionId: 'sub_' + '1'.repeat(26),
  renewalStart: firstFailure - hour,
  deadline,
  kind: 'renewal-failed' as const,
};
const providerId = '11111111-2222-4333-8444-555555555555';

function fixture() {
  const rows = new Map<string, { etag: string; value: unknown }>();
  let revision = 0;
  let rejectAcceptance = 0;
  const store: StrongStore = {
    async read(key) {
      return structuredClone(rows.get(key) ?? null);
    },
    async write(key, value, tag) {
      if ((rows.get(key)?.etag ?? null) !== tag) return false;
      if (
        rejectAcceptance > 0 &&
        (value as { acceptedId?: string }).acceptedId
      ) {
        rejectAcceptance--;
        return false;
      }
      rows.set(key, {
        etag: String(++revision),
        value: structuredClone(value),
      });
      return true;
    },
  };
  let now = firstFailure;
  let lost = false;
  let current = true;
  const calls: { key: string; payload: Record<string, unknown> }[] = [];
  const diagnostics: object[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    expect(String(url)).toBe('https://api.resend.com/emails');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer re_fixture',
    );
    calls.push({
      key: new Headers(init?.headers).get('Idempotency-Key')!,
      payload: JSON.parse(String(init?.body)),
    });
    if (lost) throw Error('Lost response after send');
    return Response.json({ id: providerId });
  };
  return {
    calls,
    rows,
    store,
    diagnostics,
    rejectAcceptance: (value: number) => {
      rejectAcceptance = value;
    },
    setNow: (time: number) => {
      now = time;
    },
    loseResponse: (value: boolean) => {
      lost = value;
    },
    setCurrent: (value: boolean) => {
      current = value;
    },
    create: (kind: 'renewal-failed' | 'renewal-final' = 'renewal-failed') =>
      reminders.createStagingReminders({
        store,
        accountKey: account,
        kind,
        resendKey: 're_fixture',
        now: () => now,
        fetch,
        diagnostic: (entry) => diagnostics.push(entry),
      }),
    verify: async () => current,
  };
}

it('delivers the selected fixture once with the fixed recipient and an exact cutoff', async () => {
  const f = fixture();
  const deliver = f.create().deliver;
  await Promise.all([
    deliver(candidate, f.verify, f.verify),
    deliver(candidate, f.verify, f.verify),
  ]);
  expect(await f.create().deliver(candidate, f.verify, f.verify)).toBe(
    'skipped',
  );
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0].payload).toMatchObject({
    from: 'Scratchtree <notifications@mail.scratchtree.barbajoe.tech>',
    to: ['support@barbajoe.tech'],
    reply_to: ['support@barbajoe.tech'],
    subject: '[Staging test] Your Scratchtree Sync renewal payment failed',
    text: expect.stringContaining('January 12, 2027, at 18:00 UTC'),
  });
  expect(f.calls[0].key).toMatch(
    /^scratchtree\/staging-renewal\/[a-f0-9]{64}$/,
  );
  expect([...f.rows.values()][0].value).toMatchObject({
    acceptedId: providerId,
  });
});

it('requires a matching stage, final coverage check, and a live reminder window', async () => {
  const f = fixture();
  const { deliver } = f.create();
  expect(
    await deliver(
      { ...candidate, accountKey: 'b'.repeat(64) },
      f.verify,
      f.verify,
    ),
  ).toBe('skipped');
  f.setCurrent(false);
  expect(await deliver(candidate, f.verify, f.verify)).toBe('unresolved');
  f.setCurrent(true);
  f.setNow(deadline - hour);
  expect(await deliver(candidate, f.verify, f.verify)).toBe('skipped');
  const final = f.create('renewal-final').deliver;
  expect(
    await final({ ...candidate, kind: 'renewal-final' }, f.verify, f.verify),
  ).toBe('accepted');
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0].payload.subject).toBe(
    '[Staging test] Final reminder to update your Scratchtree payment',
  );
  expect(f.calls[0].payload.text).toContain('180 days');
});

it('retries a lost acknowledgment with exactly the original provider request', async () => {
  const f = fixture();
  f.loseResponse(true);
  await expect(f.create().deliver(candidate, f.verify, f.verify)).resolves.toBe(
    'unresolved',
  );
  const receipt = [...f.rows.values()][0].value;
  expect(receipt).toMatchObject({
    correlation: expect.stringMatching(/^[a-f0-9]{64}$/),
    lastFailure: { reason: 'provider-unreachable' },
  });
  expect(f.calls[0].payload.tags).toEqual([
    {
      name: 'scratchtree_dispatch',
      value: (receipt as { correlation: string }).correlation,
    },
  ]);
  expect(JSON.stringify(receipt)).not.toContain(candidate.email);
  f.loseResponse(false);
  f.setNow(firstFailure + hour);
  expect(await f.create().deliver(candidate, f.verify, f.verify)).toBe(
    'accepted',
  );
  expect(f.calls).toHaveLength(2);
  expect(f.calls[0]).toEqual(f.calls[1]);
});

it('holds ambiguous delivery outside the safe provider window and refuses a changed payload', async () => {
  const f = fixture();
  f.loseResponse(true);
  await expect(f.create().deliver(candidate, f.verify, f.verify)).resolves.toBe(
    'unresolved',
  );
  f.loseResponse(false);
  f.setNow(firstFailure + hour);
  expect(
    await f
      .create()
      .deliver({ ...candidate, deadline: deadline - hour }, f.verify, f.verify),
  ).toBe('unresolved');
  f.setNow(firstFailure + 24 * hour);
  expect(await f.create().deliver(candidate, f.verify, f.verify)).toBe(
    'unresolved',
  );
  expect(f.calls).toHaveLength(1);
});

it('retries the receipt write after provider acceptance without resending the message', async () => {
  const f = fixture();
  f.rejectAcceptance(1);
  expect(await f.create().deliver(candidate, f.verify, f.verify)).toBe(
    'accepted',
  );
  expect([...f.rows.values()][0].value).toMatchObject({
    acceptedId: providerId,
  });
  expect(f.calls).toHaveLength(1);
});

it('reports the exact accepted provider message when receipt writes continue failing', async () => {
  const f = fixture();
  f.rejectAcceptance(2);
  expect(await f.create().deliver(candidate, f.verify, f.verify)).toBe(
    'unresolved',
  );
  expect(f.diagnostics).toContainEqual({
    reason: 'acceptance-receipt-unconfirmed',
    correlation: expect.stringMatching(/^[a-f0-9]{64}$/),
    acceptedId: providerId,
  });
  expect(f.calls).toHaveLength(1);
});

it('clears monitoring after confirmed rejection while keeping the send guard', async () => {
  const f = fixture();
  f.loseResponse(true);
  expect(await f.create().deliver(candidate, f.verify, f.verify)).toBe(
    'unresolved',
  );
  const [key, row] = [...f.rows][0];
  f.rows.set(key, {
    etag: 'operator',
    value: { ...(row.value as object), resolved: 'rejected' },
  });
  f.loseResponse(false);
  f.setNow(firstFailure + hour);
  expect(await reminders.stagingReminderStatus(f.store)).toBe('rejected');
  expect(await f.create().deliver(candidate, f.verify, f.verify)).toBe(
    'skipped',
  );
  expect(f.calls).toHaveLength(1);
});

it('reports a pending receipt when every scanned account is ineligible and the sender is disabled', async () => {
  const edge = 'https://blobs.example.test';
  vi.stubEnv(
    'NETLIFY_BLOBS_CONTEXT',
    Buffer.from(
      JSON.stringify({
        siteID: 'fixture',
        token: 'fixture',
        edgeURL: edge,
        uncachedEdgeURL: edge,
      }),
    ).toString('base64'),
  );
  const fetched: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe(edge);
    fetched.push(url.pathname);
    if (url.pathname.endsWith('/jobs/billing-event-stream-v1'))
      return Response.json(
        { lastComplete: Date.now() },
        { headers: { etag: '"event"' } },
      );
    if (url.pathname.endsWith('/jobs/billing-due-accounts-v1'))
      return new Response(null, {
        status: init?.method?.toUpperCase() === 'PUT' ? 200 : 404,
      });
    if (url.pathname.endsWith('/jobs/billing-reminder-staging-v1'))
      return Response.json(
        {
          fingerprint: 'f'.repeat(64),
          correlation: 'a'.repeat(64),
          startedAt: firstFailure,
          leaseUntil: firstFailure + hour,
          lastFailure: { reason: 'provider-unreachable' },
        },
        { headers: { etag: '"reminder"' } },
      );
    if (url.searchParams.get('prefix') === 'accounts/')
      return Response.json({ blobs: [] });
    throw Error('Unexpected fixture request.');
  });
  try {
    const runtime = createStagingRuntime({
      SCRATCHTREE_DEXIE_DATABASE_URL: 'https://example.dexie.cloud',
      SCRATCHTREE_PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_fixture',
      SCRATCHTREE_PADDLE_SANDBOX_WEBHOOK_SECRET: 'fixture',
    });
    expect(await runtime.reconcile!()).toBe(
      'events complete, accounts complete, reminders unresolved',
    );
    expect(
      fetched.some((path) =>
        path.endsWith('/jobs/billing-reminder-staging-v1'),
      ),
    ).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('does not expose an unrecognized provider response as a diagnostic', async () => {
  const send = reminders.createStagingReminderTransport(
    're_fixture',
    async () => new Response('private provider response'),
  );
  await expect(
    send(reminders.renderStagingReminder(candidate), 'fixture'),
  ).rejects.toThrow('Staging reminder provider acceptance was not confirmed.');
});

it('keeps the account service available when the reminder credential is invalid', async () => {
  vi.stubEnv(
    'NETLIFY_BLOBS_CONTEXT',
    Buffer.from(
      JSON.stringify({ siteID: 'fixture', token: 'fixture' }),
    ).toString('base64'),
  );
  try {
    const runtime = createStagingRuntime({
      SCRATCHTREE_DEXIE_DATABASE_URL: 'https://example.dexie.cloud',
      SCRATCHTREE_PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_fixture',
      SCRATCHTREE_PADDLE_SANDBOX_WEBHOOK_SECRET: 'fixture',
      SCRATCHTREE_STAGING_SUBJECTS: 'fixture@example.test',
      SCRATCHTREE_REMINDER_TEST_SUBJECT: 'fixture@example.test',
      SCRATCHTREE_REMINDER_TEST_KIND: 'renewal-failed',
      SCRATCHTREE_REMINDER_RESEND_KEY: 'invalid',
    });
    const response = await runtime.handle(
      new Request('https://fixture.example.test/no-account-route'),
    );
    expect(response.status).toBe(404);
  } finally {
    vi.unstubAllEnvs();
  }
});
