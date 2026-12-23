/**
 * Universal text byte decoder for repository files (README, Markdown, source code).
 *
 * `new TextDecoder()` defaults to UTF-8 only, which turns UTF-16LE/BE files
 * (common on Windows) and legacy single/multi-byte encodings (like Windows-874 / TIS-620,
 * Shift_JIS, GB18030, etc.) into mojibake or replacement characters (`\uFFFD`).
 */

function decodeUtf32(bytes: Uint8Array, littleEndian: boolean): string {
  const start = 4; // skip 4-byte BOM
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: string[] = [];
  for (let i = start; i + 3 < bytes.length; i += 4) {
    const codePoint = view.getUint32(i, littleEndian);
    if (codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff)) {
      chunks.push(String.fromCodePoint(codePoint));
    } else {
      chunks.push('\uFFFD');
    }
  }
  return chunks.join('');
}

function detectBomlessUtf16(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  if (bytes.length < 4) return null;
  const sampleLen = Math.min(bytes.length - (bytes.length % 2), 4096);
  if (sampleLen < 4) return null;

  let evenNulls = 0;
  let oddNulls = 0;
  const pairs = sampleLen / 2;

  for (let i = 0; i < sampleLen; i += 2) {
    if (bytes[i] === 0) evenNulls++;
    if (bytes[i + 1] === 0) oddNulls++;
  }

  const evenRatio = evenNulls / pairs;
  const oddRatio = oddNulls / pairs;

  if (oddRatio > 0.15 && evenRatio < 0.05) return 'utf-16le';
  if (evenRatio > 0.15 && oddRatio < 0.05) return 'utf-16be';
  return null;
}

function looksLikeThaiWindows874(bytes: Uint8Array): boolean {
  let highBytes = 0;
  let thaiBytes = 0;
  let thaiConsonants = 0;
  let invalidWindows874 = 0;

  const limit = Math.min(bytes.length, 8192);
  for (let i = 0; i < limit; i++) {
    const b = bytes[i];
    if (b < 0x80) continue;
    highBytes++;

    // Unmapped byte ranges in Windows-874
    if (
      (b >= 0x81 && b <= 0x84) ||
      (b >= 0x86 && b <= 0x90) ||
      (b >= 0x98 && b <= 0x9f) ||
      (b >= 0xdb && b <= 0xde) ||
      b >= 0xfc
    ) {
      invalidWindows874++;
      continue;
    }

    if ((b >= 0xa1 && b <= 0xda) || (b >= 0xdf && b <= 0xfb)) {
      thaiBytes++;
      if (b >= 0xa1 && b <= 0xce) {
        thaiConsonants++;
      }
    }
  }

  if (highBytes === 0 || invalidWindows874 > 0) return false;
  return thaiBytes / highBytes >= 0.7 && thaiConsonants > 0;
}

function tryDecode(bytes: Uint8Array, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function decodeTextBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';

  // 1. Check BOMs (UTF-32 must be checked before UTF-16LE since both start with FF FE)
  if (bytes.length >= 4) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00) {
      return decodeUtf32(bytes, true);
    }
    if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff) {
      return decodeUtf32(bytes, false);
    }
  }

  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes);
  }

  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes);
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(bytes);
    }
  }

  // 2. Check BOM-less UTF-16 before strict UTF-8 (since ASCII + NUL is valid UTF-8)
  const bomlessUtf16 = detectBomlessUtf16(bytes);
  if (bomlessUtf16) {
    const decoded = tryDecode(bytes, bomlessUtf16);
    if (decoded !== null) return decoded;
  }

  // 3. Strict UTF-8 (covers modern files in Thai and all other languages)
  const utf8 = tryDecode(bytes, 'utf-8');
  if (utf8 !== null) return utf8;

  // 4. Legacy Thai (Windows-874 / TIS-620)
  if (looksLikeThaiWindows874(bytes)) {
    const thai = tryDecode(bytes, 'windows-874');
    if (thai !== null) return thai;
  }

  // 5. Legacy multi-byte CJK & Western single-byte fallbacks
  const fallbackEncodings = ['gb18030', 'shift_jis', 'euc-jp', 'euc-kr', 'big5', 'windows-1252'];
  for (const enc of fallbackEncodings) {
    const decoded = tryDecode(bytes, enc);
    if (decoded !== null) return decoded;
  }

  // 6. Final non-fatal fallback
  return new TextDecoder('utf-8').decode(bytes);
}
