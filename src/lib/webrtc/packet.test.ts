import assert from "node:assert/strict";
import test from "node:test";
import {
  compressIndicesToRanges,
  countChunksInRanges,
  decodePacket,
  encodePacket,
  getMissingChunkIndices,
  getTransferTagString,
  HIGH_THROUGHPUT_CHUNK_SIZE,
  isChunkInRanges,
  mergeChunkIntoRanges,
  PACKET_FLAG_ENCRYPTED,
  PACKET_FLAG_SKIP_CRC,
  PACKET_HEADER_SIZE,
  PacketType,
} from "./packet.ts";

test("encodePacket and decodePacket round-trip with valid CRC32", () => {
  const transferId = "transfer-abc-123";
  const payload = new TextEncoder().encode("Hello LAN packet payload!");
  const encoded = encodePacket({
    type: PacketType.CHUNK,
    transferId,
    chunkIndex: 42,
    payload,
  });

  assert.equal(encoded.byteLength, PACKET_HEADER_SIZE + payload.byteLength);

  const decoded = decodePacket(encoded);
  assert.ok(decoded);
  assert.equal(decoded.type, PacketType.CHUNK);
  assert.equal(decoded.chunkIndex, 42);
  assert.equal(decoded.transferTag, getTransferTagString(transferId));
  assert.equal(decoded.crcValid, true);
  assert.deepEqual(Array.from(decoded.payload), Array.from(payload));
});

test("decodePacket detects corrupted payload via CRC32", () => {
  const payload = new Uint8Array([10, 20, 30, 40, 50]);
  const encoded = encodePacket({
    type: PacketType.CHUNK,
    transferId: "t-corrupt",
    chunkIndex: 7,
    payload,
  });

  // Flip one bit in the payload
  const bytes = new Uint8Array(encoded);
  bytes[PACKET_HEADER_SIZE + 2] ^= 0xff;

  const decoded = decodePacket(encoded);
  assert.ok(decoded);
  assert.equal(decoded.crcValid, false);
});

test("range compression, merging, lookup, and missing chunk calculation", () => {
  let ranges = compressIndicesToRanges([0, 1, 2, 5, 6, 9]);
  assert.deepEqual(ranges, [
    [0, 2],
    [5, 6],
    [9, 9],
  ]);
  assert.equal(countChunksInRanges(ranges), 6);
  assert.equal(isChunkInRanges(5, ranges), true);
  assert.equal(isChunkInRanges(4, ranges), false);

  // Merge 3 and 4 to bridge [0,2] and [5,6]
  ranges = mergeChunkIntoRanges(ranges, 3);
  ranges = mergeChunkIntoRanges(ranges, 4);
  assert.deepEqual(ranges, [
    [0, 6],
    [9, 9],
  ]);

  const missing = getMissingChunkIndices(12, ranges);
  assert.deepEqual(missing, [7, 8, 10, 11]);
});

test("240 KB packet with PACKET_FLAG_SKIP_CRC encodes and decodes without CRC overhead", () => {
  const payload = new Uint8Array(HIGH_THROUGHPUT_CHUNK_SIZE);
  payload[0] = 0xab;
  payload[payload.length - 1] = 0xcd;

  const encoded = encodePacket({
    type: PacketType.CHUNK,
    transferId: "fast-transfer-1",
    chunkIndex: 1024,
    payload,
    flags: PACKET_FLAG_ENCRYPTED | PACKET_FLAG_SKIP_CRC,
  });

  const decoded = decodePacket(encoded);
  assert.ok(decoded);
  assert.equal(decoded.crc32, 0);
  assert.equal(decoded.crcValid, true);
  assert.equal(decoded.payload.byteLength, HIGH_THROUGHPUT_CHUNK_SIZE);
  assert.equal(decoded.payload[0], 0xab);
  assert.equal(decoded.payload[decoded.payload.length - 1], 0xcd);
});
