import {
  archiveCloud,
  migrateCloud,
  verifyMigrationBackup,
} from '../../src/lib/catalog/cloud-migration';
import { openCatalogIdentity } from '../../src/lib/catalog/cloud-identity';
import { catalogGrantService } from '../../src/lib/catalog/cloud-account-grant';
import { check } from '../../src/lib/catalog/transfer-validation';
export { original, personalBackup } from './catalog-pilot';

const account = 'fixture-user';
const issuer =
  'https://invalid-synthetic-scratchtree-database-with-a-label-longer-than-63-characters.dexie.cloud';

type Access = Parameters<typeof archiveCloud>[0];
async function withAccount<T>(operation: (access: Access) => Promise<T>) {
  const { signal } = new AbortController();
  const identity = await openCatalogIdentity(issuer, signal);
  const prompts = identity.login.userInteraction.subscribe((prompt) => {
    if (prompt?.type === 'otp') prompt.onSubmit({ otp: '000000' });
  });
  try {
    await identity.login.login({
      email: 'fixture@example.test',
      grant_type: 'otp',
      intent: 'login',
    });
    const grant = await catalogGrantService('https://catalog.invalid')(
      identity,
      account,
      signal,
      () => check(identity.subject() === account),
    );
    try {
      return await operation({ identity, grant, account });
    } finally {
      grant.dispose();
      await identity.logout();
    }
  } finally {
    prompts.unsubscribe();
    identity.close();
  }
}

export function capture(backup: string) {
  return withAccount((access) => archiveCloud(access, backup));
}
interface Files {
  backup: string;
  archive: string;
}
export function verify({ backup, archive }: Files) {
  return withAccount((access) =>
    verifyMigrationBackup(access, backup, archive),
  );
}
export function publish({
  backup,
  archive,
  interrupt,
  review,
}: Files & { review: string; interrupt?: 'seed' | 'release' }) {
  return withAccount(async (access) => {
    const { identity } = access;
    const { addSeed, addControl } = identity;
    identity.addSeed = async (...args) => {
      await addSeed(...args);
      if (interrupt === 'seed') throw Error('Lost seed confirmation');
    };
    identity.addControl = async (...args) => {
      await addControl(...args);
      if (interrupt === 'release' && args[1].id.startsWith('r1-'))
        throw Error('Lost release confirmation');
    };
    return migrateCloud(access, backup, archive, review);
  });
}
