import { invoke, isTauri } from '@tauri-apps/api/core';
import { externalUrl } from '../domain/markdown';
export async function copyMarkdown(source: string): Promise<void> {
  if (isTauri()) await invoke('clipboard_write_text', { text: source });
  else await navigator.clipboard.writeText(source);
}
export async function openExternal(source: string): Promise<void> {
  const url = externalUrl(source);
  if (!url)
    throw new Error(
      'This link cannot be opened. Only HTTP, HTTPS, and mailto links are supported.',
    );
  if (isTauri()) await invoke('external_open_url', { url });
  // noopener can return null on success, so do not infer success from the handle.
  else window.open(url, '_blank', 'noopener,noreferrer');
}

/** Export a single source independently of library backup limits. */
export async function saveMarkdown(
  text: string,
  purpose: 'paste' | 'recovery' = 'paste',
): Promise<boolean> {
  if (isTauri()) return invoke<boolean>('save_markdown', { text });
  const link = document.createElement('a');
  link.download = 'scratchtree-' + purpose + '.md';
  const url = URL.createObjectURL(
    new Blob([text], { type: 'text/markdown;charset=utf-8' }),
  );
  try {
    link.href = url;
    link.click();
    return true;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}
