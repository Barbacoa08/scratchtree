// The isolated public-web build substitutes this module for the storage opener.
// SvelteKit owns the only mount. The runner just waits for that controller.
import { tick } from 'svelte';
import { full } from './workspace-main';
import { openWebWorkspace as openCatalog } from './workspace-opener';

const first = !sessionStorage.getItem('catalog-preloaded');
const requested = Promise.withResolvers<number>();
const opening = full.ready();
const { seed, pressure, verify } = full;
let seeded: ReturnType<typeof seed> | undefined;

full.open = async () => {
  const info = await opening;
  await tick();
  return info;
};

// The shared driver checks durable state immediately after reloading.
// Those reads must also wait for release verification and the editor lock.
full.verify = async (scale, ids) => {
  await opening;
  return verify(scale, ids);
};
full.pressure = async () => {
  await opening;
  return pressure();
};

// The runner requests preload before switching offline. The shared action
// driver repeats the request on that same page and gets the original result.
full.seed = async (scale) => {
  if (!first) throw Error('Cannot seed an already opened catalog.');
  requested.resolve(scale);
  await opening;
  if (!seeded || scale !== (await requested.promise))
    throw Error('Catalog preload mismatch.');
  return seeded;
};

export function openWebWorkspace(signal: AbortSignal) {
  return openCatalog(signal, async () => {
    if (!first && !navigator.serviceWorker.controller)
      throw Error('Expected the installed worker to control this document.');
    if (first) {
      seeded = seed(await requested.promise);
      await seeded;
      sessionStorage.setItem('catalog-preloaded', '1');
    }
  });
}
