import { test, expect } from 'vitest';
import { nativeText } from '../../src/lib/catalog/native-export';
test('native catalog export preserves UTF-8 across page and IPC boundaries', async () => {
  const source = 'a'.repeat(256 * 1024 - 1) + '🌲雪'.repeat(200000);
  const bytes = new TextEncoder().encode(source);
  async function* parts() {
    yield bytes.subarray(0, 256 * 1024 + 2);
    yield bytes.subarray(256 * 1024 + 2);
  }
  let result = '';
  for await (const part of nativeText(parts())) {
    expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(
      1024 * 1024,
    );
    result += part;
  }
  expect(result).toBe(source);
});
test('an incomplete final codepoint prevents native publication', async () => {
  async function* parts() {
    yield Uint8Array.of(0xe2, 0x82);
  }
  await expect(nativeText(parts()).next()).rejects.toThrow();
});
