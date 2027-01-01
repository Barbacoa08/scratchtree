import { syncProfile } from '../../sync/sync-profile';
import { recordProtocol } from '../../sync/production';

// Selected at build time. An account reply cannot opt an older editor in.
export const recordSync = syncProfile?.policy.protocol === recordProtocol;
