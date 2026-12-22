import type { SyncState } from '../sync/service-types';
import type { Diagnostics } from './service';
import type { Code, Incident } from './model';

const background = () =>
  typeof document !== 'undefined' && (document.hidden || !document.hasFocus());

// One observer per diagnostics lifetime. It never owns a write, starts transport,
// or decides whether the server accepted anything.
export class SyncLog {
  private state: SyncState['state'] = 'local-only';
  private last: number | null = null;
  private started?: number;
  private episode?: { consent?: string };
  private suspended = false;
  private receiving = false;
  private timer?: ReturnType<typeof setTimeout>;
  private waitWarned = false;
  private disconnected = false;
  private queued = false;
  private failure?: Incident;
  private automatic?: Incident;
  private scope?: object;
  private reported?: SyncState['attempt'];
  private foregroundSince?: number;
  private conflict = false;

  constructor(private readonly d: Diagnostics) {}

  get inProgress() {
    return (
      this.state === 'syncing' ||
      (this.waitWarned && !this.failure) ||
      (this.started !== undefined && !this.failure) ||
      this.queued
    );
  }
  private emit(code: Code, ms?: number, repeat?: Incident) {
    this.episode ??= { consent: this.d.healthGeneration() };
    return this.d.record(
      code,
      ms,
      undefined,
      false,
      this.episode.consent === this.d.healthGeneration(),
      repeat,
    );
  }
  background() {
    // A timer can wake after the app has regained focus. Never charge
    // time spent suspended to the server or fire a delayed alarm.
    if (this.started !== undefined) this.suspended = true;
    this.foregroundSince = undefined;
    clearTimeout(this.timer);
  }
  foreground() {
    if (
      this.started === undefined ||
      this.waitWarned ||
      this.failure ||
      this.foregroundSince !== undefined ||
      background()
    )
      return;
    this.foregroundSince = performance.now();
    this.timer = setTimeout(() => this.warnSlow(), 5000);
  }
  private warnSlow() {
    if (
      this.started === undefined ||
      this.waitWarned ||
      this.failure ||
      this.foregroundSince === undefined ||
      performance.now() - this.foregroundSince < 5000 ||
      background()
    )
      return;
    this.waitWarned = true;
    this.emit('syncSlow');
  }
  write() {
    if (this.state === 'offline') {
      if (!this.queued && !background()) {
        this.queued = true;
        this.emit('syncQueued');
      }
      return;
    }
    if (
      this.state === 'local-only' ||
      this.started !== undefined ||
      this.failure
    )
      return;
    this.started = performance.now();
    this.suspended = background();
    this.emit('syncStarted');
    this.foreground();
  }
  retry() {
    this.emit('syncRetry');
    const scope = this.scope;
    // Pull or access setup can reject before the engine receives a turn.
    // A successful dispatch leaves no flag for unrelated automatic checks.
    return () => {
      if (this.scope === scope && this.state !== 'local-only')
        this.problem('syncFailed', true);
    };
  }
  private interrupt() {
    if (this.started !== undefined && !this.failure)
      this.d.interrupted(this.episode?.consent);
  }
  private problem(code: Code, manual = false) {
    this.interrupt();
    clearTimeout(this.timer);
    if (this.automatic?.code !== code) this.automatic = undefined;
    this.failure = this.emit(
      code,
      undefined,
      manual ? undefined : this.automatic,
    );
    if (!manual) this.automatic = this.failure;
  }
  private end() {
    clearTimeout(this.timer);
    this.started = undefined;
    this.waitWarned = false;
    this.failure = undefined;
    this.automatic = undefined;
    this.foregroundSince = undefined;
    this.conflict = false;
    this.receiving = false;
    this.episode = undefined;
    this.suspended = false;
    this.queued = false;
    this.disconnected = false;
  }
  reset() {
    this.end();
    this.state = 'local-only';
    this.last = null;
    this.scope = undefined;
    this.reported = undefined;
  }
  observe(next: SyncState) {
    if (next.scope && next.scope !== this.scope) {
      this.reset();
      this.scope = next.scope;
    }
    const previous = this.state;
    this.state = next.state;
    const newAttempt = !!next.attempt && next.attempt !== this.reported;
    if (newAttempt) this.reported = next.attempt;
    const fresh =
      next.lastConfirmed !== null &&
      (newAttempt || this.last !== next.lastConfirmed);
    this.last = next.lastConfirmed;
    if (next.state === 'local-only') {
      this.end();
      return;
    }
    if (next.quiet) {
      this.background();
      return;
    }
    if (next.conflict && !this.conflict) {
      this.conflict = true;
      this.emit('syncConflict');
    }
    switch (next.state) {
      case 'syncing':
        if (next.incoming && !this.receiving) {
          this.receiving = true;
          this.emit('syncReceiving');
        }
        if (next.pending) this.write();
        break;
      case 'offline':
        this.interrupt();
        clearTimeout(this.timer);
        if (
          !this.disconnected &&
          !background() &&
          this.failure?.code !== 'syncNetwork'
        ) {
          this.disconnected = true;
          this.emit('connectionLost');
        }
        this.started = undefined;
        this.foregroundSince = undefined;
        this.waitWarned = false;
        if (next.pending) this.write();
        break;
      case 'needs-sync': {
        const code = next.overflow?.invalid
          ? 'integrity'
          : (next.issue ?? 'syncFailed');
        if (code === 'syncWaiting' || code === 'syncIncoming') {
          // A receipt may already be overdue when we reopen. A healthy
          // response still leaves the original batch eligible for confirmation.
          if (!this.waitWarned) this.emit(code);
          this.waitWarned = true;
          clearTimeout(this.timer);
          break;
        }
        if (
          previous !== 'needs-sync' ||
          code !== this.failure?.code ||
          newAttempt
        )
          this.problem(code, next.attempt?.manual);
        break;
      }
      case 'up-to-date':
        if (!fresh) return;
        if (this.disconnected) this.emit('connectionRestored');
        if (this.receiving) this.emit('syncReceived');
        if (this.failure) this.emit('syncRecovered');
        else if (this.started !== undefined) {
          const ms = performance.now() - this.started;
          if (ms >= 5000) this.warnSlow();
          this.emit('confirmed', this.suspended ? undefined : ms);
        }
        this.end();
    }
  }
}
