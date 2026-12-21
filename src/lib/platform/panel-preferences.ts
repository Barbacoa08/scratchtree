const storageKey = 'scratchtree.panels';
interface PanelPreferences {
  groupsOpen?: boolean;
  helpOpen?: boolean;
  detailsOpen?: boolean;
  collapsed?: string[];
}
export function readPanelPreferences(): PanelPreferences {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    return {
      helpOpen:
        typeof stored?.helpOpen === 'boolean' ? stored.helpOpen : undefined,
      groupsOpen:
        typeof stored?.groupsOpen === 'boolean' ? stored.groupsOpen : undefined,
      detailsOpen:
        typeof stored?.detailsOpen === 'boolean'
          ? stored.detailsOpen
          : undefined,
      collapsed: Array.isArray(stored?.collapsed)
        ? stored.collapsed.filter((id: unknown) => typeof id === 'string')
        : [],
    };
  } catch {
    return {};
  }
}
export function writePanelPreferences(update: PanelPreferences) {
  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify({ ...readPanelPreferences(), ...update }),
    );
  } catch {
    /* Keep the session choice when device storage is unavailable. */
  }
}
