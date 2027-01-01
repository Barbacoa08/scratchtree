import { test, expect } from 'vitest';
import {
  catalogSyncConfig,
  liveSyncConfig,
  nativeCatalogSyncConfig,
  stagingSyncConfig,
} from '../../scripts/staging-sync.mjs';
const env = {
  SCRATCHTREE_STAGING_DATABASE_URL: 'https://fixture.dexie.cloud',
  SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://catalog.invalid',
};
test('the isolated editor requires explicit sync selection and its own worker policy', () => {
  expect(catalogSyncConfig(env)).toBeNull();
  expect(() => catalogSyncConfig({ SCRATCHTREE_CATALOG_SYNC: '1' })).toThrow();
  const policy = catalogSyncConfig({ ...env, SCRATCHTREE_CATALOG_SYNC: '1' });
  expect(policy?.register).toBe(false);
  expect(policy?.policy.id).not.toBe(stagingSyncConfig(env)?.policy.id);
  expect(policy?.policy.catalog).toBe(true);
});

test('record sync changes the Catalog network identity and keeps the same storage and service settings', () => {
  const selected = {
    ...env,
    SCRATCHTREE_CATALOG_SYNC: '1',
    SCRATCHTREE_NATIVE_CATALOG_SYNC: '1',
    SCRATCHTREE_STAGING_REGISTRATION: 'off',
  };
  const record = { SCRATCHTREE_RECORD_SYNC: '1' };
  for (const [configure, settings, protocol] of [
    [catalogSyncConfig, selected, 6],
    [catalogSyncConfig, { ...selected, SCRATCHTREE_CATALOG_SETUP: '1' }, 6],
    [nativeCatalogSyncConfig, selected, 6],
    [liveSyncConfig, {}, 7],
  ] as const) {
    const original = configure(settings)!;
    const candidate = configure({ ...settings, ...record })!;
    expect(original.policy.protocol).toBe(protocol);
    expect(candidate.policy.protocol).toBe(8);
    expect(candidate.policy.id).not.toBe(original.policy.id);
    expect(candidate).toEqual({
      ...original,
      policy: { ...original.policy, protocol: 8, id: candidate.policy.id },
    });
    expect(configure({ ...settings, SCRATCHTREE_RECORD_SYNC: '0' })).toEqual(
      original,
    );
  }
  expect(catalogSyncConfig({ ...env, ...record })).toBeNull();
  expect(nativeCatalogSyncConfig({ ...env, ...record })).toBeNull();
  expect(stagingSyncConfig({ ...env, ...record })).toEqual(
    stagingSyncConfig(env),
  );
  expect(() => liveSyncConfig({ ...env, ...record })).toThrow();
});

test('test-only trial setup changes the network policy without changing the local store', () => {
  const config = { ...env, SCRATCHTREE_CATALOG_SYNC: '1' };
  const existing = catalogSyncConfig(config)!;
  const trial = catalogSyncConfig({
    ...config,
    SCRATCHTREE_CATALOG_SETUP: '1',
  })!;
  expect(trial.policy.id).not.toEqual(existing.policy.id);
  expect(trial.policy.protocol).toBe(6);
  expect(existing.policy.protocol).toBe(6);
  expect(trial.storageId).toBe(existing.storageId);
  expect(trial.storageId).toBe(
    '0d5360daff934fbdc6237e5f3946e77e924758def120bea551208702b7e61f76',
  );
  expect(trial.register).toBe(true);
  expect(
    catalogSyncConfig({
      ...config,
      SCRATCHTREE_CATALOG_SETUP: '1',
      SCRATCHTREE_STAGING_REGISTRATION: 'off',
    })?.register,
  ).toBe(false);
});

test('native catalog sync needs separate explicit opt-in and refuses setup or service overlap', () => {
  const web = { ...env, SCRATCHTREE_CATALOG_SYNC: '1' };
  expect(nativeCatalogSyncConfig(web)).toBeNull();
  const selected = {
    ...env,
    SCRATCHTREE_NATIVE_CATALOG_SYNC: '1',
    SCRATCHTREE_STAGING_REGISTRATION: 'off',
  };
  expect(nativeCatalogSyncConfig(selected)).toEqual(catalogSyncConfig(web));
  for (const change of [
    { SCRATCHTREE_CATALOG_SETUP: '1' },
    { SCRATCHTREE_STAGING_REGISTRATION: undefined },
    { SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://other.dexie.cloud' },
    { SCRATCHTREE_STAGING_ACCOUNT_URL: 'https://dexie.cloud' },
    { SCRATCHTREE_STAGING_DATABASE_URL: 'http://fixture.dexie.cloud' },
  ]) {
    expect(() => nativeCatalogSyncConfig({ ...selected, ...change })).toThrow();
  }
});
