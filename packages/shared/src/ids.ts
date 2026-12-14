/**
 * RFC 9562 UUIDv7 generator and CoLaTeX prefixed ID helpers.
 * Uses Web Crypto (`globalThis.crypto.getRandomValues`) so it works identically
 * in Node 22 and modern browsers with zero dependencies.
 */

export const ID_PREFIXES = [
  'usr', // Human user principal
  'agt', // Agent principal
  'prj', // Project
  'fil', // Document file
  'rev', // Git/CRDT revision snapshot
  'prp', // Proposal
  'hnk', // Proposal / conflict hunk
  'cmt', // Anchored comment
  'thr', // Inline comment thread
  'dsc', // Discussion board thread
  'msg', // Discussion message
  'cmp', // Compile report
  'dig', // Compile diagnostic
  'lse', // Advisory soft-lease
  'aud', // Audit event
  'tok', // Scoped token record
  'bld', // Local build ID
  'inv', // LAN invite token
  'evt', // Project event
] as const;

export type IdPrefix = (typeof ID_PREFIXES)[number];

let lastTimestampMs = 0;
let lastSeq = 0;

/**
 * Generate a monotonic RFC 9562 UUIDv7 string (lowercase hyphenated).
 */
export function uuidv7(nowMs: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);

  let ts = Math.max(0, Math.floor(nowMs));
  if (ts > lastTimestampMs) {
    lastTimestampMs = ts;
    // Seed 12-bit sub-millisecond counter with random value (top bit cleared to avoid rapid overflow)
    lastSeq = ((bytes[6] & 0x07) << 8) | bytes[7];
  } else {
    // Monotonic increment within the same millisecond (or clock regression)
    lastSeq = (lastSeq + 1) & 0x0fff;
    if (lastSeq === 0) {
      lastTimestampMs += 1;
    }
    ts = lastTimestampMs;
  }

  // 48-bit big-endian Unix epoch milliseconds
  bytes[0] = Math.floor(ts / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(ts / 2 ** 32) & 0xff;
  bytes[2] = (ts >>> 24) & 0xff;
  bytes[3] = (ts >>> 16) & 0xff;
  bytes[4] = (ts >>> 8) & 0xff;
  bytes[5] = ts & 0xff;

  // Version 7 (0111) + 12-bit monotonic sequence
  bytes[6] = 0x70 | ((lastSeq >>> 8) & 0x0f);
  bytes[7] = lastSeq & 0xff;

  // Variant 10xx
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Create a canonical prefixed CoLaTeX ID, e.g. `prp_019...`, `usr_019...`.
 */
export function createPrefixedId<P extends IdPrefix>(prefix: P, nowMs?: number): `${P}_${string}` {
  return `${prefix}_${uuidv7(nowMs)}`;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Check whether a string is a valid CoLaTeX prefixed UUIDv7 ID.
 */
export function isValidPrefixedId(value: string, expectedPrefix?: IdPrefix): boolean {
  const sepIdx = value.indexOf('_');
  if (sepIdx <= 0) return false;
  const prefix = value.slice(0, sepIdx);
  const rest = value.slice(sepIdx + 1);
  if (expectedPrefix) {
    if (prefix !== expectedPrefix) return false;
  } else if (!(ID_PREFIXES as readonly string[]).includes(prefix)) {
    return false;
  }
  return UUID_REGEX.test(rest);
}
