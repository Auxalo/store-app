import { v7 as uuidv7 } from "uuid";

/** Time-sortable UUID (RFC 9562 v7). Safe to generate offline; used as the Mongo _id too. */
export function newId(): string {
  return uuidv7();
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * Bytes as RFC 4648 base32 text, lower-case and without padding: safe in ids, URLs and IndexedDB
 * keys, and the same on every device and on the server (used for batch ids, see src/lib/batches.ts).
 */
export function base32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}
