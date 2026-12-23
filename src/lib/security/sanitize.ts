export const MAX_TRANSFER_FILE_SIZE = 20 * 1024 * 1024 * 1024; // 20 GB safety cap
export const MIN_CHUNK_SIZE = 1024;
export const MAX_CHUNK_SIZE = 256 * 1024;

/**
 * Sanitizes untrusted remote filenames against path traversal, bidi overrides
 * (RTLO spoofing like "invoice\u202Egpj.exe"), control chars, and null bytes.
 */
export function sanitizeFileName(rawName: string): string {
  if (typeof rawName !== "string") return "received-file";

  // Strip path components, control characters, and Unicode Bidi override characters
  let clean = rawName
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/^.*[/\\]/, "")
    .replace(/\.\.+/g, ".")
    .trim();

  // Remove leading dots/spaces to avoid hidden system files
  clean = clean.replace(/^[.\s]+/, "").slice(0, 180).trim();

  if (!clean || clean === "." || clean === "..") {
    return "received-file";
  }
  return clean;
}

export function sanitizeDeviceName(rawName: unknown, fallback = "Unnamed Device"): string {
  if (typeof rawName !== "string") return fallback;
  const clean = rawName
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069<>]/g, "")
    .trim()
    .slice(0, 40);
  return clean || fallback;
}

export function validateOfferBounds(offer: {
  fileSize: number;
  chunkSize: number;
  totalChunks: number;
}): boolean {
  if (
    !Number.isFinite(offer.fileSize) ||
    offer.fileSize < 0 ||
    offer.fileSize > MAX_TRANSFER_FILE_SIZE
  ) {
    return false;
  }
  if (
    !Number.isFinite(offer.chunkSize) ||
    offer.chunkSize < MIN_CHUNK_SIZE ||
    offer.chunkSize > MAX_CHUNK_SIZE
  ) {
    return false;
  }
  const expectedTotal =
    offer.fileSize === 0 ? 0 : Math.ceil(offer.fileSize / offer.chunkSize);
  if (offer.totalChunks !== expectedTotal) {
    return false;
  }
  return true;
}
