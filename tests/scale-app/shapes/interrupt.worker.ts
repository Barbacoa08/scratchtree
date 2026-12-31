import '../../../src/lib/catalog/retention.worker';

// Only this disposable worker changes IndexedDB behavior. Keep the first
// cleanup write open until the driver crashes the renderer. The launcher
// bounds the run and closes the profile on a missing signal.
const add = IDBObjectStore.prototype.add;
IDBObjectStore.prototype.add = function (value, ...rest) {
  const request = add.call(this, value, ...rest);
  if (
    this.name === 'receipts' &&
    value?.command?.change?.kind === 'retention'
  ) {
    request.addEventListener('success', () => {
      const hold = () => {
        this.getKey(request.result).addEventListener('success', hold);
      };
      hold();
      console.info('Scale cleanup receipt pending');
    });
  }
  return request;
};
