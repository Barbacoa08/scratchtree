import { SyncLog } from './sync-log';
import { readSyncCheck, traceSyncCheck } from './sync-check';
import { healthNotice, healthNotices } from './retention';
import {
  allowed,
  healthMetric,
  problemKind,
  channels,
  band,
  bands,
  codes,
  day,
  storageSummary,
  timings,
  type Code,
  type Counts,
  type Reading,
  type Totals,
  type Incident,
  type Channel,
  type Troubleshooting,
  actions,
  sessionLimit,
  sessionLength,
  type Action,
  type SessionEvent,
  type InputMethod,
  type Sink,
} from './model';
export { day, measure, type Sink } from './model';
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const prefix = 'scratchtree.diagnostics.v1.';
// A change of purpose must never silently extend an existing opt-in.
const notices = { health: healthNotice, location: 'country-subdivision-v2' };
const validNumber = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function read(store: Store, key: string) {
  try {
    return JSON.parse(store.getItem(prefix + key) ?? 'null');
  } catch {
    return null;
  }
}
function parseCounts(value: unknown, keys: ReadonlySet<string>) {
  const counts: Counts = {};
  if (value && typeof value === 'object')
    for (const [key, n] of Object.entries(value))
      if (keys.has(key) && validNumber(n) && n > 0) counts[key] = n;
  return counts;
}
function recent(
  rows: unknown,
  now: number,
  age: number,
  max: number,
  includeSyncCheck = false,
): Incident[] {
  if (!Array.isArray(rows)) return [];
  return rows.slice(-max).flatMap((row) => {
    if (
      !validNumber(row?.at) ||
      row.at > now ||
      now - row.at >= age ||
      !codes.includes(row.code) ||
      (!includeSyncCheck && row.code === 'syncCheck')
    )
      return [];
    const duration =
      validNumber(row.duration) && row.duration < bands.length
        ? row.duration
        : undefined;
    const queue =
      validNumber(row.queue) && row.queue < bands.length
        ? row.queue
        : undefined;
    const totalBand =
      validNumber(row.totalBand) && row.totalBand < bands.length
        ? row.totalBand
        : undefined;
    return [
      {
        at: row.at,
        code: row.code as Code,
        duration,
        queue,
        totalBand,
        ...(row.code === 'syncCheck' && { sync: readSyncCheck(row.sync) }),
        ...(validNumber(row.attempts) &&
        row.attempts > 1 &&
        row.attempts <= 1000000
          ? { attempts: row.attempts }
          : {}),
      },
    ];
  });
}
function readSession(row: Troubleshooting, time: number): Troubleshooting {
  const events: SessionEvent[] = [];
  if (Array.isArray(row.events))
    for (const event of row.events.slice(-sessionLimit)) {
      if (
        !validNumber(event?.at) ||
        event.at < row.start ||
        event.at > time ||
        event.at >= row.start + sessionLength
      )
        continue;
      if ('action' in event) {
        if (
          typeof event.action === 'string' &&
          Object.hasOwn(actions, event.action)
        ) {
          const { action, at, input } = event;
          events.push({
            action,
            at,
            input:
              input === 'keyboard' || input === 'pointer' ? input : undefined,
          });
        }
      } else events.push(...recent([event], time, 7 * day, 1, true));
    }
  const end =
    validNumber(row.end) &&
    row.end >= row.start &&
    row.end <= Math.min(time, row.start + sessionLength)
      ? row.end
      : undefined;
  const total =
    validNumber(row.total) && row.total >= events.length
      ? row.total
      : events.length;
  return { start: row.start, events, total, end };
}
const serious = new Set<Code>([
  'open',
  'render',
  'recovery',
  'integrity',
  'quit',
]);
const writes = new Set<Code>(['saveFailed', 'full', 'draftFailed']);
const schedule = () => ({ health: 0, storage: 0, location: 0 });
export class Diagnostics {
  readonly sync = new SyncLog(this);
  incidents: Incident[] = [];
  sessions: Troubleshooting[] = [];
  readings: Reading[] = [];
  until = 0;
  dismissed = false;
  problem = false;
  health = false;
  storage = false;
  location = false;
  counts: Counts = {};
  private due = schedule();
  private baseline = 0;
  private pending: Counts = {};
  private sent: Counts = {};
  private failures = { draft: 0, save: 0 };
  // Local only. Distinguish a new opt-in from an obsolete batch after a tab switch.
  private consent = { health: '', storage: '', location: '' };
  healthGeneration() {
    return this.health ? this.consent.health : undefined;
  }
  private historyRevision: number;
  private savedHistoryRevision() {
    const revision = read(this.store, 'historyRevision');
    return validNumber(revision) ? revision : 0;
  }
  // A previously parked window can resume before its storage event arrives.
  // Recheck the clear marker before persisting a buffered session or incident.
  refreshHistory() {
    const revision = this.savedHistoryRevision();
    if (revision === this.historyRevision) return false;
    this.historyRevision = revision;
    this.resetHistory();
    this.changed();
    return true;
  }
  private historyTimer?: ReturnType<typeof setTimeout>;
  private persistHistory() {
    if (this.historyTimer === undefined) return;
    this.cancelHistoryTimer();
    this.write('sessions', this.sessions);
  }
  suspend() {
    this.stop();
    this.sync.reset();
    for (const request of this.inflight.values()) request.abort();
  }
  // Also recheck durable consent after sleep, storage clearing, or a profile handoff.
  checkConsent() {
    for (const ch of channels) {
      if (!this[ch]) continue;
      const saved = read(this.store, ch);
      if (
        saved?.enabled !== true ||
        saved.generation !== this.consent[ch] ||
        (ch !== 'storage' && saved.notice !== notices[ch]) ||
        (ch === 'location' && !validNumber(saved.due))
      )
        this.disable(ch, false);
      else if (ch === 'location') this.due.location = saved.due;
    }
  }
  private inflight = new Map<Channel, AbortController>();
  private retry = schedule();
  private listeners = new Set<() => void>();
  constructor(
    private store: Store,
    private send: Sink,
    private now: () => number = Date.now,
    private online: () => boolean = () => true,
  ) {
    // Retire the pre-0.5 route error cache without reading any old stack locations.
    try {
      store.removeItem('scratchtree.preview.client-errors.v1');
    } catch {
      this.problem = true;
    }
    this.historyRevision = this.savedHistoryRevision();
    const time = now();
    this.dismissed = read(store, 'dismissed') === true;
    this.incidents = recent(read(store, 'incidents'), time, 30 * day, 500);
    const sessions = read(store, 'sessions');
    if (Array.isArray(sessions))
      for (const row of sessions.slice(-20)) {
        if (
          validNumber(row?.start) &&
          row.start <= time &&
          time - row.start < 7 * day
        )
          this.sessions.push(readSession(row, time));
      }
    const readings = read(store, 'readings');
    if (Array.isArray(readings))
      for (const row of readings.slice(-90)) {
        if (
          validNumber(row?.date) &&
          this.today - row.date < 90 &&
          row.date <= this.today &&
          validNumber(row.notes) &&
          validNumber(row.characters) &&
          validNumber(row.trash) &&
          (row.bytes === null || validNumber(row.bytes))
        ) {
          const { date, notes, characters, trash, bytes } = row;
          const reading: Reading = { date, notes, characters, trash, bytes };
          for (const key of ['savedBytes', 'trashBytes', 'diskBytes'] as const)
            if (validNumber(row[key])) reading[key] = row[key];
          this.readings.push(reading);
        }
      }
    this.restoreGrants(true);
    this.prune(true);
  }
  private restoreGrants(includeLocation: boolean) {
    for (const ch of channels) {
      if (
        this[ch] ||
        this.withdrawals.has(ch) ||
        (ch === 'location' && !includeLocation)
      )
        continue;
      const saved = read(this.store, ch);
      if (
        ch !== 'storage' &&
        saved?.enabled === true &&
        saved.notice !== notices[ch]
      ) {
        // A tab with the other retention period can still own a current grant.
        // Ignore it here. Only retire obsolete notices and their pending data.
        if (
          ch !== 'health' ||
          !Object.values(healthNotices).includes(saved.notice)
        )
          this.disable(ch, true);
        continue;
      }
      if (
        saved?.enabled !== true ||
        !validNumber(saved.due) ||
        typeof saved.generation !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(saved.generation)
      )
        continue;
      this.consent[ch] = saved.generation;
      this[ch] = true;
      this.due[ch] = saved.due;
      if (ch === 'health') {
        this.counts = parseCounts(saved.counts, allowed);
        const valid = new Set([...serious, ...writes]);
        this.pending = parseCounts(saved.pending, valid);
        this.sent = parseCounts(saved.sent, valid);
      } else if (ch === 'storage')
        this.baseline = validNumber(saved.baseline)
          ? saved.baseline
          : this.today;
    }
  }
  refreshChoices(includeLocation: boolean) {
    this.checkConsent();
    this.restoreGrants(includeLocation);
    if (read(this.store, 'dismissed') === true) this.dismissed = true;
    this.changed();
  }
  private withdrawals = new Set<Channel>();
  get withdrawalPending() {
    return this.withdrawals.size > 0;
  }
  retryWithdrawal() {
    for (const ch of [...this.withdrawals]) this.disable(ch, true);
  }
  get today() {
    return Math.floor(this.now() / day);
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private changed() {
    for (const f of this.listeners) f();
  }
  private write(key: string, value: unknown) {
    if ((key === 'sessions' || key === 'incidents') && this.refreshHistory())
      return false;
    try {
      this.store.setItem(prefix + key, JSON.stringify(value));
      return true;
    } catch {
      this.problem = true;
      return false;
    }
  }
  private save(ch: Channel, initial = false) {
    if (!initial) this.checkConsent();
    if (!this[ch]) return;
    const state =
      ch === 'health'
        ? {
            notice: notices.health,
            counts: this.counts,
            pending: this.pending,
            sent: this.sent,
          }
        : ch === 'location'
          ? { notice: notices.location }
          : { baseline: this.baseline };
    if (
      !this.write(ch, {
        enabled: true,
        generation: this.consent[ch],
        due: this.due[ch],
        ...state,
      })
    )
      this.enable(ch, false);
  }
  dismiss() {
    this.dismissed = true;
    this.write('dismissed', true);
    this.changed();
  }
  setSharing(on: boolean, includeLocation: boolean) {
    if (on && this.withdrawalPending) return false;
    if (on) this.refreshChoices(includeLocation);
    const selected = channels.filter(
      (ch) => ch !== 'location' || includeLocation,
    );
    const added = selected.filter((ch) => !this[ch]);
    if (!on) {
      for (const ch of channels) this.disable(ch, true);
    } else {
      for (const ch of added) {
        this.enable(ch, true);
        if (!this[ch]) {
          for (const key of added) {
            if (!this[key]) continue;
            const current = read(this.store, key);
            this.disable(key, current?.generation === this.consent[key]);
          }
          return false;
        }
      }
    }
    this.dismiss();
    return !this.withdrawalPending;
  }
  enable(ch: Channel, on: boolean) {
    if (on && this.withdrawals.has(ch)) return;
    if (this[ch] === on) return;
    if (!on) return this.disable(ch, true);
    try {
      this.consent[ch] = crypto.randomUUID();
    } catch {
      this.problem = true;
      this.changed();
      return;
    }
    this[ch] = true;
    this.retry[ch] = 0;
    if (ch === 'storage') this.baseline = this.today + 1;
    else if (ch === 'health') this.failures = { save: 0, draft: 0 };
    this.due[ch] = this.now() + (ch === 'location' ? 0 : day);
    this.dismiss();
    this.save(ch, true);
    this.changed();
  }
  private disable(ch: Channel, persist: boolean) {
    this[ch] = false;
    this.consent[ch] = '';
    this.inflight.get(ch)?.abort();
    this.inflight.delete(ch);
    if (ch === 'health') {
      this.counts = {};
      this.sent = {};
      this.pending = {};
      this.failures = { save: 0, draft: 0 };
    } else if (ch === 'storage') this.baseline = this.today + 1;
    if (persist) {
      try {
        this.store.removeItem(prefix + ch);
        this.withdrawals.delete(ch);
      } catch {
        if (this.write(ch, { enabled: false })) this.withdrawals.delete(ch);
        else this.withdrawals.add(ch);
      }
    }
    this.changed();
  }
  resetLibrary() {
    this.readings = [];
    this.write('readings', []);
    this.baseline = this.today + 1;
    this.inflight.get('storage')?.abort();
    this.due.storage = this.now() + day;
    this.save('storage');
    this.changed();
  }
  sample(totals: Totals) {
    const date = this.today;
    this.readings = this.readings.filter(
      (r) => r.date < date && date - r.date < 90,
    );
    this.readings.push({ ...totals, date });
    this.write('readings', this.readings);
    this.changed();
  }
  get storageCounts(): Counts {
    const current = this.readings.at(-1);
    if (!current || current.date !== this.today || current.date < this.baseline)
      return {};
    const previous = this.readings.find(
      (r) => r.date === current.date - 30 && r.date >= this.baseline,
    );
    return storageSummary(current, previous);
  }
  start() {
    this.refreshHistory();
    if (this.until > this.now()) return;
    if (this.until) this.stop();
    const start = this.now();
    this.until = start + sessionLength;
    this.sessions = [
      ...this.sessions.slice(-19),
      { start, total: 0, events: [] },
    ];
    if (this.sync.inProgress)
      this.append({ at: start, code: 'syncInProgress' });
    this.write('sessions', this.sessions);
    this.changed();
  }
  stop() {
    const session = this.sessions.at(-1);
    if (!this.until || !session) return;
    session.end = Math.max(session.start, Math.min(this.now(), this.until));
    if (this.sync.inProgress)
      this.append({
        at: Math.min(session.end, this.until - 1),
        code: 'syncOngoing',
      });
    this.until = 0;
    this.cancelHistoryTimer();
    this.write('sessions', this.sessions);
    this.changed();
  }
  private cancelHistoryTimer() {
    clearTimeout(this.historyTimer);
    this.historyTimer = undefined;
  }
  private append(event: SessionEvent) {
    const session = this.sessions.at(-1);
    if (
      !this.until ||
      event.at >= this.until ||
      !session ||
      event.at < session.start
    )
      return;
    session.total++;
    session.events = [...session.events.slice(1 - sessionLimit), event];
    // Serialize bounded history once per burst, outside save acknowledgment.
    this.historyTimer ??= setTimeout(() => this.persistHistory(), 100);
  }
  beginSyncCheck(clock = () => performance.now()) {
    if (this.until <= this.now()) return;
    const session = this.sessions.at(-1);
    return traceSyncCheck(clock, (sync) => {
      const at = this.now();
      if (this.until <= at || session !== this.sessions.at(-1)) return;
      this.append({ at, code: 'syncCheck', sync });
      this.changed();
    });
  }
  activity(action: Action, input?: InputMethod) {
    if (!this.until) return;
    const at = this.now();
    if (at >= this.until) return;
    this.append({ at, action, input });
    this.changed();
  }
  private resetHistory() {
    this.cancelHistoryTimer();
    this.incidents = [];
    this.sessions = [];
    this.until = 0;
  }
  clear() {
    const revision = this.savedHistoryRevision() + 1;
    if (this.write('historyRevision', revision))
      this.historyRevision = revision;
    this.resetHistory();
    this.write('incidents', []);
    this.write('sessions', []);
    this.changed();
  }
  prune(force = false) {
    this.refreshHistory();
    const time = this.now();
    if (this.until && time >= this.until) this.stop();
    for (const key of ['incidents', 'sessions', 'readings'] as const) {
      const before = this[key].length;
      if (key === 'incidents')
        this.incidents = this.incidents.filter((r) => time - r.at < 30 * day);
      if (key === 'sessions')
        this.sessions = this.sessions.filter((r) => time - r.start < 7 * day);
      if (key === 'readings')
        this.readings = this.readings.filter((r) => this.today - r.date < 90);
      if (
        before !== this[key].length ||
        (force && read(this.store, key) !== null)
      ) {
        this.write(key, this[key]);
        this.changed();
      }
    }
  }
  private count(key: string) {
    this.counts[key] = Math.min(1000000, (this.counts[key] ?? 0) + 1);
  }
  interrupted(generation?: string) {
    if (!generation || generation !== this.healthGeneration()) return;
    this.checkConsent();
    if (this.health) {
      this.count('interrupted');
      this.save('health');
    }
  }
  // History can span multiple sessions. Each session counts only attempts
  // inside its own recording window, even for an older unresolved incident.
  private sessionRows = new WeakMap<Incident, Incident>();
  record(
    code: Code,
    ms?: number,
    total?: number,
    draftFailure = false,
    share = true,
    repeat?: Incident,
  ) {
    const at = this.now(),
      duration = ms === undefined ? undefined : band(Math.max(0, ms));
    const queue =
      total !== undefined && ms !== undefined
        ? band(Math.max(0, total - ms))
        : undefined;
    const totalBand =
      total === undefined ? undefined : band(Math.max(0, total));
    const row: Incident = { at, code, duration, queue, totalBand };
    const normal = code === 'syncStarted' || timings.some((t) => t === code);
    const kind =
      code === 'draft' || code === 'draftFailed' || draftFailure
        ? 'draft'
        : 'save';
    if (
      (code === 'capture' || code === 'edit' || code === 'draft') &&
      this.failures[kind] > 0
    ) {
      this.failures[kind] = 0;
      this.record('recovered');
    }
    if (writes.has(code)) this.failures[kind]++;
    // Replace, never mutate, a row that may also belong to a stopped session.
    const merged: Incident | undefined =
      repeat && this.incidents.includes(repeat)
        ? { ...repeat, attempts: Math.min(1000000, (repeat.attempts ?? 1) + 1) }
        : undefined;
    if (problemKind(row) || code === 'recovered') {
      this.incidents = merged
        ? this.incidents.map((e) => (e === repeat ? merged : e))
        : [...this.incidents.slice(-499), row];
      this.write('incidents', this.incidents);
    }
    if (this.until > at) {
      const session = this.sessions.at(-1);
      const previous = repeat && this.sessionRows.get(repeat);
      if (merged && session && previous && session.events.includes(previous)) {
        const updated = {
          ...previous,
          attempts: Math.min(1000000, (previous.attempts ?? 1) + 1),
        };
        session.events = session.events.map((e) =>
          e === previous ? updated : e,
        );
        this.sessionRows.set(merged, updated);
        this.historyTimer ??= setTimeout(() => this.persistHistory(), 100);
      } else {
        this.append(row);
        if (problemKind(row)) this.sessionRows.set(merged ?? row, row);
      }
    }
    if (this.health) this.checkConsent();
    const metric = share ? healthMetric(code) : undefined;
    if (this.health && metric) {
      if (
        writes.has(code) ||
        code === 'capture' ||
        code === 'edit' ||
        code === 'draft'
      )
        this.count('attempts');
      if (
        (serious.has(code) || (writes.has(code) && this.failures[kind] >= 2)) &&
        !this.pending[code] &&
        (!this.sent[code] || at - this.sent[code] >= day)
      ) {
        this.pending[code] = at;
      } else this.count(metric);
      if (writes.has(code)) this.count('failures');
      if (queue !== undefined) this.count('queue_' + queue);
      if (normal && duration !== undefined) this.count(code + '_' + duration);
      if (total !== undefined) this.count('total_' + band(Math.max(total, 0)));
      this.save('health');
    }
    if (!normal || this.health || this.until > at || (ms ?? 0) >= 1000)
      this.changed();
    return merged ?? row;
  }
  get urgent() {
    return codes.filter((c) => this.pending[c]);
  }
  async flush(visible: () => boolean = () => true) {
    this.checkConsent();
    this.prune();
    await Promise.all([
      this.deliver('health'),
      this.deliver('storage'),
      this.sampleLocation(visible),
    ]);
  }
  async sampleLocation(visible: () => boolean) {
    if (this.location && visible()) await this.deliver('location', visible);
  }
  private async deliver(ch: Channel, visible: () => boolean = () => false) {
    if (!this[ch] || !this.online() || this.inflight.has(ch)) return;
    if (this.now() < this.due[ch] && !(ch === 'health' && this.urgent.length))
      return;
    const controller = new AbortController(),
      signal = controller.signal;
    this.inflight.set(ch, controller);
    try {
      if (ch === 'location') {
        // Serialize the reservation across tabs. Never queue locations or retry a lost response.
        const reserve = () => {
          this.checkConsent();
          if (
            signal.aborted ||
            !visible() ||
            !this.location ||
            !this.online() ||
            this.now() < this.due.location
          )
            return false;
          // Keep a local cooldown only, independent of consent and cleared sample data.
          const last = read(this.store, 'locationAttempt');
          if (validNumber(last) && this.now() < last + 30 * day) return false;
          return this.write('locationAttempt', this.now());
        };
        const locks =
          typeof navigator === 'undefined' ? undefined : navigator.locks;
        const reserved = locks
          ? await locks.request(prefix + 'location', { signal }, reserve)
          : reserve();
        this.checkConsent();
        if (
          reserved &&
          !signal.aborted &&
          visible() &&
          this.online() &&
          this.location
        )
          await this.send({ kind: 'location' }, signal);
        return;
      }
      if (ch === 'health')
        for (const code of this.urgent) {
          this.checkConsent();
          if (signal.aborted) return;
          // Reserve the attempt before connecting. A lost response must not
          // trigger another prompt for this category within the 24-hour window.
          delete this.pending[code];
          this.sent[code] = this.now();
          this.save(ch);
          this.checkConsent();
          if (signal.aborted) return;
          let accepted = false;
          try {
            accepted = await this.send({ kind: 'urgent', code }, signal);
          } catch {
            /* Other categories can still succeed. */
          }
          this.checkConsent();
          if (signal.aborted) return;
          if (!accepted) {
            this.count(code);
            this.save(ch);
          }
        }
      this.checkConsent();
      if (
        this.now() < this.due[ch] ||
        this.now() < this.retry[ch] ||
        signal.aborted
      )
        return;
      const counts = ch === 'health' ? { ...this.counts } : this.storageCounts;
      if (!Object.keys(counts).length) return;
      if (!(await this.send({ kind: ch, counts }, signal))) throw Error();
      this.checkConsent();
      if (signal.aborted) return;
      if (ch === 'health')
        for (const [k, n] of Object.entries(counts)) {
          this.counts[k] -= n;
          if (!this.counts[k]) delete this.counts[k];
        }
      this.due[ch] = this.now() + day;
      this.save(ch);
    } catch {
      if (!signal.aborted) this.retry[ch] = this.now() + 15 * 60000;
    } finally {
      if (this.inflight.get(ch) === controller) this.inflight.delete(ch);
      this.changed();
    }
  }
}
