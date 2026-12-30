import { expect, test } from '@playwright/test';

test('a saved cloud cache opens without transport and keeps paused changes queued', async ({
  context,
  page,
}) => {
  const databaseUrl = 'https://cache-fixture.example.invalid';
  const subject = 'fixture@example.invalid';
  const pausedRequests: string[] = [];
  const expiryRequests: string[] = [];
  const sent: unknown[] = [];
  let phase = 'seed';
  let revision = 0;
  await page.exposeFunction('testCachePhase', (next: string) => (phase = next));
  await context.route(databaseUrl + '/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (phase === 'paused') pausedRequests.push(request.method() + ' ' + path);
    if (phase === 'logout') expiryRequests.push(request.method() + ' ' + path);
    const headers = {
      'Access-Control-Allow-Origin':
        (await request.headerValue('origin')) ?? 'null',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    if (path === '/token') {
      await route.fulfill({
        headers,
        json: {
          type: 'tokens',
          accessToken: 'synthetic-access',
          refreshToken: 'synthetic-refresh',
          accessTokenExpiration: new Date(Date.now() + 86400000).toISOString(),
          userType: 'eval',
          claims: { sub: subject, email: subject },
        },
      });
      return;
    }
    expect(path).toBe('/sync');
    const input = request.postDataJSON();
    if (phase === 'renewed') sent.push(input.changes);
    await route.fulfill({
      headers,
      json: {
        dbId: 'fixture-db',
        serverRevision: String(++revision),
        schema: input.schema,
        changes: [],
        realms: (await request.headerValue('authorization')) ? [subject] : [],
        inviteRealms: [],
      },
    });
  });
  await page.goto('/?fixture');
  const result = await page.evaluate(
    async ({ databaseUrl, subject }) => {
      const setPhase = (
        window as unknown as { testCachePhase(s: string): Promise<void> }
      ).testCachePhase;
      const path = '/src/lib/sync/database.ts';
      const { ScratchtreeDatabase } = await import(/* @vite-ignore */ path);
      const name = 'cache-only-' + crypto.randomUUID();
      const initial = new ScratchtreeDatabase({ name, databaseUrl });
      initial.cloud.configure({ databaseUrl, blobMode: 'lazy' });
      await initial.open();
      await initial.cloud.login({ grant_type: 'otp', email: subject });
      await initial.cloud.sync({ purpose: 'pull', wait: true });
      await initial.libraries.add({
        id: 'queued-library',
        epoch: 'exact-epoch',
      });
      initial.close();

      await setPhase('paused');
      const offline = new ScratchtreeDatabase({
        name,
        databaseUrl,
        cacheOnly: true,
      });
      await offline.open();
      await offline.libraries.add({
        id: 'paused-library',
        epoch: 'exact-paused-epoch',
      });
      const owner = (await offline.libraries.get('paused-library')).owner;
      const offlineUser = offline.cloud.currentUser.getValue().userId;
      const offlineUrl = offline.cloud.options?.databaseUrl;
      // Give the SDK startup job time to publish any queued network work.
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      offline.close();

      await setPhase('renewed');
      const renewed = new ScratchtreeDatabase({ name, databaseUrl });
      renewed.cloud.configure({ databaseUrl, blobMode: 'lazy' });
      await renewed.open();
      await renewed.cloud.sync({ purpose: 'pull', wait: true });
      renewed.close();

      const sessionPath = '/src/lib/sync/session.ts';
      const { PersistentSession } = await import(
        /* @vite-ignore */ sessionPath
      );
      const intentsPath = '/src/lib/sync/intents.ts';
      const { libraryIdForUser } = await import(/* @vite-ignore */ intentsPath);
      const activationPath = '/src/lib/sync/detached.ts';
      const { readActivation, setActivation } = await import(
        /* @vite-ignore */ activationPath
      );
      const id = await libraryIdForUser(subject);
      const plain = new ScratchtreeDatabase({ name: name + '-local' });
      const expired = new ScratchtreeDatabase({
        name,
        databaseUrl,
        cacheOnly: true,
      });
      await expired.open();
      const noteId = crypto.randomUUID();
      await expired.libraries.add({ id, epoch: 'fixture-active-epoch' });
      await expired.notes.add({
        id: noteId,
        epoch: 'fixture-active-epoch',
        markdown: 'Unsent but durable',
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
      expired.close();
      await setActivation(plain, {
        version: 1,
        mode: 'attached',
        cleanupNeeded: false,
        account: id,
        baseline: null,
      });
      await setPhase('logout');
      const session = await PersistentSession.open({
        localName: plain.name,
        cloudName: name,
        databaseUrl,
        accountUrl: 'https://account-fixture.example.invalid',
        files: {
          chooseRead: async () => null,
          chooseWrite: async () => null,
          writeSafety: async () => {},
        },
        fetch: async () =>
          Response.json({
            subject,
            email: subject,
            state: 'expired',
            canSync: false,
            accessUntil: new Date(Date.now() - 10000).toISOString(),
            retainUntil: null,
            serverTime: new Date().toISOString(),
            automaticUpdates: false,
            version: 1,
          }),
      });
      await session.repository.loadWorkspace();
      await session.auth.signOut();
      // The two deliberately unrelated library IDs used for the paused-write
      // check cannot belong to this single-account Scratchtree profile.
      // Verify refusal first, then remove only those synthetic placeholders.
      const held = await readActivation(plain);
      await expired.open();
      const protectedRows = await expired.libraries.bulkGet([
        'queued-library',
        'paused-library',
        id,
      ]);
      if (
        held.mode !== 'attached' ||
        protectedRows.some((row: unknown) => !row) ||
        !(await expired.notes.get(['fixture-active-epoch', noteId]))
      )
        throw Error('Sign-out cleared an ambiguous cache.');
      await expired.libraries.bulkDelete(['queued-library', 'paused-library']);
      expired.close();
      await session.auth.signOut();
      const activation = await readActivation(plain);
      const detachedNote = (await session.repository.loadWorkspace()).items[0]
        ?.markdown;
      const authenticated = session.auth.state.authenticated;
      session.close();
      plain.close();
      return {
        owner,
        offlineUser,
        offlineUrl,
        mode: activation.mode,
        cleanupNeeded: activation.cleanupNeeded,
        authenticated,
        detachedNote,
      };
    },
    { databaseUrl, subject },
  );
  expect(pausedRequests).toEqual([]);
  expect(expiryRequests).toEqual([]);
  expect(result).toEqual({
    owner: subject,
    offlineUser: subject,
    offlineUrl: '',
    mode: 'detached',
    cleanupNeeded: false,
    authenticated: false,
    detachedNote: 'Unsent but durable',
  });
  expect(JSON.stringify(sent)).toContain('queued-library');
  expect(JSON.stringify(sent)).toContain('paused-library');
});
