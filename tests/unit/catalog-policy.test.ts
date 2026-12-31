import { test, expect } from 'vitest';
import {
  catalogSyncConfig,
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

test('test-only trial setup changes the network policy without changing the local store', () => {
  const config = { ...env, SCRATCHTREE_CATALOG_SYNC: '1' };
  const existing = catalogSyncConfig(config)!;
  const trial = catalogSyncConfig({
    ...config,
    SCRATCHTREE_CATALOG_SETUP: '1',
  })!;
  expect(trial.policy.id).not.toEqual(existing.policy.id);
  expect(trial.policy.protocol).toBe(5);
  expect(existing.policy.protocol).toBe(5);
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
