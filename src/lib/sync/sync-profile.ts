interface SyncProfile {
  databaseUrl: string;
  accountUrl: string;
  register: boolean;
  storageId?: string;
  policy: { id: string; setup?: boolean };
}

declare const SCRATCHTREE_SYNC_PROFILE: SyncProfile | null;
export const syncProfile =
  typeof SCRATCHTREE_SYNC_PROFILE === 'undefined'
    ? null
    : SCRATCHTREE_SYNC_PROFILE;
