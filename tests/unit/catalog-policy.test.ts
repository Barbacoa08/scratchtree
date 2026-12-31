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
