import dexieCloud from 'dexie-cloud-addon';
import {
  ScratchtreeDatabase as Database,
  type DatabaseOptions,
} from './database-core';

export type {
  DatabaseOptions,
  DeviceRow,
  DraftRow,
  LibraryRow,
  UndoRow,
} from './database-core';

/** The cloud addon enters the runtime only through this module. */
export class ScratchtreeDatabase extends Database {
  constructor(options: DatabaseOptions) {
    super(options, dexieCloud);
  }
}
