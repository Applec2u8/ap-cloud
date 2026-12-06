/**
 * Client-side MEGA file encryption using hardware-accelerated WebCrypto (AES-128-CTR + AES-128-CBC-MAC).
 * Matches MEGA's official chunked MAC & Meta-MAC format so files are 100% readable by megajs and MEGA web/apps.
 */

const MEGA_CHUNK_SIZES = [131072, 262144, 393216, 524288, 655360, 786432, 917504]; // 128KB..896KB, then 1MB
const MEGA_MAX_CHUNK_SIZE = 1048576; // 1 MB

export function getMegaChunkRanges(totalSize: number): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let offset = 0;
  let idx = 0;
  while (offset < totalSize) {
    const chunkSize = idx < MEGA_CHUNK_SIZES.length ? MEGA_CHUNK_SIZES[idx] : MEGA_MAX_CHUNK_SIZE;
    const end = Math.min(totalSize, offset + chunkSize);
    ranges.push({ start: offset, end });
    offset = end;
    idx++;
  }
  return ranges;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function computeAesCbcLastBlock(
  cryptoKey: CryptoKey,
  iv: Uint8Array,
  data: Uint8Array,
): Promise<Uint8Array> {
  // Pad to 16-byte boundary with zeros
  const rem = data.byteLength % 16;
  let padded = data;
  if (rem !== 0) {
    padded = new Uint8Array(data.byteLength + (16 - rem));
    padded.set(data);
  } else if (data.byteLength === 0) {
    padded = new Uint8Array(16);
  }

  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: iv as BufferSource },
      cryptoKey,
      padded as BufferSource,
    ),
  );
  // WebCrypto AES-CBC appends a 16-byte PKCS7 padding block at the end;
  // the last ciphertext block of our zero-padded data is right before it.
  return encrypted.slice(encrypted.byteLength - 32, encrypted.byteLength - 16);
}

function makeCtrCounterBlock(nonce: Uint8Array, byteOffset: number): Uint8Array {
  const counter = new Uint8Array(16);
  counter.set(nonce.subarray(0, 8), 0);
  // Big-endian 64-bit block index (byteOffset / 16)
  const blockIndex = Math.floor(byteOffset / 16);
  const hi = Math.floor(blockIndex / 0x100000000);
  const lo = blockIndex >>> 0;
  const view = new DataView(counter.buffer);
  view.setUint32(8, hi, false);
  view.setUint32(12, lo, false);
  return counter;
}

export interface MegaEncryptedUploadPrep {
  aesKeyB64: string;
  obfuscatedKeyB64: string;
  /** Encrypts a single MEGA chunk [start, end) and records its CBC-MAC */
  encryptChunk: (chunkIndex: number, start: number, plainBytes: Uint8Array) => Promise<Uint8Array>;
  /** Finalizes Meta-MAC and returns obfuscatedKeyB64 after all chunks are encrypted */
  finalizeKeys: () => Promise<{ aesKeyB64: string; obfuscatedKeyB64: string }>;
}

export async function createMegaEncryptor(chunkCount: number): Promise<MegaEncryptedUploadPrep> {
  const random = new Uint8Array(24);
  crypto.getRandomValues(random);
  const aesKey = random.subarray(0, 16);
  const nonce = random.subarray(16, 24);

  const ctrKey = await crypto.subtle.importKey(
    'raw',
    aesKey as BufferSource,
    { name: 'AES-CTR' },
    false,
    ['encrypt'],
  );
  const cbcKey = await crypto.subtle.importKey(
    'raw',
    aesKey as BufferSource,
    { name: 'AES-CBC' },
    false,
    ['encrypt'],
  );

  const macIv = new Uint8Array(16);
  macIv.set(nonce, 0);
  macIv.set(nonce, 8);

  const chunkMacs = new Uint8Array(chunkCount * 16);

  return {
    aesKeyB64: bytesToBase64(aesKey),
    obfuscatedKeyB64: '',
    async encryptChunk(chunkIndex: number, start: number, plainBytes: Uint8Array): Promise<Uint8Array> {
      const counter = makeCtrCounterBlock(nonce, start);
      const [encBuf, chunkMac] = await Promise.all([
        crypto.subtle.encrypt(
          { name: 'AES-CTR', counter: counter as BufferSource, length: 64 },
          ctrKey,
          plainBytes as BufferSource,
        ),
        computeAesCbcLastBlock(cbcKey, macIv, plainBytes),
      ]);
      chunkMacs.set(chunkMac, chunkIndex * 16);
      return new Uint8Array(encBuf);
    },
    async finalizeKeys() {
      const zeroIv = new Uint8Array(16);
      const finalMac =
        chunkCount > 0
          ? await computeAesCbcLastBlock(cbcKey, zeroIv, chunkMacs)
          : new Uint8Array(16);

      // Meta-MAC: [m0 ^ m1, m2 ^ m3] (8 bytes)
      const metaMac = new Uint8Array(8);
      for (let i = 0; i < 4; i++) {
        metaMac[i] = finalMac[i] ^ finalMac[i + 4];
        metaMac[i + 4] = finalMac[i + 8] ^ finalMac[i + 12];
      }

      // Obfuscated 32-byte key: [aesKey[0..8]^nonce, aesKey[8..16]^metaMac, nonce, metaMac]
      const obfKey = new Uint8Array(32);
      for (let i = 0; i < 8; i++) {
        obfKey[i] = aesKey[i] ^ nonce[i];
        obfKey[i + 8] = aesKey[i + 8] ^ metaMac[i];
      }
      obfKey.set(nonce, 16);
      obfKey.set(metaMac, 24);

      return {
        aesKeyB64: bytesToBase64(aesKey),
        obfuscatedKeyB64: bytesToBase64(obfKey),
      };
    },
  };
}
