import assert from "node:assert/strict";
import test from "node:test";
import {
  decryptPacketPayload,
  derivePeerSessionCrypto,
  encryptPacketPayload,
  generateEphemeralEcdhKeys,
} from "./crypto.ts";
import { sanitizeFileName, validateOfferBounds } from "./sanitize.ts";

test("ECDH P-256 key exchange derives matching SAS fingerprints and AES-256-GCM keys", async () => {
  const alice = await generateEphemeralEcdhKeys();
  const bob = await generateEphemeralEcdhKeys();
  assert.ok(alice && bob);

  const contextId = "room-48291:alice:bob";
  const aliceCrypto = await derivePeerSessionCrypto(
    alice.keyPair.privateKey,
    alice.publicJwk,
    bob.publicJwk,
    contextId
  );
  const bobCrypto = await derivePeerSessionCrypto(
    bob.keyPair.privateKey,
    bob.publicJwk,
    alice.publicJwk,
    contextId
  );

  assert.ok(aliceCrypto && bobCrypto);
  assert.equal(aliceCrypto.fingerprint, bobCrypto.fingerprint);
  assert.match(aliceCrypto.fingerprint, /^\d{3}-\d{3}$/);

  const plaintext = new TextEncoder().encode("Top secret LAN payload bytes");
  const aad = new TextEncoder().encode("transfer-1:0:1");
  const encrypted = await encryptPacketPayload(aliceCrypto.aesKey, plaintext, aad);
  const decrypted = await decryptPacketPayload(bobCrypto.aesKey, encrypted, aad);
  assert.deepEqual(Array.from(decrypted), Array.from(plaintext));

  // Tampered ciphertext must fail authentication
  const tampered = new Uint8Array(encrypted);
  tampered[tampered.length - 1] ^= 0x01;
  await assert.rejects(() =>
    decryptPacketPayload(bobCrypto.aesKey, tampered, aad)
  );

  // Swapped chunk index / AAD must fail authentication
  const wrongAad = new TextEncoder().encode("transfer-1:1:1");
  await assert.rejects(() =>
    decryptPacketPayload(bobCrypto.aesKey, encrypted, wrongAad)
  );
});

test("sanitizeFileName blocks traversal, bidi RTLO spoofing, and control characters", () => {
  assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFileName("C:\\Windows\\System32\\cmd.exe"), "cmd.exe");
  assert.equal(sanitizeFileName("invoice\u202Egpj.exe"), "invoicegpj.exe");
  assert.equal(sanitizeFileName("..."), "received-file");
  assert.equal(sanitizeFileName("photo_01.png\x00.exe"), "photo_01.png.exe");
});

test("validateOfferBounds rejects malformed chunk counts and oversize payloads", () => {
  assert.equal(
    validateOfferBounds({ fileSize: 1024 * 100, chunkSize: 65536, totalChunks: 2 }),
    true
  );
  assert.equal(
    validateOfferBounds({ fileSize: 0, chunkSize: 65536, totalChunks: 0 }),
    true
  );
  assert.equal(
    validateOfferBounds({ fileSize: -1, chunkSize: 65536, totalChunks: 0 }),
    false
  );
  assert.equal(
    validateOfferBounds({ fileSize: 1024, chunkSize: 65536, totalChunks: 9999 }),
    false
  );
  assert.equal(
    validateOfferBounds({ fileSize: 1024, chunkSize: 128, totalChunks: 8 }),
    false
  );
});
