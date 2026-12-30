import type { Location } from '../domain/notes';
import type { Receipt, SnapshotHeader } from './database';

export type SearchScope = Location['scope'];
export interface SearchResult {
  total: number;
  matches: Array<{ id: string; lineIndex: number }>;
}
export type SearchOperation =
  | { kind: 'build'; database: string; bound: SnapshotHeader }
  | { kind: 'update'; receipt: Receipt }
  | { kind: 'catch-up'; bound: SnapshotHeader }
  | { kind: 'query'; text: string; scope: SearchScope }
  | {
      kind: 'move-query';
      text: string;
      bound: SnapshotHeader;
      excluded: string[];
    };
export type SearchRequest =
  (SearchOperation & { id: number }) | { kind: 'cancel-move'; id: number };
export type SearchReply = SearchResult | string[] | SnapshotHeader;
export type SearchResponse =
  { id: number; result?: SearchReply } | { id: number; error: string };
