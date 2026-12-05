import { verify } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { PersistentSession } from '../../src/lib/sync/session';
import type { StagingGrant } from '../../src/lib/sync/staging-account';

test('a reopened paid account renews its token before releasing queued notes', async ({
  context,
  page,
}) => {
  const databaseUrl = 'https://scratchtree-refresh-fixture.dexie.cloud';
  const accountUrl = 'https://account-fixture.example.invalid';
  const subject = 'fixture@example.invalid';
  const queued = 'Note saved with sync paused';
  const hour = 3_600_000;
  const originalExpiry = Date.now() + hour;
  const reopenedAt = originalExpiry + 1_000;
  const originalToken = 'original-access';
  const freshToken = 'renewed-access';
  const refreshToken = 'synthetic-refresh';
  const otpId = 'synthetic-otp';
  const otp = '123456';
  const grants: (string | null)[] = [];
  const tokenRequests: string[] = [];
  const uploads: { granted: boolean; token: string | null }[] = [];
  const prematureTransport: string[] = [];
  let devicePublicKey: string | undefined;
  let revision = 0;
  let reopenedAccount = false;
  let allowSync = false;
  let statusGranted = false;

  await context.routeWebSocket(
    /^wss:\/\/scratchtree-refresh-fixture\.dexie\.cloud\//,
    (socket) => {
      if (reopenedAccount && !statusGranted) prematureTransport.push('socket');
      return socket.close();
    },
  );
  await context.route(
    /https:\/\/(scratchtree-refresh-fixture\.dexie\.cloud|account-fixture\.example\.invalid)\//,
    async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      const headers = {
        'Access-Control-Allow-Origin':
          (await request.headerValue('origin')) ?? 'null',
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      };
      if (request.method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers });
        return;
      }
      const input = request.postDataJSON();
      const token = await request.headerValue('authorization');

      if (pathname === '/token') {
        const renewal = input.grant_type === 'refresh_token';
        tokenRequests.push(input.grant_type);
        if (!renewal) {
          expect(input).toMatchObject({
            grant_type: 'otp',
            otp_id: otpId,
            otp,
          });
          devicePublicKey = input.public_key;
        } else {
          const signed =
            devicePublicKey &&
            input.refresh_token === refreshToken &&
            input.time_stamp === reopenedAt &&
            input.signing_algorithm === 'RSASSA-PKCS1-v1_5' &&
            verify(
              'sha256',
              Buffer.from(refreshToken + input.time_stamp),
              devicePublicKey,
              Buffer.from(input.signature, 'base64'),
            );
          if (!signed) {
            await route.fulfill({ status: 401, headers });
            return;
          }
        }
        await route.fulfill({
          headers,
          json: {
            type: 'tokens',
            accessToken: renewal ? freshToken : originalToken,
            refreshToken,
            accessTokenExpiration: renewal ? reopenedAt + hour : originalExpiry,
            refreshTokenExpiration: reopenedAt + 24 * hour,
            userType: 'eval',
            claims: { sub: subject, email: subject },
          },
        });
        return;
      }

      if (pathname === '/api/account/status') {
        grants.push(token);
        if (token !== 'Bearer ' + freshToken) {
          await route.fulfill({ status: 401, headers });
          return;
        }
        statusGranted = allowSync;
        await route.fulfill({
          headers,
          json: {
            subject,
            email: subject,
            state: allowSync ? 'paid' : 'expired',
            canSync: allowSync,
            accessUntil: new Date(
              reopenedAt + (allowSync ? hour : -hour),
            ).toISOString(),
            retainUntil: null,
            automaticUpdates: allowSync,
            version: allowSync ? 2 : 1,
            serverTime: new Date(reopenedAt).toISOString(),
          },
        });
        return;
      }

      if (reopenedAccount && !statusGranted) prematureTransport.push(pathname);
      if (pathname.startsWith('/my/')) {
        // This proof ends at SDK upload. The fixture has no REST read model.
        await route.fulfill({ status: 404, headers });
        return;
      }
      expect(pathname).toBe('/sync');
      if (JSON.stringify(input.changes ?? []).includes(queued))
        uploads.push({ granted: statusGranted, token });
      await route.fulfill({
        headers,
        json: {
          dbId: 'synthetic',
          serverRevision: String(++revision),
          schema: input.schema,
          changes: [],
          realms: token ? [subject] : [],
          inviteRealms: [],
        },
      });
    },
  );

  await page.goto('/?fixture');
  const names = await page.evaluate(
    async ({ databaseUrl, subject, queued, otpId, otp }) => {
      const databasePath = '/src/lib/sync/database.ts';
      const intentsPath = '/src/lib/sync/intents.ts';
      const activationPath = '/src/lib/sync/detached.ts';
      const { ScratchtreeDatabase } = await import(
        /* @vite-ignore */ databasePath
      );
      const { libraryIdForUser } = await import(/* @vite-ignore */ intentsPath);
      const { setActivation } = await import(/* @vite-ignore */ activationPath);
      const cloudName = 'refresh-' + crypto.randomUUID();
      const localName = cloudName + '-local';
      const initial = new ScratchtreeDatabase({ name: cloudName, databaseUrl });
      initial.cloud.configure({ databaseUrl, blobMode: 'lazy' });
      await initial.open();
      await initial.cloud.login({ grant_type: 'otp', otpId, otp });
      await initial.cloud.sync({ purpose: 'pull', wait: true });
      initial.close();

      // Create a durable SDK mutation while the saved account's sync is paused.
      const cached = new ScratchtreeDatabase({
        name: cloudName,
        databaseUrl,
        cacheOnly: true,
      });
      await cached.open();
      const account = await libraryIdForUser(subject);
      const epoch = 'refresh-epoch';
      await cached.libraries.add({ id: account, epoch });
      await cached.notes.add({
        id: crypto.randomUUID(),
        epoch,
        markdown: queued,
        kind: 'note',
        color: null,
        done: false,
        createdAt: 1,
        updatedAt: 1,
        placement: {
          parentId: null,
          deletedAt: null,
          restoreParentId: null,
          restoreIndex: null,
        },
      });
      cached.close();

      const local = new ScratchtreeDatabase({ name: localName });
      await local.open();
      await setActivation(local, {
        version: 1,
        mode: 'attached',
        cleanupNeeded: false,
        account,
        baseline: null,
      });
      local.close();
      return { cloudName, localName };
    },
    { databaseUrl, subject, queued, otpId, otp },
  );

  await page.close();
  reopenedAccount = true;
  const reopened = await context.newPage();
  // Expire the access token without replacing Date objects in IndexedDB.
  await reopened.addInitScript((now) => {
    Date.now = () => now;
  }, reopenedAt);
  await reopened.goto('/?fixture');
  const session = await reopened.evaluateHandle(
    async ({ databaseUrl, accountUrl, names }): Promise<PersistentSession> => {
      const sessionPath = '/src/lib/sync/session.ts';
      const { PersistentSession } = await import(
        /* @vite-ignore */ sessionPath
      );
      return PersistentSession.open({
        ...names,
        databaseUrl,
        accountUrl,
        files: {
          chooseRead: async () => null,
          chooseWrite: async () => null,
          writeSafety: async () => {},
        },
      });
    },
    { databaseUrl, accountUrl, names },
  );

  try {
    await expect.poll(() => grants[0]).toBe('Bearer ' + freshToken);
    expect(
      await session.evaluate(async (session) => {
        const grantResult = Promise.withResolvers<StagingGrant>();
        const unsubscribe = session.billing!.subscribe((status) => {
          if (status) grantResult.resolve(status);
        });
        const grant = await grantResult.promise;
        unsubscribe();
        const workspace = await session.repository.loadWorkspace();
        return {
          authenticated: session.auth.state.authenticated,
          canSync: grant.canSync,
          note: workspace.items[0]?.markdown,
        };
      }),
    ).toEqual({ authenticated: true, canSync: false, note: queued });
    expect(uploads).toEqual([]);
    expect(prematureTransport).toEqual([]);
    expect(tokenRequests).toEqual(['otp', 'refresh_token']);

    allowSync = true;
    await session.evaluate((session) => session.billing!.refresh());
    await expect.poll(() => uploads.length).toBeGreaterThan(0);
    expect(uploads).toEqual(
      uploads.map(() => ({ granted: true, token: 'Bearer ' + freshToken })),
    );
    expect(grants).toEqual(['Bearer ' + freshToken, 'Bearer ' + freshToken]);
    expect(prematureTransport).toEqual([]);
    expect(tokenRequests.filter((grant) => grant !== 'refresh_token')).toEqual([
      'otp',
    ]);
  } finally {
    await session.evaluate((session) => session.close());
  }
});
