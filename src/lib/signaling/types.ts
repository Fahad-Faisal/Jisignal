export type DeviceType = "desktop" | "mobile" | "tablet";

export interface PeerInfo {
  peerId: string;
  deviceName: string;
  deviceType: DeviceType;
  platformLabel: string;
  lastSeen: number;
}

export type SignalMessageType =
  | "pair_request"
  | "pair_accept"
  | "pair_reject"
  | "pair_unpair"
  | "offer"
  | "answer"
  | "ice"
  | "ping"
  | "bye";

export interface SignalMessage {
  id: string;
  from: string;
  to: string;
  type: SignalMessageType;
  payload: unknown;
  ts: number;
}

export interface SignalPollResponse {
  ok: true;
  roomId: string;
  roomLabel: string;
  storageBackend: "redis" | "memory";
  peers: PeerInfo[];
  messages: SignalMessage[];
  serverTime: number;
}
