import { cronitorTracker } from './cronitor.js';

const publicOrigins = [
  'https://scratchtree.barbajoe.tech',
  'https://scratchtree.netlify.app',
];
const clientKey =
  document.getElementById('landing-analytics')?.dataset.clientKey;
if (clientKey && publicOrigins.includes(location.origin)) {
  const notice = document.getElementById('landing-analytics-notice');
  if (notice) notice.hidden = false;

  const track = cronitorTracker(clientKey, `${location.origin}/`);
  track('Pageview');

  for (const link of document.querySelectorAll('a[data-analytics-event]')) {
    const eventName = link.getAttribute('data-analytics-event');
    if (!eventName) continue;

    link.addEventListener('click', () => track(eventName));
    link.addEventListener('auxclick', (event) => {
      if (event.button === 1) track(eventName);
    });
  }
}
