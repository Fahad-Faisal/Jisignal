import type { DeviceType, PeerInfo } from "@/lib/signaling/types";

const ADJECTIVES = [
  "Amber",
  "Cobalt",
  "Crimson",
  "Emerald",
  "Glacier",
  "Indigo",
  "Lunar",
  "Neon",
  "Obsidian",
  "Solar",
  "Swift",
  "Velvet",
];

const NOUNS = [
  "Beacon",
  "Comet",
  "Falcon",
  "Fox",
  "Hawk",
  "Lynx",
  "Nexus",
  "Otter",
  "Pulse",
  "Raven",
  "Spark",
  "Wolf",
];

const PEER_ID_KEY = "lanpulse_peer_id_v1";
const PEER_SECRET_KEY = "lanpulse_peer_secret_v1";
const DEVICE_NAME_KEY = "lanpulse_device_name_v1";

function secureRandomInt(maxExclusive: number): number {
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const arr = new Uint32Array(1);
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
    while (true) {
      crypto.getRandomValues(arr);
      if (arr[0] < limit) return arr[0] % maxExclusive;
    }
  }
  return Math.floor(Math.random() * maxExclusive);
}

function randomPick<T>(arr: T[]): T {
  return arr[secureRandomInt(arr.length)];
}

export function generateSecureHex(bytes = 24): string {
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

export function detectDeviceMeta(): {
  deviceType: DeviceType;
  platformLabel: string;
} {
  if (typeof navigator === "undefined") {
    return { deviceType: "desktop", platformLabel: "Browser" };
  }

  const ua = navigator.userAgent;
  let deviceType: DeviceType = "desktop";
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua)) {
    deviceType = "tablet";
  } else if (/Mobile|Android|iPhone|iPod/i.test(ua)) {
    deviceType = "mobile";
  }

  let os = "Device";
  if (/Windows/i.test(ua)) os = "Windows";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/iPhone|iPad|iPod/i.test(ua)) os = "iOS";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/OPR\//i.test(ua)) browser = "Opera";
  else if (/Chrome\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua)) browser = "Safari";

  return { deviceType, platformLabel: `${browser} • ${os}` };
}

export function getOrCreatePeerSecret(): string {
  if (typeof sessionStorage !== "undefined") {
    let secret = sessionStorage.getItem(PEER_SECRET_KEY) || "";
    if (!secret) {
      secret = generateSecureHex(32);
      sessionStorage.setItem(PEER_SECRET_KEY, secret);
    }
    return secret;
  }
  return "ssr-secret";
}

export function getOrCreateSelfPeer(): PeerInfo {
  const { deviceType, platformLabel } = detectDeviceMeta();

  let peerId = "";
  if (typeof sessionStorage !== "undefined") {
    peerId = sessionStorage.getItem(PEER_ID_KEY) || "";
    if (!peerId) {
      peerId = generateSecureHex(12);
      sessionStorage.setItem(PEER_ID_KEY, peerId);
    }
  } else {
    peerId = "ssr-peer";
  }

  let deviceName = "";
  if (typeof localStorage !== "undefined") {
    deviceName = localStorage.getItem(DEVICE_NAME_KEY) || "";
    if (!deviceName) {
      deviceName = `${randomPick(ADJECTIVES)} ${randomPick(NOUNS)}`;
      localStorage.setItem(DEVICE_NAME_KEY, deviceName);
    }
  } else {
    deviceName = "LanPulse Device";
  }

  return {
    peerId,
    deviceName,
    deviceType,
    platformLabel,
    lastSeen: Date.now(),
  };
}

export function persistDeviceName(name: string): string {
  const clean = name.trim().slice(0, 40) || "Unnamed Device";
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(DEVICE_NAME_KEY, clean);
  }
  return clean;
}

export function generateRoomCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[secureRandomInt(chars.length)];
  }
  return code;
}

export function generateOneTimePin(digits: 4 | 5 = 5): string {
  let pin = "";
  for (let i = 0; i < digits; i++) {
    pin += secureRandomInt(10).toString();
  }
  return pin;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatSpeed(bps: number): string {
  if (!bps || bps <= 0) return "0 B/s";
  return `${formatBytes(bps)}/s`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "--";
  if (seconds < 1) return "< 1s";
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
