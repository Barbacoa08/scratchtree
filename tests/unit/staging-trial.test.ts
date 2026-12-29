import { expect, it } from 'vitest';
import { newTrial } from '../../server/billing/trial';

it.each([
  ['2027-01-01', '2027-01-15'],
  ['2027-01-31', '2027-02-14'],
  ['2028-01-31', '2028-02-14'],
  ['2028-02-29', '2028-03-14'],
  ['2027-03-01', '2027-03-15'],
  ['2027-10-31', '2027-11-14'],
  ['2027-12-31', '2028-01-14'],
])('preserves the UTC time across 14 days for %s', (start, end) => {
  const time = 'T23:59:17.037Z';
  expect(
    new Date(newTrial(Date.parse(start + time)).endsAt).toISOString(),
  ).toBe(end + time);
});
