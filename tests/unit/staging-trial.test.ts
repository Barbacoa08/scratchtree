import { expect, it } from 'vitest';
import { calendarTrialEnd } from '../../server/billing/trial';

it.each([
  ['2027-01-01', '2027-02-01'],
  ['2027-01-31', '2027-02-28'],
  ['2028-01-31', '2028-02-29'],
  ['2028-02-29', '2028-03-29'],
  ['2027-03-01', '2027-04-01'],
  ['2027-10-31', '2027-11-30'],
  ['2027-12-31', '2028-01-31'],
])('preserves the UTC time and clamps the month for %s', (start, end) => {
  const time = 'T23:59:17.037Z';
  expect(
    new Date(calendarTrialEnd(Date.parse(start + time))).toISOString(),
  ).toBe(end + time);
});
