import crypto from "node:crypto";
import type { PeerInfo, SignalMessage } from "./types";

const PEER_TTL_SECONDS = 25;
const AUTH_TTL_SECONDS = 90;
const MAILBOX_TTL_SECONDS = 90;

interface MemoryState {
  rooms: Map<string, Map<string, PeerInfo>>;
  authHashes: Map<string, { hash: string; expiresAt: number }>;
  mailboxes: Map<string, SignalMessage[]>;
  rateLimits: Map<string, { count: number; resetAt: number }>;
}

const globalForSignaling = globalThis as typeof globalThis & {
  __lanShareSignaling?: MemoryState;
};

function getMemoryState(): MemoryState {
  if (!globalForSignaling.__lanShareSignaling) {
    globalForSignaling.__lanShareSignaling = {
      rooms: new Map(),
      authHashes: new Map(),
      mailboxes: new Map(),
      rateLimits: new Map(),
    };
  }
  return globalForSignaling.__lanShareSignaling;
}

function getRedisConfig(): { url: string; token: string } | null {
  const url =
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";

  if (url && token) {
    return { url: url.replace(/\/$/, ""), token };
  }
  return null;
}

export function getSignalingBackendName(): "redis" | "memory" {
  return getRedisConfig() ? "redis" : "memory";
}

async function redisPipeline(
  commands: Array<Array<string | number>>
): Promise<Array<{ result: unknown; error?: string }>> {
  const config = getRedisConfig();
  if (!config) {
    throw new Error("Redis is not configured");
  }

  const res = await fetch(`${config.url}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commands),
    cache: "no-store",
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Upstash Redis error (${res.status}): ${text}`);
  }

  return (await res.json()) as Array<{ result: unknown; error?: string }>;
}

function peerKey(roomId: string, peerId: string): string {
  return `lanshare:room:${roomId}:peer:${peerId}`;
}

function authKey(roomId: string, peerId: string): string {
  return `lanshare:room:${roomId}:auth:${peerId}`;
}

function roomIndexKey(roomId: string): string {
  return `lanshare:room:${roomId}:peers`;
}

function mailboxKey(roomId: string, peerId: string): string {
  return `lanshare:room:${roomId}:mb:${peerId}`;
}

function hashSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret).digest("hex");
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies that the caller owns `peerId` inside `roomId`, or binds it on first registration.
 * Prevents any peer in a room from spoofing signals or hijacking another peer's ID.
 */
export async function verifyOrBindPeerAuth(
  roomId: string,
  peerId: string,
  peerSecret: string,
  allowBind: boolean
): Promise<boolean> {
  if (!peerSecret || peerSecret.length < 16 || peerSecret.length > 128) {
    return false;
  }

  const presentedHash = hashSecret(peerSecret);
  const redis = getRedisConfig();

  if (redis) {
    const key = authKey(roomId, peerId);
    const getRes = await redisPipeline([["GET", key]]);
    const storedHash =
      typeof getRes[0]?.result === "string" ? getRes[0].result : null;

    if (!storedHash) {
      if (!allowBind) return false;
      // Atomic SET NX EX so two racing requests can't bind different secrets
      const bindRes = await redisPipeline([
        ["SET", key, presentedHash, "EX", AUTH_TTL_SECONDS, "NX"],
      ]);
      if (bindRes[0]?.result === "OK") return true;
      const recheck = await redisPipeline([["GET", key]]);
      return (
        typeof recheck[0]?.result === "string" &&
        constantTimeEquals(recheck[0].result, presentedHash)
      );
    }

    if (!constantTimeEquals(storedHash, presentedHash)) {
      return false;
    }

    await redisPipeline([["EXPIRE", key, AUTH_TTL_SECONDS]]).catch(
      () => undefined
    );
    return true;
  }

  const mem = getMemoryState();
  const now = Date.now();
  const mapKey = `${roomId}:${peerId}`;
  const entry = mem.authHashes.get(mapKey);

  if (!entry || entry.expiresAt <= now) {
    if (!allowBind) return false;
    mem.authHashes.set(mapKey, {
      hash: presentedHash,
      expiresAt: now + AUTH_TTL_SECONDS * 1000,
    });
    return true;
  }

  if (!constantTimeEquals(entry.hash, presentedHash)) {
    return false;
  }

  entry.expiresAt = now + AUTH_TTL_SECONDS * 1000;
  return true;
}

export async function checkRateLimit(
  bucketKey: string,
  maxHits: number,
  windowSeconds: number
): Promise<boolean> {
  const redis = getRedisConfig();
  if (redis) {
    const key = `lanshare:rl:${bucketKey}`;
    const res = await redisPipeline([
      ["INCR", key],
      ["EXPIRE", key, windowSeconds, "NX"],
    ]);
    const count = Number(res[0]?.result ?? 0);
    return count <= maxHits;
  }

  const mem = getMemoryState();
  const now = Date.now();
  const current = mem.rateLimits.get(bucketKey);
  if (!current || current.resetAt <= now) {
    mem.rateLimits.set(bucketKey, {
      count: 1,
      resetAt: now + windowSeconds * 1000,
    });
    return true;
  }
  current.count += 1;
  return current.count <= maxHits;
}

export async function pollRoom(
  roomId: string,
  selfPeer: PeerInfo
): Promise<{ peers: PeerInfo[]; messages: SignalMessage[] }> {
  const now = Date.now();
  const updatedSelf: PeerInfo = { ...selfPeer, lastSeen: now };
  const redis = getRedisConfig();

  if (redis) {
    const results = await redisPipeline([
      [
        "SET",
        peerKey(roomId, updatedSelf.peerId),
        JSON.stringify(updatedSelf),
        "EX",
        PEER_TTL_SECONDS,
      ],
      ["SADD", roomIndexKey(roomId), updatedSelf.peerId],
      ["EXPIRE", roomIndexKey(roomId), PEER_TTL_SECONDS * 2],
      ["SMEMBERS", roomIndexKey(roomId)],
      ["LRANGE", mailboxKey(roomId, updatedSelf.peerId), 0, -1],
      ["DEL", mailboxKey(roomId, updatedSelf.peerId)],
    ]);

    const memberIds = Array.isArray(results[3]?.result)
      ? (results[3].result as string[])
      : [];
    const rawMessages = Array.isArray(results[4]?.result)
      ? (results[4].result as string[])
      : [];

    const messages: SignalMessage[] = [];
    for (const raw of rawMessages) {
      try {
        const parsed = JSON.parse(raw) as SignalMessage;
        if (now - parsed.ts <= MAILBOX_TTL_SECONDS * 1000) {
          messages.push(parsed);
        }
      } catch {
        // Ignore malformed queued entry
      }
    }

    const otherIds = memberIds.filter((id) => id !== updatedSelf.peerId);
    if (otherIds.length === 0) {
      return { peers: [], messages };
    }

    const peerFetch = await redisPipeline(
      otherIds.map((id) => ["GET", peerKey(roomId, id)])
    );

    const activePeers: PeerInfo[] = [];
    const staleIds: string[] = [];

    peerFetch.forEach((entry, idx) => {
      const id = otherIds[idx];
      if (typeof entry?.result === "string") {
        try {
          const peer = JSON.parse(entry.result) as PeerInfo;
          if (now - peer.lastSeen <= PEER_TTL_SECONDS * 1000) {
            activePeers.push(peer);
            return;
          }
        } catch {
          // treat as stale
        }
      }
      staleIds.push(id);
    });

    if (staleIds.length > 0) {
      await redisPipeline([["SREM", roomIndexKey(roomId), ...staleIds]]).catch(
        () => undefined
      );
    }

    activePeers.sort((a, b) => a.deviceName.localeCompare(b.deviceName));
    return { peers: activePeers, messages };
  }

  const mem = getMemoryState();
  let roomMap = mem.rooms.get(roomId);
  if (!roomMap) {
    roomMap = new Map();
    mem.rooms.set(roomId, roomMap);
  }
  roomMap.set(updatedSelf.peerId, updatedSelf);

  const peers: PeerInfo[] = [];
  for (const [id, peer] of roomMap.entries()) {
    if (now - peer.lastSeen > PEER_TTL_SECONDS * 1000) {
      roomMap.delete(id);
      mem.mailboxes.delete(`${roomId}:${id}`);
    } else if (id !== updatedSelf.peerId) {
      peers.push(peer);
    }
  }
  peers.sort((a, b) => a.deviceName.localeCompare(b.deviceName));

  const mbKey = `${roomId}:${updatedSelf.peerId}`;
  const queued = mem.mailboxes.get(mbKey) ?? [];
  mem.mailboxes.delete(mbKey);
  const messages = queued.filter((m) => now - m.ts <= MAILBOX_TTL_SECONDS * 1000);

  return { peers, messages };
}

export async function pushSignalMessage(
  roomId: string,
  message: SignalMessage
): Promise<void> {
  const redis = getRedisConfig();
  if (redis) {
    const key = mailboxKey(roomId, message.to);
    await redisPipeline([
      ["RPUSH", key, JSON.stringify(message)],
      ["LTRIM", key, -200, -1],
      ["EXPIRE", key, MAILBOX_TTL_SECONDS],
    ]);
    return;
  }

  const mem = getMemoryState();
  const mbKey = `${roomId}:${message.to}`;
  const list = mem.mailboxes.get(mbKey) ?? [];
  list.push(message);
  if (list.length > 200) {
    list.splice(0, list.length - 200);
  }
  mem.mailboxes.set(mbKey, list);
}

export async function leaveRoom(roomId: string, peerId: string): Promise<void> {
  const redis = getRedisConfig();
  if (redis) {
    await redisPipeline([
      ["DEL", peerKey(roomId, peerId)],
      ["DEL", authKey(roomId, peerId)],
      ["SREM", roomIndexKey(roomId), peerId],
      ["DEL", mailboxKey(roomId, peerId)],
    ]);
    return;
  }

  const mem = getMemoryState();
  const roomMap = mem.rooms.get(roomId);
  if (roomMap) {
    roomMap.delete(peerId);
    if (roomMap.size === 0) {
      mem.rooms.delete(roomId);
    }
  }
  mem.authHashes.delete(`${roomId}:${peerId}`);
  mem.mailboxes.delete(`${roomId}:${peerId}`);
}
