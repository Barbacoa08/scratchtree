// Keep one editor for the lifetime of its local profile. In particular, a
// concurrent sign-in must never race a previous window clearing the SDK cache.
export function acquireEditor(
  signal: AbortSignal,
): Promise<(() => Promise<void>) | null> {
  if (!navigator.locks)
    throw Error('This browser cannot safely open the local editor.');
  return new Promise((resolve, reject) => {
    const request: Promise<void> = navigator.locks.request(
      'scratchtree-local-editor',
      { ifAvailable: true },
      (lock) => {
        signal.throwIfAborted();
        if (!lock) {
          resolve(null);
          return;
        }
        return new Promise<void>((release) => {
          resolve(() => {
            release();
            return request;
          });
        });
      },
    );
    void request.catch(reject);
  });
}
