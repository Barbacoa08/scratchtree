import { version as appVersion } from '../../../package.json';

/** Local diagnostics exclude messages and arbitrary stack text. */

const names = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
]);
export interface ClientDiagnostic {
  readonly version: string;
  readonly reference: string;
  readonly time: string;
  readonly name: string;
  readonly status: number;
}
let current: ClientDiagnostic | undefined;

function property(value: unknown, key: string): unknown {
  try {
    return value !== null && typeof value === 'object'
      ? (value as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}
export function captureDiagnostic(
  error: unknown,
  status: number,
): ClientDiagnostic {
  let reference = 'ST-0000000000000000';
  let time = 'unavailable';
  try {
    reference =
      'ST-' +
      Array.from(crypto.getRandomValues(new Uint32Array(2)), (value) =>
        value.toString(16).padStart(8, '0').toUpperCase(),
      ).join('');
  } catch {
    /* The fixed fallback reference carries no user data. */
  }
  try {
    time = new Date().toISOString();
  } catch {
    /* Optional timestamp. */
  }

  const name = property(error, 'name');
  const record: ClientDiagnostic = {
    version: appVersion,
    reference,
    time,
    name: typeof name === 'string' && names.has(name) ? name : 'Error',
    status:
      Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500,
  };
  current = record;

  return record;
}
export function diagnosticText(): string {
  return current ? JSON.stringify(current, null, 2) : '';
}
