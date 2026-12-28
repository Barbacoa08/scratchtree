import { startReports } from './reports.js';

// Keep the original key so a previous decline always wins over new defaults.
const key = 'scratchtree.website.privacy.v1';
const lifetime = 180 * 86400000;
const defaults = { usage: true, location: true, performance: true };
const categories = Object.keys(defaults);
const off = { usage: false, location: false, performance: false };
const panel = document.getElementById('analytics');
const inputs = panel.querySelectorAll('input');
const stop = document.getElementById('stop');
const status = document.getElementById('preference-status');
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

function choiceKey(prefs, name) {
  return key + '.' + prefs.revision + '.' + name;
}

// Stop sharing replaces the baseline for every switch in one write. A change
// in another tab only applies to the baseline that tab actually displayed.
function read() {
  try {
    const raw = localStorage.getItem(key);
    const base = raw === null ? defaults : JSON.parse(raw);
    if (
      raw !== null &&
      (!Number.isSafeInteger(base?.saved) ||
        !categories.every((name) => typeof base[name] === 'boolean'))
    )
      return null;
    // Legacy records only had a save time. New revisions are local to this
    // browser and never sent, even when a visitor opts back in.
    const prefs = {
      ...base,
      revision: base.revision ?? base.saved ?? 'initial',
    };
    for (const name of categories) {
      const value = localStorage.getItem(choiceKey(prefs, name));
      if (value === null) continue;
      const choice = JSON.parse(value);
      if (
        typeof choice?.enabled !== 'boolean' ||
        !Number.isSafeInteger(choice.saved)
      )
        return null;
      prefs[name] = choice.enabled;
      if (name === 'performance') prefs.saved = choice.saved;
    }
    // New visitors have no grant date. Honor the original lifetime of
    // explicit performance permissions without ever expiring a decline.
    if (prefs.performance && prefs.saved !== undefined) {
      const age = Date.now() - prefs.saved;
      prefs.performance = age >= 0 && age < lifetime;
    }
    return prefs;
  } catch {
    return null;
  }
}

function refresh() {
  const prefs = read();
  displayed = prefs;
  const blocked = restricted();
  const effective = failed || blocked || !prefs ? off : prefs;
  const sharing = prefs && categories.some((name) => prefs[name]);
  let message = sharing ? '' : 'Sharing is off.';
  if (failed)
    message =
      'We couldn’t save your preferences. Sharing is off on this page only. Check browser storage, then try Stop sharing again before leaving.';
  else if (!prefs)
    message =
      'We couldn’t read your preferences from browser storage. Sharing is off.';
  else if (blocked && sharing)
    message = 'Your browser requests privacy. Sharing is paused.';
  status.textContent = message;
  // Keep keyboard focus on Stop sharing when its action completes.
  stop.setAttribute('aria-disabled', String(!failed && !sharing));
  clearTimeout(expiration);
  if (effective.performance && effective.saved !== undefined) {
    expiration = setTimeout(
      refresh,
      Math.min(86400000, effective.saved + lifetime - Date.now()),
    );
  }
  for (const input of inputs) {
    const name = input.name;
    input.checked = effective[name];
    input.disabled = failed || blocked || !prefs;
    if (!effective[name]) {
      active.get(name)?.abort();
      active.delete(name);
    } else if (!active.has(name)) {
      const controller = new AbortController();
      active.set(name, controller);
      const permitted = () =>
        !failed && !restricted() && read()?.[name] === true;
      startReports(name, controller.signal, permitted);
    }
  }
}

function save(input) {
  if (input && (restricted() || failed || !displayed)) return refresh();
  const saved = Date.now();
  const target = input ? choiceKey(displayed, input.name) : key;
  try {
    const next = input
      ? { enabled: input.checked, saved }
      : { ...off, saved, revision: crypto.randomUUID() };
    const raw = JSON.stringify(next);
    localStorage.setItem(target, raw);
    failed = localStorage.getItem(target) !== raw;
  } catch {
    // Removing the key would restore default-on reporting on the next visit.
    failed = true;
  }
  if (!failed && !input && displayed) {
    // Reclaim only the retired revision. The new one is already authoritative.
    try {
      for (const name of categories)
        localStorage.removeItem(choiceKey(displayed, name));
    } catch {
      // A cleanup failure cannot restore a previous choice.
    }
  }
  refresh();
}

if (
  [
    'https://scratchtree.barbajoe.tech',
    'https://scratchtree.netlify.app',
  ].includes(location.origin)
) {
  for (const input of inputs)
    input.addEventListener('change', () => save(input));
  stop.addEventListener('click', () => {
    if (stop.getAttribute('aria-disabled') !== 'true') save();
  });
  panel.addEventListener('toggle', () => {
    if (panel.open) panel.scrollIntoView({ block: 'nearest' });
  });
  window.addEventListener('storage', (event) => {
    if (
      event.key === null ||
      event.key === key ||
      event.key.startsWith(key + '.')
    )
      refresh();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) refresh();
  });
  panel.hidden = false;
  refresh();
}
