import { describe, expect, it, vi } from 'vitest';
import { createCatalogHandler } from '../../server/catalog/handler';
import { catalogHttp } from '../../src/lib/catalog/cloud-http';
import type {
  CatalogPort,
  Head,
  Proposal,
} from '../../src/lib/catalog/cloud-protocol';

const url = 'https://catalog.test.invalid/api/catalog';
const origin = 'https://editor.test.invalid';
const account = 'owner-1';
const token = 'synthetic-token';
const bytes = Uint8Array.of(0, 255, 16, 0, 42);
const proposal: Proposal = {
  account,
  library: 'f1912499-62fb-4ab7-bbd0-a0e84c85cd99',
  id: 'eff23f9e-a709-4d75-a302-408c7d669e69',
  base: 0,
  chunks: ['43a32d4c7d0f9e1d96870eaca07a6a6d9e77ff40952ecfffbb4a3b966d4acc5a'],
  size: 5,
};
const accepted: Head = { ...proposal, revision: 1, bytes: 5 };

function fixture(
  authenticate: (token: string) => Promise<string | null> = async (secret) =>
    secret === token ? account : null,
) {
  let stored: Uint8Array | undefined;
  let head: Head | null = null;
  const port = vi.fn((actor: string): CatalogPort => {
    if (actor !== account) throw Error('Unexpected actor');
    return {
      head: async () => head,
      prepare: async () => (stored ? [] : [0]),
      put: async (_proposal, _index, data) => {
        stored = data;
      },
      publish: async () => {
        head = accepted;
        return { status: 'accepted', head };
      },
      get: async () => {
        if (!stored) throw Error('Missing chunk');
        return stored;
      },
    };
  });
  return {
    handler: createCatalogHandler({ origin, authenticate, port }),
    port,
  };
}

function clientOptions(request: typeof fetch) {
  return {
    url,
    account,
    token: async () => token,
    signal: new AbortController().signal,
    request,
  };
}

function post(data: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    body: JSON.stringify(data),
    headers: {
      Origin: origin,
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      ...headers,
    },
  });
}

describe('catalog HTTP boundary', () => {
  it('round-trips the five authenticated operations and preserves binary chunk bytes', async () => {
    const { handler, port } = fixture();
    let rawUploads = 0;
    const request: typeof fetch = async (input, init) => {
      expect(String(input)).toBe(url);
      expect(init).toMatchObject({
        method: 'POST',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      });
      const headers = new Headers(init?.headers);
      headers.set('Origin', origin);
      const request = new Request(input, { ...init, headers });
      if (request.headers.get('content-type') === 'application/octet-stream') {
        rawUploads += 1;
        const frame = new Uint8Array(await request.clone().arrayBuffer());
        expect(frame.slice(-bytes.length)).toEqual(bytes);
      }
      const response = await handler(request);
      expect(response.headers.get('cache-control')).toBe('no-store');
      return response;
    };
    const client = catalogHttp(clientOptions(request));
    expect(await client.head()).toBeNull();
    expect(await client.prepare(proposal)).toEqual([0]);
    await client.put(proposal, 0, bytes);
    expect(await client.prepare(proposal)).toEqual([]);
    expect(await client.publish(proposal)).toEqual({
      status: 'accepted',
      head: accepted,
    });
    expect(await client.head()).toEqual(accepted);
    expect(await client.get(accepted, 0)).toEqual(bytes);
    expect(rawUploads).toBe(1);
    expect(port.mock.calls).toEqual(Array.from({ length: 7 }, () => [account]));
  });

  it('allows preflight only from the configured editor and never opens a port for it', async () => {
    const authenticate = vi.fn(async () => account);
    const { handler, port } = fixture(authenticate);
    const preflight = (requestOrigin: string, method = 'POST') =>
      new Request(url, {
        method: 'OPTIONS',
        headers: {
          Origin: requestOrigin,
          'Access-Control-Request-Method': method,
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      });
    const response = await handler(preflight(origin));
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(origin);
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
    for (const requestOrigin of ['', 'null', origin + '.invalid'])
      expect((await handler(preflight(requestOrigin))).status).toBe(403);
    expect((await handler(preflight(origin, 'DELETE'))).status).toBe(405);
    expect(authenticate).toHaveBeenCalledTimes(0);
    expect(port).toHaveBeenCalledTimes(0);
  });

  it('rejects unauthorized callers and account mismatches before the account port opens', async () => {
    const { handler, port } = fixture();
    const cases = [
      [post({ op: 'head', account }, { Authorization: 'Bearer unknown' }), 401],
      [post({ op: 'head', account: 'owner-2' }), 403],
      [post({ op: 'head', account }, { Origin: origin + '.invalid' }), 403],
      [
        post({
          op: 'prepare',
          account,
          proposal: { ...proposal, account: 'owner-2' },
        }),
        403,
      ],
      [
        post({
          op: 'get',
          account,
          head: { ...accepted, account: 'owner-2' },
          index: 0,
        }),
        403,
      ],
    ] as const;
    for (const [request, status] of cases)
      expect((await handler(request)).status).toBe(status);
    expect(port).toHaveBeenCalledTimes(0);
  });

  it('keeps authentication exception details out of responses', async () => {
    const { handler, port } = fixture(async (secret) => {
      throw Error('Private authenticator detail ' + secret);
    });
    const response = await handler(post({ op: 'head', account }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(
      /synthetic-token|authenticator detail/,
    );
    expect(port).toHaveBeenCalledTimes(0);
  });

  it('does not open a port after request cancellation during authentication', async () => {
    let finishAuth!: (account: string) => void;
    const auth = new Promise<string>((resolve) => {
      finishAuth = resolve;
    });
    let startAuth!: () => void;
    const started = new Promise<void>((resolve) => {
      startAuth = resolve;
    });
    const { handler, port } = fixture(() => {
      startAuth();
      return auth;
    });
    const cancel = new AbortController();
    const request = new Request(post({ op: 'head', account }), {
      signal: cancel.signal,
    });
    const pending = handler(request);
    await started;
    cancel.abort();
    expect((await pending).status).toBe(408);
    finishAuth(account);
    await auth;
    expect(port).toHaveBeenCalledTimes(0);
  });

  it('rejects malformed requests and caps a streamed request without a content length', async () => {
    const { handler, port } = fixture();
    const contentType = 'application/json';
    const invalid = [
      [post({ op: 'head', account, ignored: true }), 400],
      [post({ op: 'get', account, head: accepted, index: 1 }), 400],
      [post({ op: 'put', account, proposal, index: 0 }), 400],
      [post({ op: 'head', account }, { 'Content-Type': 'text/plain' }), 415],
      [
        post(
          { op: 'head', account },
          { 'Content-Type': contentType, 'Content-Length': '100000000' },
        ),
        413,
      ],
    ] as const;
    for (const [request, status] of invalid)
      expect((await handler(request)).status).toBe(status);

    let cancelled = false;
    const request = new Request(url, {
      method: 'POST',
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(40_000));
        },
        cancel() {
          cancelled = true;
        },
      }),
      headers: post({ op: 'head', account }).headers,
      duplex: 'half',
    } as RequestInit);
    expect((await handler(request)).status).toBe(413);
    expect(cancelled).toBe(true);
    expect(port).toHaveBeenCalledTimes(0);
  });
});

describe('catalog HTTP client', () => {
  it('accepts an empty streamed upload acknowledgment and rejects acknowledgment bytes', async () => {
    const acknowledgment = (extra?: Uint8Array) => {
      const response = new Response(null, { status: 204 });
      // Chromium's Fetch response exposes this as a stream at the HTTP boundary.
      const body = new ReadableStream({
        start(controller) {
          if (extra) controller.enqueue(extra);
          controller.close();
        },
      });
      return Object.defineProperty(response, 'body', { value: body });
    };
    const empty = catalogHttp(clientOptions(async () => acknowledgment()));
    await expect(empty.put(proposal, 0, bytes)).resolves.toBeUndefined();
    const extra = catalogHttp(clientOptions(async () => acknowledgment(bytes)));
    await expect(extra.put(proposal, 0, bytes)).rejects.toThrow();
  });

  it('fails insecure or ambiguous endpoint configuration before it asks for a credential', async () => {
    const request = vi.fn<typeof fetch>();
    const getToken = vi.fn(async () => token);
    for (const endpoint of [
      'http://catalog.test.invalid/api/catalog',
      'https://user:password@catalog.test.invalid/api/catalog',
      url + '?other=path',
      url + '#fragment',
    ]) {
      await expect(async () =>
        catalogHttp({
          ...clientOptions(request),
          url: endpoint,
          token: getToken,
        }).head(),
      ).rejects.toThrow();
    }
    expect(getToken).toHaveBeenCalledTimes(0);
    expect(request).toHaveBeenCalledTimes(0);
  });

  it('rejects an oversized or malformed success response rather than confirming work', async () => {
    for (const response of [
      Response.json({ ...accepted, account: 'owner-2' }),
      Response.json({ ...accepted, unexpected: true }),
      new Response(' '.repeat(40_000), {
        headers: { 'Content-Type': 'application/json' },
      }),
      new Response(JSON.stringify(accepted)),
      Response.redirect('https://other.test.invalid', 307),
    ]) {
      const client = catalogHttp(clientOptions(async () => response));
      await expect(client.head()).rejects.toThrow();
    }
    const client = catalogHttp(
      clientOptions(
        async () =>
          new Response(new Uint8Array(5), {
            headers: { 'Content-Type': 'application/octet-stream' },
          }),
      ),
    );
    await expect(client.get(accepted, 0)).rejects.toThrow();
  });

  it('verifies an acknowledgment against the proposal captured before transmission', async () => {
    const submitted = { ...proposal, chunks: [...proposal.chunks] };
    const client = catalogHttp(
      clientOptions(async () => {
        submitted.chunks[0] = 'a'.repeat(64);
        return Response.json({ status: 'accepted', head: accepted });
      }),
    );
    await expect(client.publish(submitted)).resolves.toEqual({
      status: 'accepted',
      head: accepted,
    });
  });

  it('does not start transport after sign-out while a token request is still pending', async () => {
    const session = new AbortController();
    const request = vi.fn<typeof fetch>();
    let finish!: (token: string) => void;
    const tokenReady = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const client = catalogHttp({
      ...clientOptions(request),
      signal: session.signal,
      token: () => tokenReady,
    });
    const pending = client.head();
    const failure = expect(pending).rejects.toThrow('Session ended');
    session.abort(new Error('Session ended'));
    await failure;
    finish(token);
    await tokenReady;
    expect(request).toHaveBeenCalledTimes(0);
  });

  it('stops a hung operation at its deadline and does not restart it automatically', async () => {
    const timeout = new AbortController();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(timeout.signal);
    let called!: () => void;
    const started = new Promise<void>((resolve) => {
      called = resolve;
    });
    const request = vi.fn<typeof fetch>(async () => {
      called();
      return new Promise<Response>(() => {});
    });
    try {
      const client = catalogHttp(clientOptions(request));
      const pending = client.head();
      const failure = expect(pending).rejects.toThrow();
      await started;
      timeout.abort(new DOMException('Timed out', 'TimeoutError'));
      await failure;
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});
it('rejects duplicate fields and numbers rounded during parsing before dispatch', async () => {
  const { handler, port } = fixture();
  for (const body of [
    '{"op":"head","account":"other","account":"owner-1"}',
    JSON.stringify({ op: 'prepare', account, proposal }).replace(
      '"base":0',
      '"base":1e-1000',
    ),
  ]) {
    const request = new Request(post({}), { body });
    expect((await handler(request)).status).toBe(400);
  }
  expect(port).not.toHaveBeenCalled();
});
