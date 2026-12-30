import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { Authority } from './authority';

const { file, account, request } = workerData;
const db = new DatabaseSync(file);
const server = new Authority(db);
parentPort!.once('message', () => {
  const result = server.commit(account, request);
  db.close();
  parentPort!.postMessage(result.status);
});
parentPort!.postMessage('ready');
