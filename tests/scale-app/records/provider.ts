import assert from 'node:assert/strict';
import type { Route } from '@playwright/test';
import { issuer } from '../integrated/build.ts';
import { mockAccount } from '../integrated/mock-account.ts';

interface Row {
  id: string;
  owner?: string;
  realmId: string;
  publication?: string;
  data?: string;
  head?: { revision: number };
}
interface Mutation {
  txid: string;
  userId: string;
  type: 'insert' | 'upsert' | 'delete';
  keys: string[];
  values?: Row[];
}
interface Change {
  table: string;
  muts: Mutation[];
}
interface Request {
  schema?: Record<string, unknown>;
  lastPull?: { serverRevision: string };
  changes?: Change[];
}

// The loopback fixture models only the SDK calls exercised here. It keeps
// submitted mutations for fault injection, never as application history.
export function provider(origin: string) {
  let offset = 0;
  const account = mockAccount(origin, true, () => Date.now() + offset, true);
  const commits: Change[][] = [];
  const refused: number[] = [];
  const requests: { path: string; sent: number; received?: number }[] = [];
  const user = 'fixture-user';
  let upgrading = false;
  let revisionCount = 0;
  function beginUpgrade(
    snapshot: { slots: unknown[]; parts: unknown[]; libraries: unknown[] },
    revision: number,
  ) {
    assert(!commits.length && revision > 0);
    revisionCount = revision;
    upgrading = true;
    commits.push(
      Object.entries(snapshot).map(([key, rows]) => ({
        table:
          key === 'libraries'
            ? key
            : key === 'slots'
              ? 'catalogSlots'
              : 'catalogParts',
        muts: [
          {
            txid: 'initial',
            userId: user,
            type: 'upsert',
            keys: [],
            values: rows as Row[],
          },
        ],
      })),
    );
  }
  let drop = false;
  let afterReceipt: (() => Promise<void>) | undefined;
  let afterMarker: (() => Promise<void>) | undefined;
  let corrupt = false;
  let nextPull: 'stale' | 'receipt' | 'owner' | undefined;
  let damagedCache = false;
  let damagedReceipt = false;
  // Read bodies at the mock provider. Browser response events can omit the
  // body of a request intercepted by the offline worker or report it twice.
  async function route(route: Route) {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'OPTIONS' || url.origin === origin)
      return account.route(route);
    const entry: (typeof requests)[number] = {
      path: url.pathname.split('/').slice(0, 3).join('/'),
      sent: req.postDataBuffer()?.length ?? 0,
    };
    requests.push(entry);
    const r: Pick<Route, 'request' | 'continue' | 'fulfill' | 'abort'> = {
      request: () => req,
      continue: () => route.continue(),
      abort: () => route.abort(),
      fulfill(options) {
        assert(options?.json !== undefined);
        entry.received = Buffer.byteLength(JSON.stringify(options.json));
        return route.fulfill(options);
      },
    };
    if (
      req.method() === 'GET' &&
      url.origin === issuer &&
      url.pathname.startsWith('/my/')
    ) {
      assert.equal(req.headers().authorization, 'Bearer fixture-bearer');
      const [, , table, key] = url.pathname.split('/');
      const current = new Map<string, Row>();
      for (const entry of commits.flat()) {
        if (entry.table !== table) continue;
        for (const op of entry.muts) {
          for (const row of op.values ?? []) current.set(row.id, row);
          if (op.type === 'delete')
            for (const id of op.keys) current.delete(id);
        }
      }
      if (afterReceipt && table === 'catalogSlots' && key && current.has(key)) {
        const run = afterReceipt;
        afterReceipt = undefined;
        await run();
      }
      if (damagedReceipt && table === 'catalogSlots' && key) {
        damagedReceipt = false;
        current.set(key, { id: key, realmId: user });
      }
      if (afterMarker && table === 'catalogParts' && key?.endsWith('-tip')) {
        const run = afterMarker;
        afterMarker = undefined;
        await run();
      }
      const headers = {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Credentials': 'true',
      };
      if (
        (table === 'catalogSlots' ||
          (table === 'catalogParts' && key?.endsWith('-tip'))) &&
        key
      )
        return r.fulfill({
          headers,
          json: current.get(key) ?? {},
          status: current.has(key) ? 200 : 404,
        });
      assert(
        table === 'catalogParts' && !key && url.searchParams.has('publication'),
      );
      const result = structuredClone(
        [...current.values()].filter(
          (row) => row.publication === url.searchParams.get('publication'),
        ),
      );
      if (corrupt && result.length) {
        result[0].data = 'null';
        corrupt = false;
      }
      return r.fulfill({ headers, json: result });
    }
    if (
      url.origin !== issuer ||
      url.pathname !== '/sync' ||
      req.method() !== 'POST'
    )
      return account.route(r);
    const body: Request = req.postDataJSON();
    if (!body.schema?.catalogParts) return account.route(r);
    assert.equal(req.headers().authorization, 'Bearer fixture-bearer');
    const since = Number(body.lastPull?.serverRevision ?? 0);
    assert(
      Number.isSafeInteger(since) && since >= 0 && since <= commits.length,
    );
    const changes = commits.slice(since).flat();
    const writes = body.changes ?? [];
    if (writes.length) {
      const ops = writes.flatMap(({ table, muts }) =>
        muts.map((op) => ({ ...op, table })),
      );
      const guards = ops.filter((op) => op.table === 'catalogSlots');
      if (upgrading) {
        assert(ops.length === 1 || ops.length === 2);
        for (const op of ops) {
          assert(
            op.type === 'insert' &&
              op.txid &&
              op.txid === ops[0].txid &&
              op.userId === user,
          );
          assert(['catalogParts', 'catalogSlots'].includes(op.table));
          for (const row of op.values ?? []) {
            assert(row.realmId === user && (!row.owner || row.owner === user));
            assert(
              !commits
                .flat()
                .some(
                  (change) =>
                    change.table === op.table &&
                    change.muts.some((m) =>
                      m.values?.some((r) => r.id === row.id),
                    ),
                ),
            );
          }
        }
        if (guards.length) {
          assert.equal(guards.length, 1);
          assert.equal(guards[0].values?.[0].head?.revision, revisionCount + 1);
          assert(
            ops
              .find((o) => o.table === 'catalogParts')
              ?.values?.[0].id.endsWith('-tip'),
          );
          revisionCount++;
          upgrading = false;
        }
        commits.push(structuredClone(writes));
      } else {
        assert.equal(guards.length, 1);
        const guard = guards[0];
        assert(
          guard.txid && guard.type === 'insert' && guard.values?.length === 1,
        );
        const revision = guard.values[0].head?.revision;
        assert(revision && revision <= revisionCount + 1);
        assert(guard.values[0].id.endsWith('-' + revision));
        for (const op of ops) {
          assert(op.txid === guard.txid && op.userId === user);
          assert(
            op === guard ||
              (op.table === 'catalogParts' &&
                ['upsert', 'delete'].includes(op.type)),
          );
          for (const row of op.values ?? [])
            assert(row.realmId === user && (!row.owner || row.owner === user));
        }
        if (revision === revisionCount + 1) {
          revisionCount++;
          commits.push(structuredClone(writes));
        } else refused.push(revision);
      }
      if (drop) {
        drop = false;
        return r.abort();
      }
    }
    let revision = commits.length;
    const result = structuredClone(changes);
    if (nextPull && !writes.length) {
      assert(since && since < revision);
      if (nextPull === 'stale') {
        result.length = 0;
        revision = since;
      } else if (nextPull === 'owner') {
        // Replace an unchanged source page in the SDK pull. Its key, text,
        // and receipt remain valid, but it no longer belongs to this account.
        const existing = commits[since - 1]
          .find((c) => c.table === 'catalogParts')
          ?.muts.find((m) =>
            m.values?.some((row) => row.id.includes('-text-')),
          );
        const page = existing?.values?.find((row) => row.id.includes('-text-'));
        assert(existing && page);
        result.push({
          table: 'catalogParts',
          muts: [
            {
              ...existing,
              keys: [page.id],
              values: [{ ...page, owner: 'different-user' }],
            },
          ],
        });
      } else {
        // Keep a valid, contiguous history and publication ID, but change
        // the commitment in the previously confirmed receipt.
        const slot = structuredClone(
          commits[since - 1].find((c) => c.table === 'catalogSlots'),
        );
        const head = slot?.muts[0].values?.[0].head;
        assert(
          slot && head && 'digest' in head && typeof head.digest === 'string',
        );
        head.digest =
          (head.digest[0] === 'a' ? 'b' : 'a') + head.digest.slice(1);
        result.unshift(slot);
      }
      nextPull = undefined;
    }
    for (const { muts, table } of result)
      for (const mut of muts) {
        if (mut.values) {
          mut.keys = mut.values.map((row) => row.id);
          mut.type = 'upsert';
          if (damagedCache && table === 'catalogParts' && mut.values.length) {
            mut.values[0].data = 'null';
            damagedCache = false;
          }
        }
      }
    return r.fulfill({
      headers: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Credentials': 'true',
      },
      json: {
        dbId: 'fixture-db',
        schema: body.schema,
        serverRevision: String(revision),
        changes: result,
        realms: [user],
        inviteRealms: [],
      },
    });
  }
  return {
    route,
    beginUpgrade,
    commits,
    refused,
    requests,
    blocked: account.blocked,
    advanceDays: (days: number) => {
      offset += days * 86400000;
    },
    counts: account.counts,
    afterNextReceipt: (run: () => Promise<void>) => {
      afterReceipt = run;
    },
    afterNextMarker: (run: () => Promise<void>) => {
      afterMarker = run;
    },
    dropReply: () => {
      drop = true;
    },
    damageReceipt: () => {
      damagedReceipt = true;
    },
    damageNextPull: (fault: 'stale' | 'receipt' | 'owner') => {
      nextPull = fault;
    },
    damageColdCache: () => {
      damagedCache = true;
    },
    corruptRead: () => {
      corrupt = true;
    },
  };
}
