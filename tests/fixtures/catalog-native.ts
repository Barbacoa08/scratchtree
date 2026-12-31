import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';

// The native frontend still uses browser storage, Web Locks, and the real
// account SDK. Only the host IPC and the device identity are synthetic.
export async function installNativeAccount(page: Page) {
  const identifier =
    'tech.barbajoe.scratchtree.catalogsync' + randomUUID().replaceAll('-', '');
  await page.context().addInitScript((identifier) => {
    Object.defineProperty(navigator, 'platform', {
      value: 'MacIntel',
      configurable: true,
    });
    let checks = 0;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' } },
        transformCallback: () => 0,
        async invoke(command: string, args?: { catalog?: boolean }) {
          switch (command) {
            case 'claim_profile':
              if (!args?.catalog) throw Error('Expected a Catalog profile.');
              return true;
            case 'plugin:app|identifier':
              if (++checks === 2 && sessionStorage.getItem('delay-resume')) {
                sessionStorage.removeItem('delay-resume');
                // Hold only the saved-session identity check. No SDK or
                // platform credential store has opened at this point.
                await new Promise<void>((resolve) => {
                  window.addEventListener('release-resume', () => resolve(), {
                    once: true,
                  });
                });
              }
              return identifier;
          }
        },
      },
    });
  }, identifier);
}
