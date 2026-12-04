import { expect, it, vi } from 'vitest';
import type { UserLogin } from 'dexie-cloud-addon';
import { renewAccountToken } from '../../src/lib/sync/account-token';

it('releases the account check on abort and ignores a late signature', async () => {
  let finish!: (value: ArrayBuffer) => void;
  const signing = new Promise<ArrayBuffer>((resolve) => {
    finish = resolve;
  });
  const signer = vi.spyOn(crypto.subtle, 'sign').mockReturnValue(signing);
  const request = vi.fn<typeof fetch>();
  const controller = new AbortController();
  try {
    const outcome = renewAccountToken(
      'https://fixture.dexie.cloud',
      {
        isLoggedIn: true,
        userId: 'example',
        nonExportablePrivateKey: { extractable: false },
        refreshToken: 'fixture',
      } as UserLogin,
      () => {},
      controller.signal,
      request,
    );
    controller.abort(new Error('deadline'));
    await expect(outcome).rejects.toThrow('deadline');
    finish(new ArrayBuffer(32));
    await signing;
    expect(request).not.toHaveBeenCalled();
  } finally {
    finish(new ArrayBuffer(32));
    signer.mockRestore();
  }
});
