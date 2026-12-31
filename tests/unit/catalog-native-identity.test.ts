import { test, expect } from 'vitest';
import { checkNativeCatalog } from '../../src/lib/catalog/native-identity';

test('each embedded catalog mode requires its own disposable identity', () => {
  const base = 'tech.barbajoe.scratchtree';
  const suffix = '0123456789abcdef'.repeat(2);
  for (const sync of [true, false]) {
    const prefix = base + (sync ? '.catalogsync' : '.scale');
    const other = base + (sync ? '.scale' : '.catalogsync');
    expect(() => checkNativeCatalog(prefix + suffix, sync)).not.toThrow();
    for (const value of [
      base,
      base + '.preview',
      other + suffix,
      prefix,
      prefix + suffix.slice(1),
      prefix + suffix + '0',
      prefix + suffix.toUpperCase(),
    ]) {
      expect(() => checkNativeCatalog(value, sync)).toThrow();
    }
  }
});
