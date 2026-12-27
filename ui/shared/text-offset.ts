const SURROGATE_RE = /[\uD800-\uDFFF]/;

export function charToU16(text: string, charIndex: number): number {
  if (!SURROGATE_RE.test(text)) return Math.max(0, Math.min(charIndex, text.length));
  let offset = 0;
  let index = 0;
  for (const char of text) {
    if (index === charIndex) return offset;
    offset += char.length;
    index++;
  }
  return text.length;
}

export function charLen(text: string): number {
  if (!SURROGATE_RE.test(text)) return text.length;
  let count = 0;
  for (const _ of text) count++;
  return count;
}

export function u16ToChar(text: string, offset: number): number {
  if (!SURROGATE_RE.test(text)) return Math.max(0, Math.min(offset, text.length));
  let utf16 = 0;
  let chars = 0;
  for (const char of text) {
    if (utf16 >= offset) break;
    utf16 += char.length;
    chars++;
  }
  return chars;
}
