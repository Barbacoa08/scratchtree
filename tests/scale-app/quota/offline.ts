import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../../../src/lib/sync/intents';
import { validateEdit, type Edit, type Authority } from './authority';
import { write } from './publication';

// Device-local exercise of source saves. The transport can disappear after commit.
export class OfflineEdits {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=10000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS pending (
        account TEXT, epoch TEXT, id TEXT, command TEXT NOT NULL,
        PRIMARY KEY(account,epoch,id)
      ) STRICT
    `);
  }

  save(req: Edit) {
    validateEdit(req);
    this.db
      .prepare('INSERT INTO pending VALUES (?,?,?,?)')
      .run(req.account, req.epoch, req.id, canonicalJson(req));
  }

  pending(account: string, epoch: string) {
    return this.db
      .prepare(
        'SELECT command FROM pending WHERE account=? AND epoch=? ORDER BY rowid',
      )
      .all(account, epoch)
      .map((row) => JSON.parse(row.command as string) as Edit);
  }

  flush(account: string, epoch: string, server: Authority) {
    return write(this.db, () => {
      const queue = this.pending(account, epoch);
      if (!queue.length) return { paused: false };
      const { paused, confirmed } = server.flushEdits(account, epoch, queue);
      const remove = this.db.prepare(
        'DELETE FROM pending WHERE account=? AND epoch=? AND id=?',
      );
      for (const id of confirmed) remove.run(account, epoch, id);
      return { paused };
    });
  }

  close() {
    this.db.close();
  }
}
