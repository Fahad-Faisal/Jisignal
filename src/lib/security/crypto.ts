/**
 * End-to-End Application-Layer Encryption (ECDH P-256 + HKDF-SHA256 + AES-256-GCM)
 * Layered on top of WebRTC DTLS so signaling servers, STUN servers, or rogue
 * network intermediaries can never inspect or tamper with file packets.
 */

const AES_IV_BYTES = 12;

export function isWebCryptoAvailable(): boolean {
  return (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.subtle !== "undefined"
  );
}

export interface EphemeralIdentityKeys {
  keyPair: CryptoKeyPair;
  publicJwk: JsonWebKey;
}

export async function generateEphemeralEcdhKeys(): Promise<EphemeralIdentityKeys | null> {
  if (!isWebCryptoAvailable()) return null;

  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  return { keyPair, publicJwk };
}

function canonicalPublicKeyString(jwk: JsonWebKey): string {
  return `${jwk.kty ?? ""}:${jwk.crv ?? ""}:${jwk.x ?? ""}:${jwk.y ?? ""}`;
}

export interface DerivedPeerSessionCrypto {
  aesKey: CryptoKey;
  /** 6-character human-verifiable Short Authentication String (SAS) fingerprint */
  fingerprint: string;
}

/**
 * Derives a 256-bit AES-GCM session key and a Short Authentication String (SAS)
 * from local ECDH private key + remote ECDH public JWK.
 */
export async function derivePeerSessionCrypto(
  localPrivateKey: CryptoKey,
  localPublicJwk: JsonWebKey,
  remotePublicJwk: JsonWebKey,
  contextId: string
): Promise<DerivedPeerSessionCrypto | null> {
  if (!isWebCryptoAvailable()) return null;
  if (remotePublicJwk.kty !== "EC" || remotePublicJwk.crv !== "P-256") {
    throw new Error("Invalid remote ECDH public key");
  }

  const remoteKey = await crypto.subtle.importKey(
    "jwk",
    remotePublicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: remoteKey },
    localPrivateKey,
    256
  );

  // Canonical transcript for SAS & HKDF salt so both peers derive identical values
  const sortedKeys = [
    canonicalPublicKeyString(localPublicJwk),
    canonicalPublicKeyString(remotePublicJwk),
  ].sort();

  const encoder = new TextEncoder();
  const transcriptBytes = encoder.encode(
    `lanpulse-e2ee-v1|${contextId}|${sortedKeys[0]}|${sortedKeys[1]}`
  );
  const saltDigest = await crypto.subtle.digest("SHA-256", transcriptBytes);

  const hkdfKey = await crypto.subtle.importKey(
    "raw",
    sharedBits,
    "HKDF",
    false,
    ["deriveKey", "deriveBits"]
  );

  const aesKey = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(saltDigest),
      info: encoder.encode("aes-256-gcm-packet-key"),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );

  // Derive 32 bits for a 6-digit SAS verification code (both sides see the exact same code)
  const sasBits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(saltDigest),
      info: encoder.encode("sas-verification-code"),
    },
    hkdfKey,
    32
  );
  const sasView = new DataView(sasBits);
  const numericSas = (sasView.getUint32(0, false) % 1_000_000)
    .toString()
    .padStart(6, "0");

  return {
    aesKey,
    fingerprint: `${numericSas.slice(0, 3)}-${numericSas.slice(3)}`,
  };
}

/**
 * Encrypts a packet payload with a fresh CSPRNG 96-bit IV and binds packet metadata as AAD.
 * Output layout: [12-byte IV][AES-256-GCM ciphertext + 16-byte GMAC auth tag]
 */
export async function encryptPacketPayload(
  aesKey: CryptoKey,
  plaintext: Uint8Array,
  aad: Uint8Array
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = crypto.getRandomValues(new Uint8Array(AES_IV_BYTES));
  const ptBuf = new Uint8Array(plaintext).buffer;
  const aadBuf = new Uint8Array(aad).buffer;
  const cipherBuf = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aadBuf,
      tagLength: 128,
    },
    aesKey,
    ptBuf
  );

  const out = new Uint8Array(AES_IV_BYTES + cipherBuf.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(cipherBuf), AES_IV_BYTES);
  return out;
}

export async function decryptPacketPayload(
  aesKey: CryptoKey,
  encrypted: Uint8Array,
  aad: Uint8Array
): Promise<Uint8Array<ArrayBuffer>> {
  if (encrypted.byteLength < AES_IV_BYTES + 16) {
    throw new Error("Encrypted packet payload too short");
  }
  const iv = encrypted.slice(0, AES_IV_BYTES);
  const ciphertext = encrypted.slice(AES_IV_BYTES);
  const aadBuf = new Uint8Array(aad).buffer;

  const plainBuf = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aadBuf,
      tagLength: 128,
    },
    aesKey,
    ciphertext
  );

  return new Uint8Array(plainBuf);
}
