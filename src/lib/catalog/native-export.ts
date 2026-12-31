import type { BackupExport } from '../platform/workspace';
import {
  createNativeBackupFiles,
  nativeBackupFiles,
} from '../platform/native-backup-files';

const chunkSize = 256 * 1024;

// File writes are sequenced by the existing native recovery exporter. It
// publishes a temporary file only after every chunk, including the trailer.
export async function* nativeText(stream: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for await (const block of stream) {
    for (let pos = 0; pos < block.length; pos += chunkSize) {
      const text = decoder.decode(block.subarray(pos, pos + chunkSize), {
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
  kind: BackupExport | 'oldest' | 'recovery',
) {
  return createNativeBackupFiles(undefined, kind).chooseRecoveryWrite!(
    nativeText(content),
  );
}

export function saveNativeInterruptedRecovery(file: Blob) {
  async function* chunks() {
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      const slice = file.slice(offset, offset + chunkSize);
      yield new Uint8Array(await slice.arrayBuffer());
    }
  }

  return nativeBackupFiles.chooseRecoveryWrite!(nativeText(chunks()));
}
