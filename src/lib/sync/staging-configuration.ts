interface StagingConfiguration {
  databaseUrl: string;
  accountUrl: string;
  register: boolean;
  policy: { id: string };
}

declare const SCRATCHTREE_STAGING_SYNC: StagingConfiguration | null;
export const stagingSyncConfiguration =
  typeof SCRATCHTREE_STAGING_SYNC === 'undefined'
    ? null
    : SCRATCHTREE_STAGING_SYNC;
