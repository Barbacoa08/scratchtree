import { afterEach, expect, it, vi } from 'vitest';
import { liveSyncConfig } from '../../scripts/staging-sync.mjs';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { liveEditor } from '../../src/lib/sync/production';
import { catalogInventory } from '../../src/lib/catalog/profile-inventory';
import { TransferHold } from '../../src/lib/platform/transfer-hold';

async function build(mode: string) {
  vi.resetModules();
  vi.stubEnv('MODE', mode);
  return import('../../src/lib/catalog/build-policy');
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});
const staging = 'https://test.dexie.cloud';
const live = cloudConfiguration.databaseUrl;
const profile = liveSyncConfig({});

it.each([
  'native-catalog',
  'public-web-catalog',
  'native-sync-probe',
  'public-web-staging',
  'production',
])(
  'disposable and ordinary builds cannot select production catalog storage or transport (%s)',
  async (mode) => {
    const policy = await build(mode);
    expect(policy.permittedIssuer(live)).toBe(false);
    expect(policy.permittedIssuer(staging)).toBe(true);
    expect(() => policy.verifyReleaseProfile(profile, liveEditor)).toThrow();
    const { CatalogDatabase } = await import('../../src/lib/catalog/database');
    expect(() => new CatalogDatabase(policy.releaseLibrary)).toThrow();
  },
);

it.each(['mac-sync', 'public-web-sync'])(
  'production catalog mode pins both services and its profile (%s)',
  async (mode) => {
    const policy = await build(mode);
    expect(policy.permittedIssuer(live)).toBe(true);
    expect(policy.permittedIssuer(staging)).toBe(false);
    expect(policy.transferOperator).toBe(false);
    expect(() =>
      policy.verifyReleaseProfile(profile, liveEditor),
    ).not.toThrow();
    expect(() =>
      policy.verifyReleaseProfile(
        liveSyncConfig({ SCRATCHTREE_RECORD_SYNC: '1' }),
        liveEditor,
      ),
    ).not.toThrow();
    for (const bad of [
      null,
      { ...profile, accountUrl: 'https://account.example.org' },
      { ...profile, databaseUrl: staging },
      { ...profile, policy: { ...profile.policy, billing: false } },
      { ...profile, policy: { ...profile.policy, protocol: 9 } },
      { ...profile, register: false },
    ])
      expect(() => policy.verifyReleaseProfile(bad, liveEditor)).toThrow();
    if (mode === 'public-web-sync')
      expect(() =>
        policy.verifyReleaseProfile(profile, liveEditor + '.example.org'),
      ).toThrow();
    else {
      const { checkNativeCatalog } =
        await import('../../src/lib/catalog/native-identity');
      expect(() =>
        checkNativeCatalog('tech.barbajoe.scratchtree', true),
      ).not.toThrow();
      expect(() =>
        checkNativeCatalog('tech.barbajoe.scratchtree.preview', true),
      ).toThrow();
      expect(() =>
        checkNativeCatalog('tech.barbajoe.scratchtree', false),
      ).toThrow();
    }
    const { CatalogDatabase } = await import('../../src/lib/catalog/database');
    expect(
      () => new CatalogDatabase('scratchtree-synthetic-catalog-test'),
    ).toThrow();
    const db = new CatalogDatabase(policy.releaseLibrary);
    expect(db.isOpen()).toBe(false);
  },
);

it('the private transfer build cannot open a release editor', async () => {
  const policy = await build('scratchtree-transfer-operator');
  expect(policy.transferOperator).toBe(true);
  expect(policy.permittedIssuer(live)).toBe(true);
  expect(policy.permittedIssuer(staging)).toBe(false);
  expect(() => policy.verifyReleaseProfile(profile, liveEditor)).toThrow();
});

it('a release profile refuses every old or foreign Scratchtree store before opening', async () => {
  const { releaseLibrary } = await build('mac-sync');
  vi.stubGlobal('indexedDB', { databases: vi.fn() });
  const host = new URL(live).hostname;
  const inventory = (...names: string[]) =>
    catalogInventory(releaseLibrary, host, 'unknown', async () =>
      names.map((name) => ({ name })),
    );
  for (const old of [
    'scratchtree-local-v8',
    'scratchtree-cloud-v8',
    'scratchtree-cloud-v8-recovery',
    'scratchtree-synthetic-v8-source',
    'scratchtree-synthetic-cloud-v8',
    'scratchtree-future',
  ])
    for (const other of [[], [releaseLibrary]])
      await expect(inventory(...other, old)).rejects.toBeInstanceOf(
        TransferHold,
      );
  expect(
    await inventory(
      releaseLibrary,
      'scratchtree-catalog-identity-v2-' + host,
      'other-app',
    ),
  ).toEqual({ companions: [], retainedCache: false });
});
