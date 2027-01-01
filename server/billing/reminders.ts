import { createHash } from 'node:crypto';
import {
  isAccountKey,
  readText,
  record,
  reminderDue,
  type StrongStore,
} from './service';

const hour = 3_600_000;
// Resend retains idempotency keys for 24 hours. Keep a margin for dispatch.
const retryWindow = 23 * hour;
const lease = 2 * 60_000;
const receiptKey = 'jobs/billing-reminder-staging-v1';
const inbox = 'support@barbajoe.tech';

export type ReminderKind = 'renewal-failed' | 'renewal-final';
interface ReminderDetails {
  kind: ReminderKind;
  email: string;
  deadline: number;
}
export interface ReminderCandidate extends ReminderDetails {
  accountKey: string;
  subscriptionId: string;
  renewalStart: number;
}
type Outcome = 'accepted' | 'skipped' | 'unresolved';
type ProviderFailure =
  | { reason: 'provider-unreachable' | 'provider-acknowledgment-invalid' }
  | { reason: 'provider-http'; httpStatus: number };
type DispatchDiagnostic = { correlation: string } & (
  | ProviderFailure
  | { reason: 'acceptance-receipt-unconfirmed'; acceptedId: string }
);

class ReminderTransportError extends Error {
  constructor(
    message: string,
    readonly failure: ProviderFailure,
  ) {
    super(message);
  }
}

export interface RenewalReminders {
  accountKey: string;
  kind: ReminderKind;
  deliver(
    candidate: ReminderCandidate,
    verify: () => Promise<boolean>,
    stillCurrent: () => Promise<boolean>,
  ): Promise<Outcome>;
}

const date = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'long',
  timeZone: 'UTC',
});

export function renderStagingReminder({
  kind,
  email,
  deadline,
}: ReminderDetails) {
  const iso = new Date(deadline).toISOString();
  const time = iso.endsWith(':00.000Z')
    ? iso.slice(11, 16)
    : iso.slice(11, iso.endsWith('.000Z') ? 19 : 23);
  const cutoff = `${date.format(deadline)}, at ${time} UTC`;
  const manage = `Open Scratchtree, sign in with ${email}, and open Help & support → Account & plan. In older versions, choose Sync account in the sidebar. Choose Manage subscription or Manage billing to update your payment method in Paddle.`;
  const help = `Need help? Email ${inbox}.`;
  if (kind === 'renewal-failed')
    return {
      subject: 'Your Scratchtree Sync renewal payment failed',
      text: [
        `We couldn’t collect your Scratchtree Sync renewal payment. You can keep syncing until ${cutoff} while you resolve the payment.`,
        `${manage} If your renewal goes through before the deadline, sync will continue.`,
        'If the payment is still unresolved at the deadline, sync will pause. To save a separate copy, use Export backup in Scratchtree. You can keep editing and exporting the notes on your device for free.',
        help,
      ].join('\n\n'),
    };
  return {
    subject: 'Final reminder to update your Scratchtree payment',
    text: [
      `Your Scratchtree Sync renewal is still unpaid. Sync will pause on ${cutoff} unless your renewal goes through by then.`,
      `${manage} If Scratchtree already shows an active subscription, you’re all set.`,
      'While sync is still active, let your devices finish syncing. Choose Export backup to keep a separate copy. If sync pauses, you can keep editing and exporting the notes on each device. You’ll have 180 days after your sync access ends to reconnect to your cloud copy by resuming your subscription.',
      help,
    ].join('\n\n'),
  };
}

export function isResendKey(value: string | undefined): value is string {
  return typeof value === 'string' && /^re_[A-Za-z0-9_-]+$/.test(value);
}

function isResendMessageId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
  );
}

export function createStagingReminderTransport(
  resendKey: string,
  send = fetch,
) {
  if (!isResendKey(resendKey))
    throw Error('Staging reminder sender is not configured.');
  return async (
    message: ReturnType<typeof renderStagingReminder>,
    idempotencyKey: string,
  ) => {
    const response = await send('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(7000),
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(stagingPayload(message, digest(idempotencyKey))),
    }).catch(() => {
      throw new ReminderTransportError(
        'Staging reminder provider could not be reached.',
        { reason: 'provider-unreachable' },
      );
    });
    if (!response.ok)
      throw new ReminderTransportError(
        `Staging reminder provider returned HTTP ${response.status}.`,
        { reason: 'provider-http', httpStatus: response.status },
      );
    let id: unknown;
    try {
      id = record(JSON.parse(await readText(response, 4096)))?.id;
    } catch {
      // Keep response content out of diagnostics.
    }
    if (!isResendMessageId(id))
      throw new ReminderTransportError(
        'Staging reminder provider acceptance was not confirmed.',
        { reason: 'provider-acknowledgment-invalid' },
      );
    return id;
  };
}

function stagingPayload(
  message: ReturnType<typeof renderStagingReminder>,
  correlation: string,
) {
  return {
    from: 'Scratchtree <notifications@mail.scratchtree.barbajoe.tech>',
    to: [inbox],
    reply_to: [inbox],
    subject: `[Staging test] ${message.subject}`,
    text: `Staging test for a synthetic Scratchtree account.\n\n${message.text}`,
    tags: [{ name: 'scratchtree_dispatch', value: correlation }],
  };
}

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface Receipt {
  fingerprint: string;
  correlation: string;
  startedAt: number;
  attemptedAt: number;
  leaseUntil: number;
  acceptedId?: string;
  lastFailure?: ProviderFailure;
  resolved?: 'rejected';
}

export async function stagingReminderStatus(store: StrongStore) {
  const row = await store.read(receiptKey);
  const receipt = record(row?.value);
  if (!row || receipt?.voided === true) return 'clear';
  if (isResendMessageId(receipt?.acceptedId)) return 'accepted';
  if (receipt?.resolved === 'rejected') return 'rejected';
  return 'unresolved';
}

export function createStagingReminders(options: {
  store: StrongStore;
  accountKey: string;
  kind: ReminderKind;
  resendKey: string;
  now?: () => number;
  fetch?: typeof fetch;
  diagnostic?: (entry: DispatchDiagnostic) => void;
}): RenewalReminders {
  const { store, accountKey, kind } = options;
  const now = options.now ?? Date.now;
  const send = createStagingReminderTransport(options.resendKey, options.fetch);
  return {
    accountKey,
    kind,
    async deliver(candidate, verify, stillCurrent) {
      const due = () => reminderDue(candidate.deadline, now()) === kind;
      if (
        !isAccountKey(accountKey) ||
        candidate.accountKey !== accountKey ||
        candidate.kind !== kind ||
        !due()
      )
        return 'skipped';
      const row = await store.read(receiptKey);
      const prior = record(row?.value);
      if (row && !prior) return 'unresolved';
      const receipt = (prior?.voided === true ? undefined : prior) as
        Receipt | undefined;
      if (receipt?.acceptedId || receipt?.resolved === 'rejected')
        return 'skipped';
      const message = renderStagingReminder(candidate);
      const idempotencyKey = `scratchtree/staging-renewal/${digest([
        accountKey,
        kind,
        candidate.subscriptionId,
        candidate.renewalStart,
      ])}`;
      const correlation = digest(idempotencyKey);
      const fingerprint = digest([
        idempotencyKey,
        stagingPayload(message, correlation),
      ]);
      if (
        receipt &&
        (receipt.fingerprint !== fingerprint ||
          !Number.isFinite(receipt.startedAt) ||
          !Number.isFinite(receipt.leaseUntil) ||
          receipt.startedAt > now() ||
          now() >= receipt.startedAt + retryWindow ||
          now() < receipt.leaseUntil)
      )
        return 'unresolved';
      if (!(await verify())) return 'unresolved';
      if (!due()) return 'skipped';
      const attemptedAt = now();
      const startedAt = receipt?.startedAt ?? attemptedAt;
      const leaseUntil = attemptedAt + lease;
      if (leaseUntil >= startedAt + retryWindow) return 'unresolved';
      const attempt: Receipt = {
        fingerprint,
        correlation,
        startedAt,
        attemptedAt,
        leaseUntil,
        lastFailure: receipt?.lastFailure,
      };
      if (!(await store.write(receiptKey, attempt, row?.etag ?? null)))
        return 'unresolved';

      async function settle(next: Receipt | { voided: true }) {
        const saved = await store.read(receiptKey);
        const current = saved?.value as Receipt | undefined;
        return (
          !!saved &&
          current?.fingerprint === fingerprint &&
          current.startedAt === startedAt &&
          current.leaseUntil === leaseUntil &&
          !current.resolved &&
          (current.acceptedId
            ? 'acceptedId' in next && current.acceptedId === next.acceptedId
            : await store.write(receiptKey, next, saved.etag))
        );
      }
      // Re-read the account after claiming so a concurrent renewal can suppress dispatch.
      if (!(await stillCurrent()) || !due()) {
        if (!receipt && !(await settle({ voided: true }))) return 'unresolved';
        return 'skipped';
      }
      if (now() >= leaseUntil) return 'unresolved';
      let acceptedId: string;
      try {
        acceptedId = await send(message, idempotencyKey);
      } catch (error) {
        const lastFailure: ProviderFailure =
          error instanceof ReminderTransportError
            ? error.failure
            : { reason: 'provider-unreachable' };
        if (!(await settle({ ...attempt, lastFailure }).catch(() => false)))
          options.diagnostic?.({ correlation, ...lastFailure });
        return 'unresolved';
      }
      // Recheck the same conditional claim after a lost or failed write, without another send.
      const persistAcceptance = () =>
        settle({ ...attempt, acceptedId }).catch(() => false);
      if ((await persistAcceptance()) || (await persistAcceptance()))
        return 'accepted';
      options.diagnostic?.({
        reason: 'acceptance-receipt-unconfirmed',
        correlation,
        acceptedId,
      });
      return 'unresolved';
    },
  };
}
