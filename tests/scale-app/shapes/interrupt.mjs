import { deadline } from '../integrated/resources.ts';

const marker = 'Scale cleanup receipt pending';
/**
 * @param {import('@playwright/test').Page} page
 * @param {'tiny' | 'initial' | 'long-term'} size
 */
export async function crashDuringSweep(page, size) {
  const cdp = await page.context().newCDPSession(page);
  const pending = page.waitForEvent('console', {
    predicate: (message) => message.text() === marker,
    timeout: 0,
  });
  const audit = page
    .evaluate((size) => window.shapeAudit(size, 'retention-crash'), size)
    .then(() => {
      throw Error('Cleanup ended before interruption.');
    });
  await Promise.race([pending, audit]);
  const crashed = page.waitForEvent('crash', { timeout: 15_000 });
  // A disconnected CDP session is normal here. Require the crash event itself.
  void cdp.send('Page.crash').catch(() => {});
  const interrupted = audit.catch((error) => {
    if (!/(?:page|target) crashed/i.test(error.message)) throw error;
  });
  await deadline(
    'Interrupted renderer',
    16000,
    Promise.all([crashed, interrupted]),
  );
  console.info('Observed renderer crash during cleanup');
  await page.close();
}
