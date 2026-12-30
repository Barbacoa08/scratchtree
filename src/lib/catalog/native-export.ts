import type { BackupExport } from '../platform/workspace';
import { createNativeBackupFiles } from '../platform/native-backup-files';

// File writes are sequenced by the existing native recovery exporter. It
// publishes a temporary file only after every chunk, including the trailer.
export async function* nativeText(stream: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const size = 256 * 1024;
  for await (const block of stream) {
    for (let pos = 0; pos < block.length; pos += size) {
      const text = decoder.decode(block.subarray(pos, pos + size), {
        stream: true,
      });
      if (text) yield text;
    }
  }
  const tail = decoder.decode();
  if (tail) yield tail;
}

export function saveNativeCatalog(
  content: AsyncIterable<Uint8Array>,
  kind: BackupExport | 'oldest',
) {
  return createNativeBackupFiles(undefined, kind).chooseRecoveryWrite!(
    nativeText(content),
  );
}
