import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { copyMarkdown } from './actions';
import { observeAutomaticUpdates } from './desktop-update-policy';

export type DesktopUpdateOffer = {
  platform: 'mac' | 'arch';
  version: string;
  notes: string | null;
};

export type DesktopUpdateDiscovery = {
  offer: DesktopUpdateOffer | null;
  publish?(): Promise<void>;
};

export type DesktopUpdateWorkspace = {
  ready: boolean;
  blocked: boolean;
  beforeInstall(): Promise<'ready' | 'blocked' | 'save-failed'>;
  focusStream(): void;
};

export type DesktopUpdatePort = {
  check(): Promise<DesktopUpdateDiscovery>;
  install(version: string): Promise<void>;
  copyCommand(command: string): Promise<void>;
  onManualCheck?(listener: () => void): Promise<() => void>;
  subscribeAutomatic?(listener: (eligible: boolean) => void): () => void;
  canCheckAutomatically?(): Promise<boolean>;
  checkOnMount?: boolean;
};

export const desktopUpdatePort: DesktopUpdatePort = {
  check: async () => ({
    offer: await invoke('desktop_update_check', { request: '' }),
  }),
  install: (version) => invoke('desktop_update_install', { version }),
  copyCommand: copyMarkdown,
};

export function macDesktopUpdates(
  observeAccount: (listener: (account: string | null) => void) => () => void,
): DesktopUpdatePort {
  let activeAccount: string | null = null;
  const checkGrant = (account: string) =>
    invoke<boolean>('desktop_update_alpha_eligible', { account });
  return {
    ...desktopUpdatePort,
    async check() {
      const request = crypto.randomUUID();
      const offer = await invoke<DesktopUpdateOffer | null>(
        'desktop_update_check',
        { request },
      );
      return {
        offer,
        publish: () => invoke('desktop_update_publish_offer', { request }),
      };
    },
    async onManualCheck(listener) {
      const stop = await listen('scratchtree-check-for-updates', listener, {
        target: 'main',
      });
      try {
        await invoke('desktop_update_menu_ready');
        return stop;
      } catch (error) {
        stop();
        throw error;
      }
    },
    subscribeAutomatic: (listener) =>
      observeAutomaticUpdates(
        (notify) =>
          observeAccount((account) => {
            activeAccount = account;
            notify(account);
          }),
        checkGrant,
        listener,
      ),
    async canCheckAutomatically() {
      const account = activeAccount;
      return (
        !!account && (await checkGrant(account)) && activeAccount === account
      );
    },
  };
}
