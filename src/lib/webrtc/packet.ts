export const PACKET_MAGIC = 0x4c414e50; // "LANP"
export const PACKET_VERSION = 1;
export const PACKET_HEADER_SIZE = 24;
export const DEFAULT_CHUNK_SIZE = 64 * 1024; // 64 KB conservative fallback
export const HIGH_THROUGHPUT_CHUNK_SIZE = 240 * 1024; // 240 KB fits 256 KB SCTP limit w/ header + GCM overhead
export const PACKET_FLAG_ENCRYPTED = 0x0001;
export const PACKET_FLAG_SKIP_CRC = 0x0002;

export function buildPacketAad(
  transferId: string,
  chunkIndex: number,
  type: PacketType
): Uint8Array {
  return new TextEncoder().encode(`${transferId}:${chunkIndex}:${type}`);
}

export const PacketType = {
  CHUNK: 0x01,
  EOF: 0x02,
} as const;
export type PacketType = (typeof PacketType)[keyof typeof PacketType];

export type ChunkRange = [start: number, end: number];

// Precompute standard IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Computes two deterministic 32-bit FNV-1a hashes for a transferId string
 * so each binary packet identifies its transfer in 8 header bytes.
 */
export function hashTransferTag(transferId: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < transferId.length; i++) {
    const ch = transferId.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return [h1 >>> 0, h2 >>> 0];
}

export function formatTransferTag(h1: number, h2: number): string {
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0)
    .toString(16)
    .padStart(8, "0")}`;
}

export function getTransferTagString(transferId: string): string {
  const [h1, h2] = hashTransferTag(transferId);
  return formatTransferTag(h1, h2);
}

export interface EncodePacketInput {
  type: PacketType;
  transferId: string;
  chunkIndex: number;
  payload: Uint8Array;
  flags?: number;
}

export function encodePacket({
  type,
  transferId,
  chunkIndex,
  payload,
  flags = 0,
}: EncodePacketInput): ArrayBuffer {
  const buffer = new ArrayBuffer(PACKET_HEADER_SIZE + payload.byteLength);
  const view = new DataView(buffer);
  const [h1, h2] = hashTransferTag(transferId);
  const skipCrc = (flags & PACKET_FLAG_SKIP_CRC) !== 0;
  const crc = skipCrc ? 0 : computeCrc32(payload);

  view.setUint32(0, PACKET_MAGIC, false);
  view.setUint8(4, PACKET_VERSION);
  view.setUint8(5, type);
  view.setUint16(6, flags & 0xffff, false);
  view.setUint32(8, h1, false);
  view.setUint32(12, h2, false);
  view.setUint32(16, chunkIndex >>> 0, false);
  view.setUint32(20, crc >>> 0, false);

  new Uint8Array(buffer, PACKET_HEADER_SIZE).set(payload);
  return buffer;
}

export interface DecodedPacket {
  version: number;
  type: PacketType;
  flags: number;
  transferTag: string;
  chunkIndex: number;
  crc32: number;
  payload: Uint8Array;
  crcValid: boolean;
}

export function decodePacket(buffer: ArrayBuffer): DecodedPacket | null {
  if (buffer.byteLength < PACKET_HEADER_SIZE) {
    return null;
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, false);
  if (magic !== PACKET_MAGIC) {
    return null;
  }
  const version = view.getUint8(4);
  if (version !== PACKET_VERSION) {
    return null;
  }

  const type = view.getUint8(5) as PacketType;
  const flags = view.getUint16(6, false);
  const h1 = view.getUint32(8, false);
  const h2 = view.getUint32(12, false);
  const chunkIndex = view.getUint32(16, false);
  const expectedCrc = view.getUint32(20, false);

  const payload = new Uint8Array(buffer, PACKET_HEADER_SIZE);
  const skipCrc = (flags & PACKET_FLAG_SKIP_CRC) !== 0;
  const crcValid = skipCrc ? true : computeCrc32(payload) === expectedCrc;

  return {
    version,
    type,
    flags,
    transferTag: formatTransferTag(h1, h2),
    chunkIndex,
    crc32: expectedCrc,
    payload,
    crcValid,
  };
}

/**
 * Compresses an arbitrary set of received chunk indices into sorted inclusive ranges.
 * E.g. [0, 1, 2, 5, 6] -> [[0, 2], [5, 6]]
 */
export function compressIndicesToRanges(indices: Iterable<number>): ChunkRange[] {
  const sorted = Array.from(indices).sort((a, b) => a - b);
  if (sorted.length === 0) return [];

  const ranges: ChunkRange[] = [];
  let start = sorted[0];
  let end = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    const val = sorted[i];
    if (val === end) continue;
    if (val === end + 1) {
      end = val;
    } else {
      ranges.push([start, end]);
      start = val;
      end = val;
    }
  }
  ranges.push([start, end]);
  return ranges;
}

export function countChunksInRanges(ranges: ChunkRange[]): number {
  let count = 0;
  for (const [start, end] of ranges) {
    if (end >= start) {
      count += end - start + 1;
    }
  }
  return count;
}

export function isChunkInRanges(chunkIndex: number, ranges: ChunkRange[]): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [start, end] = ranges[mid];
    if (chunkIndex < start) {
      hi = mid - 1;
    } else if (chunkIndex > end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

export function getMissingChunkIndices(
  totalChunks: number,
  receivedRanges: ChunkRange[]
): number[] {
  const missing: number[] = [];
  const sorted = [...receivedRanges].sort((a, b) => a[0] - b[0]);
  let cursor = 0;

  for (const [start, end] of sorted) {
    if (start > cursor) {
      const limit = Math.min(start, totalChunks);
      for (let i = cursor; i < limit; i++) {
        missing.push(i);
      }
    }
    cursor = Math.max(cursor, end + 1);
    if (cursor >= totalChunks) break;
  }

  for (let i = cursor; i < totalChunks; i++) {
    missing.push(i);
  }
  return missing;
}

export function mergeChunkIntoRanges(
  ranges: ChunkRange[],
  chunkIndex: number
): ChunkRange[] {
  if (ranges.length === 0) return [[chunkIndex, chunkIndex]];

  const next: ChunkRange[] = [];
  let inserted = false;

  for (let i = 0; i < ranges.length; i++) {
    const [s, e] = ranges[i];
    if (chunkIndex >= s && chunkIndex <= e) {
      return ranges;
    }
    if (!inserted && chunkIndex < s) {
      if (chunkIndex + 1 === s) {
        next.push([chunkIndex, e]);
      } else {
        next.push([chunkIndex, chunkIndex]);
        next.push([s, e]);
      }
      inserted = true;
    } else if (!inserted && chunkIndex === e + 1) {
      // Merge with current and possibly next range
      let mergedEnd = chunkIndex;
      if (i + 1 < ranges.length && ranges[i + 1][0] === mergedEnd + 1) {
        mergedEnd = ranges[i + 1][1];
        i++;
      }
      next.push([s, mergedEnd]);
      inserted = true;
    } else {
      next.push([s, e]);
    }
  }

  if (!inserted) {
    next.push([chunkIndex, chunkIndex]);
  }
  return next;
}
