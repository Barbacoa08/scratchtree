import { startReports } from './reports.js';

const key = 'scratchtree.website.privacy.v1';
const lifetime = 180 * 86400000;
const categories = ['performance', 'usage', 'location'];
const byId = (id) => document.getElementById(id);
const dialog = byId('choices');
const banner = byId('banner');
const revisit = byId('revisit');
const warning = byId('preference-warning');
const form = dialog.querySelector('form');
const active = new Map();
let failed = false;
let displayed;
let expiration;

function restricted() {
  return (
    navigator.globalPrivacyControl === true ||
    ['1', 'yes'].includes(navigator.doNotTrack)
  );
}

function read() {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const prefs = JSON.parse(raw);
    const age = Date.now() - prefs?.saved;
    if (
      Number.isSafeInteger(prefs?.saved) &&
      age >= 0 &&
      age < lifetime &&
      categories.every((name) => typeof prefs[name] === 'boolean')
    )
      return prefs;
  } catch {
    /* No valid permission. */
  }
  return null;
}

function refresh() {
  const prefs = read();
  const blocked = restricted();
  displayed = JSON.stringify(prefs);
  banner.hidden = !!prefs || blocked;
  const sharing = categories.some((name) => prefs?.[name]);
  byId('stop').hidden = !sharing;
  form.querySelector('.save').disabled = blocked;
  warning.textContent = blocked
    ? 'Your browser requests privacy. Sharing is paused. You can still clear saved permissions.'
    : '';
  clearTimeout(expiration);
  if (prefs) {
    // Recheck long-lived tabs without overflowing the browser timer.
    expiration = setTimeout(
      refresh,
      Math.min(86400000, prefs.saved + lifetime - Date.now()),
    );
  }
  for (const name of categories) {
    const input = form.elements.namedItem(name);
    input.checked = !!prefs?.[name];
    input.disabled = blocked;
    const permitted = () => !failed && !restricted() && read()?.[name] === true;
    if (!permitted()) {
      active.get(name)?.abort();
      active.delete(name);
    } else if (!active.has(name)) {
      const controller = new AbortController();
      active.set(name, controller);
      startReports(name, controller.signal, permitted);
    }
  }
}

function customize(event) {
  // WebKit does not focus a clicked button before opening the dialog.
  event?.currentTarget.focus({ preventScroll: true });
  refresh();
  dialog.showModal();
  dialog.scrollTop = 0;
}

function save(all) {
  const next = { saved: Date.now() };
  for (const name of categories)
    next[name] = all ?? form.elements.namedItem(name).checked;
  const sharing = categories.some((name) => next[name]);
  if (sharing && (restricted() || displayed !== JSON.stringify(read()))) {
    if (dialog.open) refresh();
    else customize();
    warning.textContent =
      'Your privacy settings changed. Review them before saving.';
    return;
  }
  try {
    localStorage.setItem(key, JSON.stringify(next));
    if (JSON.stringify(read()) !== JSON.stringify(next)) throw Error();
    failed = false;
  } catch {
    failed = true;
    try {
      localStorage.removeItem(key);
    } catch {
      /* Browser storage is unavailable. */
    }
    if (dialog.open) refresh();
    else customize();
    warning.textContent =
      'We couldn’t save your choices. Sharing is off on this page. To remove any previous permission, clear site data for this site in your browser.';
    return;
  }
  const fromBanner = !banner.hidden;
  dialog.close();
  refresh();
  if (fromBanner) byId('main').focus({ preventScroll: true });
}

if (
  [
    'https://scratchtree.barbajoe.tech',
    'https://scratchtree.netlify.app',
  ].includes(location.origin) &&
  typeof dialog.showModal === 'function'
) {
  byId('custom').addEventListener('click', customize);
  revisit.addEventListener('click', customize);
  byId('allow').addEventListener('click', () => save(true));
  byId('decline').addEventListener('click', () => save(false));
  byId('stop').addEventListener('click', () => save(false));
  byId('cancel').addEventListener('click', () => dialog.close());
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    save();
  });
  window.addEventListener('storage', (event) => {
    if (event.key !== key && event.key !== null) return;
    refresh();
    if (dialog.open)
      warning.textContent =
        'Website privacy changed in another tab. Review your choices.';
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) refresh();
  });
  revisit.hidden = false;
  refresh();
}
