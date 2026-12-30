import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { Authority } from './authority';

const { file, account, request } = workerData;
const db = new DatabaseSync(file);
const server = new Authority(db);
parentPort!.once('message', () => {
  let result;
  if ('edits' in request) {
    result = server.flushEdits(account, request.epoch, request.edits);
  } else if ('change' in request) {
    result = server.commit(account, request).status;
  } else {
    result = server.first.publish(account, request);
  }
  db.close();
  parentPort!.postMessage(result);
});
parentPort!.postMessage('ready');
