import { cloudConfiguration } from '../sync/configuration';
import {
  liveAccount,
  liveEditor,
  liveCatalogProtocol,
  recordProtocol,
} from '../sync/production';
import type { syncProfile } from '../sync/sync-profile';

// Vite supplies the same build mode to the app and its workers. Neither URL
// parameters nor a stored profile can select the production issuer.
const mode = import.meta.env?.MODE;
export const nativeRelease = mode === 'mac-sync';
export const webRelease = mode === 'public-web-sync';
export const catalogRelease = nativeRelease || webRelease;
export const nativeCatalog = nativeRelease || mode === 'native-catalog';
export const webCatalog = webRelease || mode === 'public-web-catalog';
export const releaseLibrary = 'scratchtree-catalog-v1';

// The offline operator is a separate entry point. It never opens an editor
// database, and no Vite app mode enables frozen-source reads on production.
export const transferOperator = mode === 'scratchtree-transfer-operator';
export const liveServices = catalogRelease || transferOperator;

export function permittedIssuer(origin: string) {
  return (origin === cloudConfiguration.databaseUrl) === liveServices;
}

export function verifyReleaseProfile(
  profile: typeof syncProfile,
  origin: string,
) {
  if (
    !catalogRelease ||
    (webRelease && origin !== liveEditor) ||
    profile?.databaseUrl !== cloudConfiguration.databaseUrl ||
    profile.accountUrl !== liveAccount ||
    profile.register !== true ||
    (profile.policy.protocol !== liveCatalogProtocol &&
      profile.policy.protocol !== recordProtocol) ||
    profile.policy.catalog !== true ||
    profile.policy.setup !== true ||
    profile.policy.billing !== true ||
    !/^[a-f0-9]{64}$/.test(profile.policy.id)
  )
    throw Error('This build cannot open this Scratchtree profile.');
}
