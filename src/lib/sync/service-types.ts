import type { SharedItem } from './types';

export type AuthPhase =
  | 'signed-out'
  | 'email'
  | 'sending-code'
  | 'code'
  | 'verifying'
  | 'syncing'
  | 'signed-in'
  | 'signing-out';
export type AuthState = {
  phase: AuthPhase;
  open: boolean;
  email: string;
  error: string | null;
  canCancel: boolean;
  /** The captured request is still pending, but the dialog may be closed. */
  pendingRecovery?: boolean;
  /** The initial setup restart supports cancellation through the account host. */
  restartingSetup?: boolean;
  authenticated: boolean;
  configured: boolean;
  registrationAvailable?: boolean;
  join?: { localNotes: number; cloudNotes: number } | null;
};
export type AuthPort = {
  replyAddress?(): string | undefined;
  subscribe(listener: (s: AuthState) => void): () => void;
  showSignIn(): void;
  submitEmail(email: string): Promise<void>;
  submitCode(code: string): Promise<void>;
  restartSignIn?(): void;
  dismiss(): void;
  signOut(): Promise<void>;
  retrySync(): Promise<void>;
  mergeNotes?(): Promise<void>;
};
// Closed vocabulary for diagnostics. Display strings can contain account context.
export type SyncIssue =
  | 'syncWaiting'
  | 'syncIncoming'
  | 'syncSignIn'
  | 'syncTimeout'
  | 'syncNetwork'
  | 'syncUnavailable'
  | 'syncDenied'
  | 'syncInvalid'
  | 'syncCapacity'
  | 'syncAdoption'
  | 'integrity'
  | 'syncFailed';
export type SyncState = {
  // Reference identity only. These markers never go into a log or report.
  scope?: object;
  attempt?: { manual: boolean };
  issue?: SyncIssue;
  incoming?: boolean;
  pending?: boolean;
  quiet?: boolean;
  conflict?: boolean;
  state: 'local-only' | 'offline' | 'needs-sync' | 'syncing' | 'up-to-date';
  lastConfirmed: number | null;
  /** A verified expired setup can use one deliberate restart if the notes fit. */
  setupRestart?: 'available' | 'over-limit' | 'exhausted';
  /** Verified shared text on the same library, independent of device drafts. */
  confirmedStorage?: { epoch: string; bytes: number };
  detail: string | null;
  recoveries: number;
  readOnlyRecovery?: boolean;
  copyConflict?: boolean;
  copyResolved?: boolean;
  detachedCopy?: boolean;
  hasCopyArchives?: boolean;
  overflow?: {
    epoch?: string;
    invalid?: boolean;
    items: number;
    correctable?: boolean;
  };
};
export type CopyExport = { file?: Blob };
export type CopyReview = CopyExport & { archive(): Promise<void> };
export class OverflowReviewError extends Error {
  constructor(readonly reason: 'stale' | 'access' | 'connection') {
    super(
      {
        stale:
          'The reviewed notes changed. Nothing was removed. Close this dialog, then choose Review raw notes and select the notes again.',
        access:
          'Sync access could not be verified. Nothing was removed. Close this dialog, check your sign-in and sync access, then choose Review raw notes again.',
        connection:
          'The shared notes could not be verified. Nothing was removed. Check your connection and try again.',
      }[reason],
    );
  }
}
export type OverflowSelection = {
  libraryId: string;
  epoch: string;
  rows: SharedItem[];
};
export type OverflowInspection = OverflowSelection & { overflow: boolean };
export type SyncPort = {
  prepareCopyRecovery?(browser: boolean): Promise<CopyReview | null>;
  exportCopyArchives?(browser: boolean): Promise<CopyExport | null>;
  subscribe(listener: (s: SyncState) => void): () => void;
  retry(): Promise<void>;
  restartSetup?(): Promise<void>;
  exportRecovery(): Promise<string | null>;
  exportOverflow(expectedEpoch?: string): Promise<void>;
  inspectOverflow?(expectedEpoch?: string): Promise<OverflowInspection>;
  purgeOverflow?(request: OverflowSelection): Promise<void>;
};
