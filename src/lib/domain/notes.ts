export interface Draft {
  key: string;
  markdown: string;
  revision: number;
  updatedAt: number;
}
export interface AppError {
  code: string;
  message: string;
}
export const COLORS = [
  'red',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'pink',
  'gray',
] as const;
export type ColorToken = (typeof COLORS)[number];
export interface Item {
  id: string;
  parentId: string | null;
  kind: 'note' | 'tree';
  markdown: string;
  done: boolean;
  color: ColorToken | null;
  position: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  restoreParentId: string | null;
  restoreIndex: number | null;
}
export interface Location {
  scope: 'live' | 'trash';
  itemId: string | null;
}
export const FAVORITES_GROUP_ID = 'favorites';
export const FAVORITES_GROUP_NAME = 'Favorites';
export const MAX_GROUP_NAME_LENGTH = 120;
export const groupNameKey = (name: string) => name.trim().toLowerCase();
export interface NoteGroup {
  id: string;
  name: string;
  itemIds: string[];
}
// Sidebar entries carry a bounded first-line label. They cannot be used as
// saved source, edited, copied, or exported until a body has been read.
export type NavigationHeader = Omit<Item, 'markdown'> & { label: string };
export type NavigationEntry = Item | NavigationHeader;

/** The sibling order and Trash root order are complete. Only loaded cards
 * have source bodies. Never export or replay a window as a complete library. */
export interface WorkspaceWindow {
  navigation?: readonly NavigationHeader[];
  epoch: string;
  revision: number;
  generation: number;
  location: Location;
  order: string[];
  trash: string[];
}

/** Bytes of saved Markdown, including note tree source. Local includes Trash. */
export interface SavedUsage {
  localBytes: number;
  trashBytes: number;
}
export type SavedUsageReader = (
  includeTrash: boolean,
) => SavedUsage | undefined | Promise<SavedUsage | undefined>;
export const savedUsageReader = Symbol('savedUsageReader');

export interface WorkspaceSnapshot {
  [savedUsageReader]?: SavedUsageReader;
  window?: WorkspaceWindow;
  items: Item[];
  drafts: Draft[];
  undoDeleteIds: string[];
  groups?: NoteGroup[];
}
export const emptyWorkspace = (): WorkspaceSnapshot => ({
  items: [],
  drafts: [],
  undoDeleteIds: [],
});
export const MAX_V8_ITEMS = 20000,
  MAX_V8_DRAFTS = 40002,
  MAX_SOURCE = 1024 * 1024,
  MAX_ENVELOPE = 10 * 1024 * 1024;
