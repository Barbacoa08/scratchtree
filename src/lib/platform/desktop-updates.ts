import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { copyMarkdown } from './actions';
import {
  observeMacAutomaticUpdates,
  type AutomaticDesktopUpdate,
  type DesktopUpdateAccess,
  type DesktopUpdateSchedule,
} from './desktop-update-policy';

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
  observeAutomatic?(
    listener: (check: AutomaticDesktopUpdate) => void,
  ): DesktopUpdateSchedule;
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
  observeAccess: (
    listener: (access: DesktopUpdateAccess) => void,
  ) => () => void,
  refreshBilling: (account: string) => Promise<void>,
): DesktopUpdatePort {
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
    observeAutomatic(listener) {
      let schedule: DesktopUpdateSchedule | undefined;
      let stopped = false;
      void invoke<boolean>('desktop_update_channel_available')
        .then((available) => {
          if (available !== true || stopped) return;
          schedule = observeMacAutomaticUpdates(
            observeAccess,
            (account) =>
              invoke<boolean>('desktop_update_alpha_eligible', { account }),
            refreshBilling,
            listener,
          );
        })
        .catch(() => {});
      return {
        resume: () => schedule?.resume(),
        stop() {
          stopped = true;
          schedule?.stop();
        },
      };
    },
  };
}
