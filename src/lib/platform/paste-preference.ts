import { createContext } from 'svelte';

export const [getPastePreference, providePastePreference] =
  createContext<() => boolean>();
export const [getPasteOverflow, providePasteOverflow] =
  createContext<(text: string, refocus: () => void) => void>();

const key = 'scratchtree.keepFormattingOnPaste';
export function readPastePreference() {
  try {
    return localStorage.getItem(key) !== 'false';
  } catch {
    return true;
  }
}
export function writePastePreference(enabled: boolean) {
  try {
    localStorage.setItem(key, String(enabled));
  } catch {
    // The workspace retains the choice for this session.
  }
}
