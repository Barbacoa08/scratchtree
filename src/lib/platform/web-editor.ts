import { acquireEditor } from './editor-lock';
import { verifyWebPageRelease } from './browser-offline';
import type { WebWorkspace } from './web-workspace';

// Every web storage profile has the same exclusive ownership and release
// checks. Do not open a database before both barriers have succeeded.
export async function openWebEditor(
  signal: AbortSignal,
  openProfile: () => Promise<WebWorkspace>,
): Promise<WebWorkspace | null> {
  const release = await acquireEditor(signal);
  if (!release) return null;
  try {
    await verifyWebPageRelease();
    signal.throwIfAborted();
    const workspace = await openProfile();
    if (signal.aborted) {
      workspace.close();
      signal.throwIfAborted();
    }
    let closed = false;
    return {
      ...workspace,
      close() {
        if (closed) return;
        closed = true;
        try {
          workspace.close();
        } finally {
          void release();
        }
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
}
