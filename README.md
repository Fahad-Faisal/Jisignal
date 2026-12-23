# LanPulse — End-to-End Encrypted Wi-Fi / LAN P2P File Share

A responsive Next.js (App Router, TypeScript) web app designed for Vercel deployment that transfers files directly between devices on the same Wi-Fi or LAN (**PC ↔ Phone ↔ Tablet**) with **zero cloud storage, zero login, and end-to-end encryption**.

## Security Architecture

- **End-to-End Encryption (ECDH P-256 + HKDF-SHA256 + AES-256-GCM):** Every paired session derives an ephemeral 256-bit AES-GCM key on top of WebRTC DTLS. A matching 6-digit Short Authentication String (`XXX-XXX`) lets both users verify zero MITM. Every binary packet and control message is authenticated with AES-GCM + per-packet CSPRNG 96-bit IV + AAD binding (`transferId:chunkIndex:type`) and CRC-32.
- **Zero-Spoofing Signaling Auth:** Each tab holds a CSPRNG `peerSecret` bound via SHA-256 + constant-time comparison (`crypto.timingSafeEqual`) on `/api/signal`. Cross-origin requests (`Origin` / `Sec-Fetch-Site`), oversized payloads, and burst polling/signaling floods are blocked (`403` / `413` / `429`).
- **Connection Approval & Device Lock:** Explicit **Accept / Reject** prompts for both device pairing and incoming files, plus **Lock Device** to block all other devices on public/shared Wi-Fi.
- **Filename & MIME Neutralization:** Strips path traversal, null bytes, and Unicode Bidi RTLO spoofing characters, and forces `application/octet-stream` for active script/HTML/SVG MIME types.
- **Strict HTTP Security Headers:** HSTS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Permissions-Policy`, and Content Security Policy (`next.config.ts`).

## Key Features

- **No Login / No Install:** Open the Vercel URL in any desktop or mobile browser.
- **LAN Search + 4/5-Digit One-Time PIN + QR Code:** Search devices on the same Wi-Fi, or pair across subnets/VPNs with a CSPRNG 4/5-digit PIN or scannable QR code.
- **Packetized Resumable Transfers:** Lazy `File.slice` 64 KB packets with `bufferedAmount` backpressure and continuous **IndexedDB** chunk persistence—if Wi-Fi drops, progress is kept and automatically resumes via `RESUME_SYNC` upon reconnection.

## Local Development

```bash
npm install
npm run dev
```

## Deploying to Vercel

1. Import this repository into Vercel (`Framework Preset: Next.js`).
2. Add environment variables (see `.env.example`):
   - `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (connect a free **Upstash Redis** database from Vercel Marketplace so stateless serverless instances share LAN discovery and signaling).
   - `SIGNALING_HMAC_SECRET` (any random 32+ character string for keying LAN room hashes).
3. Deploy (`npm run build`). Zero file bytes ever pass through Vercel or Redis.

## Testing

```bash
node --test src/lib/webrtc/packet.test.ts src/lib/security/security.test.ts
npx tsc --noEmit
npm run lint
npm run build
```
