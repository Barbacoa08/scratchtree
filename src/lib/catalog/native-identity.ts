import { nativeRelease } from './build-policy';

// The host checks the embedded frontend before creating a window.
// Recheck its identity before selecting storage or opening credentials.
export function checkNativeCatalog(id: string, sync: boolean) {
  if (nativeRelease) {
    if (!sync || id !== 'tech.barbajoe.scratchtree')
      throw Error('Use the signed Scratchtree application.');
    return;
  }
  const expected = sync
    ? /^tech\.barbajoe\.scratchtree\.catalogsync[a-f0-9]{32}$/
    : /^tech\.barbajoe\.scratchtree\.scale[a-f0-9]{32}$/;
  if (!expected.test(id))
    throw Error('Use the matching disposable catalog test app.');
}

export async function requireNativeCatalog(sync: boolean) {
  const { getIdentifier } = await import('@tauri-apps/api/app');
  checkNativeCatalog(await getIdentifier(), sync);
}
