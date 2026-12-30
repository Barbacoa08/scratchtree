// Loaded only by the synthetic indexed-search browser tests.
import { controller, index } from './workspace-opener';
import { uuid } from './workload';

const probe = {
  waiting: false,
  release: () => Promise.resolve(),
  holdSearch(fail = false) {
    const held = Promise.withResolvers<void>();
    this.waiting = false;
    this.release = async () => {
      held.resolve();
      // Let the controller and DOM react to the returned search before asserting.
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    };
    const search = index.search.bind(index);
    index.search = async (...args) => {
      index.search = search;
      const result = await search(...args);
      this.waiting = true;
      await held.promise;
      if (fail) throw Error('Interrupted synthetic search');
      return result;
    };
  },
  refresh(n: number) {
    return controller.setNoteDone(uuid(n), true);
  },
};

declare global {
  interface Window {
    searchFocusProbe: typeof probe;
  }
}
window.searchFocusProbe = probe;
