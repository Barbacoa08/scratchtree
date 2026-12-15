import {
  observeMacAutomaticUpdates,
  type DesktopUpdateAccess,
} from '../../src/lib/platform/desktop-update-policy';
import type { DesktopUpdatePort } from '../../src/lib/platform/desktop-updates';
import type { MemoryRepository } from './memory';

export function fixtureDesktopUpdates(
  platform: string | null,
  repository: MemoryRepository,
): DesktopUpdatePort {
  const evidence = {
    installed: [] as string[],
    copied: [] as string[],
    draftsAtInstall: [] as string[],
    checks: 0,
    published: [] as (string | null)[],
    publications: 0,
  };
  let requestCheck: (() => void) | undefined;
  let observeAccess: ((access: DesktopUpdateAccess) => void) | undefined;
  let settleCheck: (() => void) | undefined;
  let settleLoad: (() => void) | undefined;
  let settlePublication: (() => void) | undefined;
  let settleInstall: ((error?: unknown) => void) | undefined;
  const test = Object.assign(evidence, {
    holdCheck: platform === 'mac-held' || platform === 'mac-loading',
    paidUntil: null as number | null,
    holdPublication: false,
    failCheck: false,
    manualCheck: () => requestCheck?.(),
    setEligible: (eligible: boolean) =>
      observeAccess?.(
        eligible ? { mode: 'alpha', account: 'alpha-account' } : null,
      ),
    finishCheck: () => settleCheck?.(),
    finishLoad: () => settleLoad?.(),
    finishPublication: () => settlePublication?.(),
    holdInstall: false,
    failCopy: false,
    finishInstall(outcome: boolean | 'manual-recovery' | 'bundle-changed') {
      settleInstall?.(
        outcome === 'manual-recovery'
          ? {
              code: 'update_manual_recovery',
              message:
                'The prior app is in a recovery folder. Use the manual DMG to reinstall if needed.',
            }
          : outcome === 'bundle-changed'
            ? { code: 'update_bundle_changed' }
            : outcome
              ? new Error('Synthetic installer failure')
              : undefined,
      );
    },
  });
  if (platform === 'mac-loading') {
    repository.delayLoad = new Promise((resolve) => {
      settleLoad = resolve;
    });
  }
  Object.assign(window, { __desktopUpdateTest: test });
  return {
    checkOnMount: platform === 'arch',
    onManualCheck(listener: () => void) {
      requestCheck = listener;
      return Promise.resolve(() => {
        requestCheck = undefined;
      });
    },
    observeAutomatic(listener) {
      return observeMacAutomaticUpdates(
        (notify) => {
          observeAccess = notify;
          if (platform === 'mac-billing')
            notify({
              mode: 'billing',
              account: 'buyer',
              paidUntil: test.paidUntil,
            });
          else test.setEligible(platform === 'mac' || platform === 'mac-held');
          return () => {
            observeAccess = undefined;
          };
        },
        async (account) =>
          observeAccess?.({
            mode: 'billing',
            account,
            paidUntil: test.paidUntil,
          }),
        listener,
      );
    },
    async check() {
      evidence.checks++;
      if (test.holdCheck)
        await new Promise<void>((resolve) => {
          settleCheck = resolve;
        });
      if (test.failCheck) throw new Error('Synthetic network failure');
      const offer =
        !platform || ['none', 'mac-current'].includes(platform)
          ? null
          : {
              version: '0.2.9',
              platform:
                platform === 'arch' ? ('arch' as const) : ('mac' as const),
              notes: 'Synthetic release notes.',
            };
      return {
        offer,
        async publish() {
          evidence.publications++;
          if (test.holdPublication)
            await new Promise<void>((resolve) => {
              settlePublication = resolve;
            });
          evidence.published.push(offer?.version ?? null);
        },
      };
    },
    async install(version) {
      evidence.installed.push(version);
      evidence.draftsAtInstall = repository.snapshot.drafts.map(
        (draft) => draft.markdown,
      );
      if (test.holdInstall)
        await new Promise<void>((resolve, reject) => {
          settleInstall = (error) => {
            settleInstall = undefined;
            if (error) reject(error);
            else resolve();
          };
        });
    },
    async copyCommand(command) {
      if (test.failCopy) throw new Error('Synthetic clipboard failure');
      evidence.copied.push(command);
    },
  };
}
