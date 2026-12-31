import { InterruptedWorkspace } from '../platform/interrupted-workspace';
import { CatalogDatabase, type SnapshotHeader } from './database';
import { archiveWindowRecovery, exportWindowRecovery } from './window-recovery';

export function interruptedWorkspace(name: string, bound: SnapshotHeader) {
  // The failed opener releases its lock and retires its handle. Recovery
  // operates on a separate connection, checking the original profile again.
  async function read<T>(work: (db: CatalogDatabase) => Promise<T>) {
    const db = new CatalogDatabase(name);
    try {
      return await work(db);
    } finally {
      db.close();
    }
  }
  return new InterruptedWorkspace(async () => {
    const reviewed = await read((db) =>
      exportWindowRecovery(db, bound.profile),
    );
    if (reviewed.bound.epoch !== bound.epoch || !reviewed.holds.length)
      throw Error(
        'The interrupted work changed. Try opening your notes again.',
      );
    return {
      file: new Blob([JSON.stringify(reviewed)], { type: 'application/json' }),
      pending: reviewed.holds.length,
      async archive() {
        await read((db) => archiveWindowRecovery(db, bound.profile, reviewed));
      },
    };
  });
}
