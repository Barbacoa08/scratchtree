/** An interrupted submission may already have committed. Only an explicit
 * review can archive its source. The archive never submits a note. */
export interface RecoveryReview {
  file: Blob;
  pending: number;
  archive(): Promise<void>;
}

export class InterruptedWorkspace extends Error {
  constructor(readonly prepare: () => Promise<RecoveryReview>) {
    super('Review and archive interrupted work before opening these notes.');
  }
}
