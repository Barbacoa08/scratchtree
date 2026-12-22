import {
  paymentPage,
  paddleEnvironment,
  type BillingEnvironment,
} from './environment';
import { cancelBefore } from '../../src/lib/sync/checkout-policy';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  isAccountKey,
  providerId,
  readText,
  record,
  type Offer,
  type EarlyIntent,
  type EarlyPreparation,
  type StrongStore,
} from './service';

const handoffDuration = 5 * 60_000;
const sessionDuration = 15 * 60_000;
const cookieName = '__Host-scratchtree-payment';
const secret = () => randomBytes(32).toString('base64url');
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const credential = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;

interface PaymentRecord {
  accountKey: string;
  email: string;
  transactionId?: string;
  version?: number;
  preparing?: boolean;
  offer: Offer;
  firstChargeAt?: number;
  claimHash: string;
  expiresAt: number;
  session?: { hash: string; expiresAt: number };
}

export function createPaymentHandoff(options: {
  store: StrongStore;
  environment?: BillingEnvironment;
  checkoutUrl: string;
  clientToken: string;
  current: (
    accountKey: string,
    transactionId: string,
    offer: Offer,
    firstChargeAt?: number,
  ) => Promise<number | false>;
  early?: {
    pendingDeadline(intent: EarlyIntent): Promise<number | false>;
    prepareEarly(
      intent: EarlyIntent,
      country: string,
      postal: string,
    ): Promise<EarlyPreparation>;
  };
  now?: () => number;
}) {
  const environment = options.environment ?? 'sandbox';
  const paymentUrl = paymentPage(options.checkoutUrl, environment);
  if (
    !paymentUrl ||
    !paddleEnvironment[environment].clientToken.test(options.clientToken)
  )
    throw Error('Invalid payment page configuration.');
  const now = options.now ?? Date.now;
  const storageKey = (id: string) => `handoffs/${id}`;
  const load = async (id: string) => {
    const row = await options.store.read(storageKey(id));
    return row ? { etag: row.etag, value: row.value as PaymentRecord } : null;
  };
  const valid = (input: string, expected: string) =>
    timingSafeEqual(
      Buffer.from(digest(input), 'hex'),
      Buffer.from(expected, 'hex'),
    );
  const cookie = (value: string, seconds: number) =>
    `${cookieName}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Strict`;
  function pending(row: PaymentRecord): EarlyIntent | undefined {
    const { accountKey, email, offer, version, firstChargeAt } = row;
    if (
      row.transactionId ||
      row.preparing ||
      !offer?.cardless ||
      version === undefined ||
      firstChargeAt === undefined
    )
      return;
    return { accountKey, email, offer, version, firstChargeAt };
  }
  function current(row: PaymentRecord) {
    const intent = pending(row);
    if (intent) return options.early?.pendingDeadline(intent);
    return (
      row.offer &&
      row.transactionId &&
      options.current(
        row.accountKey,
        row.transactionId,
        row.offer,
        ...(row.firstChargeAt !== undefined ? [row.firstChargeAt] : []),
      )
    );
  }
  const visible = (
    {
      email,
      transactionId,
      offer: { amount, interval },
      firstChargeAt,
    }: PaymentRecord,
    checkoutId: string,
  ) => ({
    checkoutId,
    email,
    transactionId,
    amount,
    interval,
    ...(firstChargeAt !== undefined && {
      firstChargeAt: new Date(firstChargeAt).toISOString(),
      cancelBefore: cancelBefore(firstChargeAt),
      dueTodayCents: 0,
      mode: 'deferred',
    }),
    clientToken: options.clientToken,
  });

  async function issueLink(
    terms:
      | EarlyIntent
      | {
          accountKey: string;
          email: string;
          transactionId: string;
          offer: Offer;
          firstChargeAt?: number;
        },
  ) {
    if (!!terms.offer.cardless !== (terms.firstChargeAt !== undefined))
      throw Error('Invalid payment terms.');
    if (
      !isAccountKey(terms.accountKey) ||
      ('transactionId' in terms
        ? !providerId(terms.transactionId, 'txn')
        : !options.early)
    )
      throw Error('Invalid purchase handoff.');
    const id = secret();
    const claim = secret();
    const data: PaymentRecord = {
      ...terms,
      claimHash: digest(claim),
      expiresAt: now() + handoffDuration,
    };
    if (!(await options.store.write(storageKey(id), data, null)))
      throw Error('Could not reserve purchase handoff.');
    const url = new URL(options.checkoutUrl);
    url.hash = `${id}.${claim}`;
    return url.href;
  }

  return {
    issue(
      accountKey: string,
      email: string,
      transactionId: string,
      offer: Offer,
      firstChargeAt?: number,
    ) {
      return issueLink({
        accountKey,
        email,
        transactionId,
        offer,
        firstChargeAt,
      });
    },
    issueEarly(intent: EarlyIntent) {
      return issueLink(intent);
    },
    async handle(request: Request) {
      const headers = new Headers({
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      const json = (data: unknown, status = 200) =>
        Response.json(data, { headers, status });
      if (
        request.method !== 'GET' &&
        request.headers.get('Origin') !== paymentUrl.origin
      )
        return json(
          {
            error: 'This payment session requires Scratchtree’s payment page.',
          },
          403,
        );
      try {
        const existing = (request.headers.get('Cookie') ?? '')
          .split(';')
          .map((part) => part.trim())
          .find((part) => part.startsWith(`${cookieName}=`))
          ?.slice(cookieName.length + 1);
        const proof = credential.exec(existing ?? '');
        const previous = proof ? await load(proof[1]) : null;
        const previousSession = previous?.value.session;
        const active =
          proof &&
          previousSession &&
          previousSession.expiresAt > now() &&
          valid(proof[2], previousSession.hash)
            ? previous?.value
            : undefined;
        if (request.method === 'GET') {
          const deadline = active && (await current(active));
          const remainingMs =
            deadline && previousSession
              ? Math.min(deadline, previousSession.expiresAt) - now()
              : 0;
          return active && remainingMs > 0
            ? json({ ...visible(active, proof![1]), remainingMs })
            : json({ error: 'Open a fresh checkout from Scratchtree.' }, 401);
        }
        if (request.method === 'DELETE') {
          const expected = request.headers.get('X-Checkout-Id');
          if (!expected || expected !== proof?.[1])
            return json({ error: 'This checkout has changed.' }, 409);
          if (
            active &&
            proof &&
            previous &&
            !(await options.store.write(
              storageKey(proof[1]),
              { ...active, session: undefined, expiresAt: 0 },
              previous.etag,
            ))
          )
            return json(
              { error: 'Checkout changed. Try clearing it again.' },
              409,
            );
          headers.set('Set-Cookie', cookie('', 0));
          return json({ cleared: true });
        }
        if (request.method !== 'POST')
          return json({ error: 'Method is not allowed.' }, 405);
        const mediaType = request.headers
          .get('Content-Type')
          ?.split(';')[0]
          .trim()
          .toLowerCase();
        if (mediaType !== 'application/json')
          return json({ error: 'Use application/json.' }, 415);
        const body = record(JSON.parse(await readText(request, 256)));
        if (body?.action === 'prepare') {
          const stale = () =>
            json(
              {
                error:
                  'Checkout changed or expired. Refresh your account in Scratchtree.',
              },
              409,
            );
          if (
            !active ||
            !previous ||
            !proof ||
            proof[1] !== body.checkoutId ||
            !options.early
          )
            return stale();
          const intent = pending(active);
          if (!intent) return stale();
          const { country, postalCode } = body;
          if (
            typeof country !== 'string' ||
            !/^[A-Z]{2}$/.test(country) ||
            typeof postalCode !== 'string' ||
            !/^[a-zA-Z0-9 -]{0,16}$/.test(postalCode) ||
            (country === 'US' && !/^\d{5}(-\d{4})?$/.test(postalCode))
          )
            return json(
              { error: 'Check your billing country and postal code.' },
              400,
            );
          const path = storageKey(proof[1]);
          // Claim once before any provider writes. Never persist the location.
          if (
            !(await options.early.pendingDeadline(intent)) ||
            previousSession!.expiresAt <= now() ||
            !(await options.store.write(
              path,
              { ...active, preparing: true },
              previous.etag,
            ))
          )
            return stale();
          const claimed = await load(proof[1]);
          if (
            !claimed?.value.preparing ||
            claimed.value.session?.hash !== previousSession!.hash
          )
            return stale();
          const result = await options.early.prepareEarly(
            intent,
            country,
            postalCode,
          );
          if (typeof result !== 'string') {
            if (
              !(await options.store.write(
                path,
                { ...active, version: result.retryVersion },
                claimed.etag,
              ))
            )
              return stale();
            return json(
              {
                error:
                  'Paddle could not verify that billing country and postal code. Check both and try again.',
              },
              400,
            );
          }
          const transactionId = result;
          const bound = { ...active, transactionId, version: undefined };
          if (
            !providerId(transactionId, 'txn') ||
            previousSession!.expiresAt <= now() ||
            !(await options.store.write(path, bound, claimed.etag))
          )
            return stale();
          return json(visible(bound, proof[1]));
        }
        const input = body?.handoff;
        const matched =
          typeof input === 'string' ? credential.exec(input) : null;
        if (!matched)
          return json(
            { error: 'Open a fresh checkout from Scratchtree.' },
            400,
          );
        const [, id, claim] = matched;
        const link = await load(id);
        if (
          !link ||
          link.value.session ||
          link.value.expiresAt <= now() ||
          !valid(claim, link.value.claimHash) ||
          !(await current(link.value))
        )
          return json(
            {
              error:
                'This checkout link has expired or has already been used. Open a fresh checkout from Scratchtree.',
            },
            409,
          );
        if (active && active.accountKey !== link.value.accountKey)
          return json(
            {
              error:
                'An active checkout belongs to a different account. Clear that checkout and return to Scratchtree.',
              checkoutId: proof![1],
            },
            409,
          );
        const session = secret();
        if (
          !(await options.store.write(
            storageKey(id),
            {
              ...link.value,
              session: {
                hash: digest(session),
                expiresAt: now() + sessionDuration,
              },
            },
            link.etag,
          ))
        )
          return json(
            {
              error:
                'This checkout link was already used. Open a fresh checkout from Scratchtree.',
            },
            409,
          );
        headers.set(
          'Set-Cookie',
          cookie(`${id}.${session}`, sessionDuration / 1000),
        );
        return json(visible(link.value, id));
      } catch {
        return json(
          {
            error:
              'This payment session is unavailable. Open a fresh checkout from Scratchtree.',
          },
          503,
        );
      }
    },
  };
}
