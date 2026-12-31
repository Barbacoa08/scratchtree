import { check, fields } from './transfer-validation';

// Cloud-only preparation and release have the same payload at distinct IDs.
// The seed digest covers the entire immutable revision-one slot.
export interface CloudReceipt {
  id: string;
  mode: 'cloud-v1';
  issuer: string;
  epoch: string;
  shared: string;
  seed: string;
}

export function validateCloudReceipt(
  value: unknown,
  issuer: string,
  id: string,
): asserts value is CloudReceipt {
  check(fields(value, ['id', 'mode', 'issuer', 'epoch', 'shared', 'seed']));
  const row = value as CloudReceipt;
  const hash = /^[a-f0-9]{64}$/;
  check(
    /^(b1|r1)-[a-f0-9]{64}$/.test(id) &&
      row.id === id &&
      row.mode === 'cloud-v1' &&
      row.issuer === issuer &&
      typeof row.epoch === 'string' &&
      row.epoch.length > 0 &&
      row.epoch.isWellFormed() &&
      new TextEncoder().encode(row.epoch).length <= 128 &&
      typeof row.shared === 'string' &&
      hash.test(row.shared) &&
      typeof row.seed === 'string' &&
      hash.test(row.seed),
  );
}
