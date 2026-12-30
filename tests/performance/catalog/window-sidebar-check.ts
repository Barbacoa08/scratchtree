import { WorkspaceWindows } from '../../../src/lib/catalog/workspace-windows';
import { db } from './workspace-opener';
import { workspaceFixture } from './workspace-fixture';

const hydrate = WorkspaceWindows.prototype.hydrate;
const probe = {
  read: [] as string[],
  prior: undefined as unknown,
  rememberFailure() {
    probe.prior = window.full.state().windowError;
  },
  failedAgain() {
    const current = window.full.state().windowError;
    return !!current && current !== probe.prior;
  },
  failPage() {
    WorkspaceWindows.prototype.hydrate = function () {
      return Promise.reject(Error('Page read failed.'));
    };
  },
  allowReads() {
    WorkspaceWindows.prototype.hydrate = hydrate;
  },
  async seed() {
    await workspaceFixture(db, true);
    db.sources.hook('reading', (source) => {
      if (source) probe.read.push(source.id);
      return source;
    });
  },
};
declare global {
  interface Window {
    sidebarProbe: typeof probe;
  }
}
window.sidebarProbe = probe;
