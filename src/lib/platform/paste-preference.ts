import { createContext } from 'svelte';

export const [getPastePreference, providePastePreference] =
  createContext<() => boolean>();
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
