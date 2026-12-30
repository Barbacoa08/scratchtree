const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  // The compact envelope often contains only ASCII. Avoid allocating another
  // envelope in that case. Let TextEncoder handle surrogate replacement.
  return typeof text === 'string' && !/[^\x00-\x7f]/.test(text)
    ? text.length
    : encoder.encode(text).length;
}

export function fitsUtf8(text: string, limit: number): boolean {
  // Each UTF-16 unit contributes at least one and at most three UTF-8 bytes,
  // including unpaired surrogates. Most sources need no encoding at all.
  if (typeof text !== 'string') return utf8Bytes(text) <= limit;
  return (
    text.length * 3 <= limit ||
    (text.length <= limit && utf8Bytes(text) <= limit)
  );
}
