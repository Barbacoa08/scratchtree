import { equal } from '../../../../src/lib/catalog/cloud-journal';
import {
  preparationId,
  resolutionId,
} from '../../../../src/lib/catalog/cloud-activation';
import {
  archiveBlockJournal,
  migrateBlockJournal,
  preflightBlockJournal,
} from './operator';
import { coordinatedProvider } from './provider';
import type { Slot } from '../../../../src/lib/catalog/cloud-head';
import { libraryIdForUser, digest } from '../../../../src/lib/sync/intents';
import { check } from '../../../../src/lib/catalog/transfer-validation';

const account = 'fixture-user';
const epoch = 'previous-library';
function owned<T extends object>(row: T) {
  return { ...row, owner: account, realmId: account };
}
export async function retained(
  issuer: string,
  source: { slots: Slot[]; parts: object[] },
) {
  const ns = await libraryIdForUser(account);
  const seed = source.slots.find((s) => s.head.revision === 1);
  check(seed);
  const { id, head, sources } = seed;
  const prepared = {
    mode: 'cloud-v1',
    issuer,
    epoch,
    shared: 'e'.repeat(64),
    seed: await digest({ id, head, sources }),
  };
  return {
    slots: [
      ...source.slots,
      { ...prepared, id: preparationId(ns) },
      { ...prepared, id: resolutionId(ns) },
    ].map(owned),
    parts: source.parts.map(owned),
    libraries: [
      owned({ id: ns, epoch }),
      owned({
        id: 'note-groups:' + epoch,
        epoch: epoch,
        'm_favorites_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': 1,
      }),
    ],
  };
}
export async function run(issuer: string) {
  check(
    location.hostname === '127.0.0.1' &&
      new URL(issuer).hostname.split('.')[0].length > 63,
  );
  const interrupted = AbortSignal.timeout(30000);
  const provider = coordinatedProvider({
    issuer: new URL(issuer),
    account,
    signal: interrupted,
    credential: { token: 'fixture-bearer', expiresAt: Date.now() + 3600000 },
    check() {
      interrupted.throwIfAborted();
    },
  });
  const archive = await archiveBlockJournal(provider, account);
  const signedOff = JSON.stringify(archive);
  const id = crypto.randomUUID();
  const plan = await preflightBlockJournal(JSON.parse(signedOff), id);
  const result = await migrateBlockJournal(provider, JSON.parse(signedOff), id);
  check(result.status === 'published' && equal(result.head, plan.head));
  const again = await migrateBlockJournal(provider, JSON.parse(signedOff), id);
  check(again.status === 'already-published');
  return result.head.revision;
}
