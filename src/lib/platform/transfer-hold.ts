// This message can appear before the workspace mounts. Never expose an
// underlying database, account, or operator error in its place.
export class TransferHold extends Error {
  constructor(
    message = 'This transfer has not been released for editing. Keep the original notes until the transfer is verified.',
  ) {
    super(message);
  }
}
