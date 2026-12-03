import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  isAccountKey,
  providerId,
  readText,
  record,
  type Offer,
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
  transactionId: string;
  amount: number;
  interval: 'month' | 'year';
  claimHash: string;
  expiresAt: number;
  session?: { hash: string; expiresAt: number };
}

export function createPaymentHandoff(options: {
  store: StrongStore;
  checkoutUrl: string;
  clientToken: string;
  now?: () => number;
}) {
  const paymentUrl = new URL(options.checkoutUrl);
  if (
    paymentUrl.protocol !== 'https:' ||
    paymentUrl.pathname !== '/payments/' ||
    !/^test_[A-Za-z0-9_]+$/.test(options.clientToken)
  )
    throw Error('Invalid sandbox payment page configuration.');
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
  const visible = ({
    email,
    transactionId,
    amount,
    interval,
  }: PaymentRecord) => ({
    email,
    transactionId,
    amount,
    interval,
    clientToken: options.clientToken,
  });

  return {
    async issue(
      accountKey: string,
      email: string,
      transactionId: string,
      offer: Offer,
    ) {
      if (!isAccountKey(accountKey) || !providerId(transactionId, 'txn'))
        throw Error('Invalid purchase handoff.');
      const id = secret();
      const claim = secret();
      const data: PaymentRecord = {
        accountKey,
        email,
        transactionId,
        amount: offer.amount,
        interval: offer.interval,
        claimHash: digest(claim),
        expiresAt: now() + handoffDuration,
      };
      if (!(await options.store.write(storageKey(id), data, null)))
        throw Error('Could not reserve purchase handoff.');
      const url = new URL(paymentUrl);
      url.hash = `${id}.${claim}`;
      return url.href;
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
        if (request.method === 'GET')
          return active
            ? json(visible(active))
            : json({ error: 'Open a fresh checkout from Scratchtree.' }, 401);
        if (request.method === 'DELETE') {
          if (active && proof && previous)
            await options.store.write(
              storageKey(proof[1]),
              { ...active, session: undefined, expiresAt: 0 },
              previous.etag,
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
        const input = record(JSON.parse(await readText(request, 256)))?.handoff;
        const matched =
          typeof input === 'string' ? credential.exec(input) : null;
        if (!matched)
          return json(
            { error: 'Open a fresh checkout from Scratchtree.' },
            400,
          );
        const [, id, claim] = matched;
        const pending = await load(id);
        if (
          !pending ||
          pending.value.session ||
          pending.value.expiresAt <= now() ||
          !valid(claim, pending.value.claimHash)
        )
          return json(
            {
              error:
                'This checkout link has expired or has already been used. Open a fresh checkout from Scratchtree.',
            },
            409,
          );
        if (active && active.accountKey !== pending.value.accountKey)
          return json(
            {
              error:
                'An active checkout belongs to a different account. Clear that checkout and return to Scratchtree.',
            },
            409,
          );
        const session = secret();
        if (
          !(await options.store.write(
            storageKey(id),
            {
              ...pending.value,
              session: {
                hash: digest(session),
                expiresAt: now() + sessionDuration,
              },
            },
            pending.etag,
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
        return json(visible(pending.value));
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
