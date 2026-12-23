import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { sanitizeDeviceName } from "@/lib/security/sanitize";
import {
  checkRateLimit,
  getSignalingBackendName,
  leaveRoom,
  pollRoom,
  pushSignalMessage,
  verifyOrBindPeerAuth,
} from "@/lib/signaling/store";
import type {
  DeviceType,
  PeerInfo,
  SignalMessage,
  SignalMessageType,
} from "@/lib/signaling/types";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
  "X-Content-Type-Options": "nosniff",
};

const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_SIGNAL_PAYLOAD_CHARS = 16 * 1024;

function normalizeClientIp(req: NextRequest): string {
  const forwarded = req.headers.get("x-forwarded-for");
  const rawIp =
    (forwarded ? forwarded.split(",")[0]?.trim() : "") ||
    req.headers.get("x-real-ip")?.trim() ||
    "127.0.0.1";

  let ip = rawIp;
  if (ip.startsWith("::ffff:")) {
    ip = ip.slice(7);
  }
  if (ip === "::1" || ip === "0:0:0:0:0:0:0:1") {
    ip = "127.0.0.1";
  }
  return ip;
}

function isSameOriginRequest(req: NextRequest): boolean {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }

  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host");
  if (origin && host) {
    try {
      const parsedOrigin = new URL(origin);
      if (parsedOrigin.host !== host) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function resolveRoom(
  req: NextRequest,
  customRoom?: string
): {
  roomId: string;
  roomLabel: string;
} {
  const cleaned = (customRoom ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "")
    .slice(0, 16);

  if (cleaned.length >= 4) {
    const isPin = /^\d{4,6}$/.test(cleaned);
    return {
      roomId: `room-${cleaned}`,
      roomLabel: isPin ? `PIN ${cleaned}` : `Room ${cleaned}`,
    };
  }

  const ip = normalizeClientIp(req);
  const hmacSecret =
    process.env.SIGNALING_HMAC_SECRET || "lanpulse-default-lan-salt";
  const hash = crypto
    .createHmac("sha256", hmacSecret)
    .update(`lan-share:${ip}`)
    .digest("hex")
    .slice(0, 12);

  return {
    roomId: `lan-${hash}`,
    roomLabel: `Local Wi-Fi (${hash.slice(0, 6).toUpperCase()})`,
  };
}

function sanitizePeer(raw: Partial<PeerInfo> | undefined): PeerInfo | null {
  const peerId =
    typeof raw?.peerId === "string" ? raw.peerId.trim().slice(0, 64) : "";
  if (!peerId || !/^[a-zA-Z0-9_-]{6,64}$/.test(peerId)) {
    return null;
  }

  const deviceName = sanitizeDeviceName(raw?.deviceName);

  const allowedTypes: DeviceType[] = ["desktop", "mobile", "tablet"];
  const deviceType: DeviceType = allowedTypes.includes(
    raw?.deviceType as DeviceType
  )
    ? (raw?.deviceType as DeviceType)
    : "desktop";

  const platformLabel = sanitizeDeviceName(raw?.platformLabel, "Browser");

  return {
    peerId,
    deviceName,
    deviceType,
    platformLabel,
    lastSeen: Date.now(),
  };
}

export async function POST(req: NextRequest) {
  try {
    if (!isSameOriginRequest(req)) {
      return NextResponse.json(
        { ok: false, error: "Cross-origin requests are not allowed" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const contentLength = Number(req.headers.get("content-length") ?? "0");
    if (contentLength > MAX_REQUEST_BYTES) {
      return NextResponse.json(
        { ok: false, error: "Request payload too large" },
        { status: 413, headers: NO_STORE_HEADERS }
      );
    }

    const rawBody = await req.text();
    if (rawBody.length > MAX_REQUEST_BYTES) {
      return NextResponse.json(
        { ok: false, error: "Request payload too large" },
        { status: 413, headers: NO_STORE_HEADERS }
      );
    }

    const body = JSON.parse(rawBody) as {
      action?: "poll" | "send" | "leave";
      customRoom?: string;
      peer?: Partial<PeerInfo>;
      peerId?: string;
      peerSecret?: string;
      to?: string;
      type?: SignalMessageType;
      payload?: unknown;
    };

    const clientIp = normalizeClientIp(req);
    const { roomId, roomLabel } = resolveRoom(req, body.customRoom);
    const action = body.action ?? "poll";
    const peerSecret =
      typeof body.peerSecret === "string" ? body.peerSecret.trim() : "";

    if (action === "leave") {
      const peerId =
        typeof body.peerId === "string"
          ? body.peerId.trim().slice(0, 64)
          : body.peer?.peerId?.trim().slice(0, 64);

      if (peerId && /^[a-zA-Z0-9_-]{6,64}$/.test(peerId)) {
        const authed = await verifyOrBindPeerAuth(
          roomId,
          peerId,
          peerSecret,
          false
        );
        if (!authed) {
          return NextResponse.json(
            { ok: false, error: "Unauthorized peer session" },
            { status: 403, headers: NO_STORE_HEADERS }
          );
        }
        await leaveRoom(roomId, peerId);
      }
      return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
    }

    if (action === "send") {
      const from =
        typeof body.peerId === "string" ? body.peerId.trim().slice(0, 64) : "";
      const to = typeof body.to === "string" ? body.to.trim().slice(0, 64) : "";
      const allowedSignalTypes: SignalMessageType[] = [
        "pair_request",
        "pair_accept",
        "pair_reject",
        "pair_unpair",
        "offer",
        "answer",
        "ice",
        "ping",
        "bye",
      ];

      if (
        !from ||
        !to ||
        from === to ||
        !/^[a-zA-Z0-9_-]{6,64}$/.test(from) ||
        !/^[a-zA-Z0-9_-]{6,64}$/.test(to) ||
        !body.type ||
        !allowedSignalTypes.includes(body.type)
      ) {
        return NextResponse.json(
          { ok: false, error: "Invalid signal parameters" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const authed = await verifyOrBindPeerAuth(
        roomId,
        from,
        peerSecret,
        false
      );
      if (!authed) {
        return NextResponse.json(
          { ok: false, error: "Unauthorized peer session" },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }

      const sendAllowed = await checkRateLimit(`send:${clientIp}:${from}`, 140, 30);
      if (!sendAllowed) {
        return NextResponse.json(
          { ok: false, error: "Rate limit exceeded" },
          { status: 429, headers: NO_STORE_HEADERS }
        );
      }

      const serializedPayload = JSON.stringify(body.payload ?? null);
      if (serializedPayload.length > MAX_SIGNAL_PAYLOAD_CHARS) {
        return NextResponse.json(
          { ok: false, error: "Signal payload exceeds maximum size" },
          { status: 413, headers: NO_STORE_HEADERS }
        );
      }

      const msg: SignalMessage = {
        id: crypto.randomUUID(),
        from,
        to,
        type: body.type,
        payload: body.payload ?? null,
        ts: Date.now(),
      };

      await pushSignalMessage(roomId, msg);
      return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
    }

    // Default: action === "poll"
    const selfPeer = sanitizePeer(body.peer);
    if (!selfPeer) {
      return NextResponse.json(
        { ok: false, error: "Valid peer identity is required" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const pollAllowed = await checkRateLimit(`poll:${clientIp}`, 90, 30);
    if (!pollAllowed) {
      return NextResponse.json(
        { ok: false, error: "Too many requests" },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    const authed = await verifyOrBindPeerAuth(
      roomId,
      selfPeer.peerId,
      peerSecret,
      true
    );
    if (!authed) {
      return NextResponse.json(
        { ok: false, error: "Peer identity verification failed" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { peers, messages } = await pollRoom(roomId, selfPeer);

    return NextResponse.json(
      {
        ok: true,
        roomId,
        roomLabel,
        storageBackend: getSignalingBackendName(),
        peers,
        messages,
        serverTime: Date.now(),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("Signaling error:", err);
    return NextResponse.json(
      {
        ok: false,
        error: "Bad signaling request",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}
