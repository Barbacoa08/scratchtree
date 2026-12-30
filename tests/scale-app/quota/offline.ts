import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../../../src/lib/sync/intents';
import {
  edited,
  validateAttempt,
  type Edit,
  type Authority,
} from './authority';

// Device-local exercise of source saves. The transport can disappear after commit.
export class OfflineEdits {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS pending (
      account TEXT, epoch TEXT, id TEXT, command TEXT NOT NULL,
      PRIMARY KEY(account,epoch,id)
    ) STRICT`);
  }

  save(req: Edit) {
    validateAttempt(req);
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
    let progress: boolean;
    do {
      progress = false;
      const waiting = new Set<string>();
      for (const req of this.pending(account, epoch)) {
        const id = req.change.before.id;
        if (waiting.has(id)) continue;
        waiting.add(id);
        let result = server.commit(account, req);
        if (result.status === 'stale' && result.revision > req.revision) {
          // No receipt exists for this attempt. Persist the new revision before
          // retrying. Admission still checks the exact captured previous row.
          const next = { ...req, revision: result.revision };
          this.db
            .prepare(
              'UPDATE pending SET command=? WHERE account=? AND epoch=? AND id=?',
            )
            .run(canonicalJson(next), account, epoch, req.id);
          result = server.commit(account, next);
        }
        if (result.status !== 'accepted' && result.status !== 'replay')
          continue;
        const actual = server
          .read(account)
          .shared.notes.find((row) => row.id === id);
        if (
          !actual ||
          canonicalJson(actual) !== canonicalJson(edited(req.change))
        )
          continue;
        this.db
          .prepare('DELETE FROM pending WHERE account=? AND epoch=? AND id=?')
          .run(account, epoch, req.id);
        waiting.delete(id);
        progress = true;
      }
    } while (progress);
  }

  close() {
    this.db.close();
  }
}
