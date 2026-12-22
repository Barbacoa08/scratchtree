// A longer error retention period requires fresh consent before any delivery.
declare const SCRATCHTREE_EXTENDED_RETENTION: boolean;
const extended =
  typeof SCRATCHTREE_EXTENDED_RETENTION !== 'undefined' &&
  SCRATCHTREE_EXTENDED_RETENTION;
export const healthNotices = {
  standard: 'health-v4-30',
  extended: 'health-v4-90',
};
export const healthNotice = extended
  ? healthNotices.extended
  : healthNotices.standard;
export const reportRetention = extended ? 'up to 90 days' : '30 days';
