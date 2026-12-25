import {
  derivePeerSessionCrypto,
  generateEphemeralEcdhKeys,
  type DerivedPeerSessionCrypto,
  type EphemeralIdentityKeys,
} from "@/lib/security/crypto";
import { sanitizeDeviceName } from "@/lib/security/sanitize";
import {
  DEFAULT_CHUNK_SIZE,
  HIGH_THROUGHPUT_CHUNK_SIZE,
} from "@/lib/webrtc/packet";
import type {
  DeviceType,
  PeerInfo,
  SignalMessage,
  SignalPollResponse,
} from "@/lib/signaling/types";

export type PeerConnectionStatus =
  | "discovered"
  | "awaiting_approval"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "rejected";

export interface IncomingConnectionRequest {
  fromPeerId: string;
  deviceName: string;
  deviceType: DeviceType;
  platformLabel: string;
  method: "lan" | "pin" | "qr";
  code?: string;
  e2eeFingerprint?: string;
}

const BULK_LANE_COUNT = 4;

interface PeerEntry {
  info: PeerInfo;
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  bulkChannels: RTCDataChannel[];
  status: PeerConnectionStatus;
  crypto: DerivedPeerSessionCrypto | null;
  routeLabel?: string;
  rttMs?: number;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  pendingIceCandidates: RTCIceCandidateInit[];
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempts: number;
}

export interface PeerManagerCallbacks {
  onPeersUpdated: (
    peers: Array<
      PeerInfo & {
        connectionStatus: PeerConnectionStatus;
        e2eeFingerprint?: string;
        routeLabel?: string;
        rttMs?: number;
        laneCount?: number;
        maxChunkSize?: number;
      }
    >
  ) => void;
  onRoomUpdated: (info: {
    roomId: string;
    roomLabel: string;
    storageBackend: "redis" | "memory";
  }) => void;
  onConnectionRequest: (req: IncomingConnectionRequest) => void;
  onConnectionRejected: (remotePeerId: string, reason?: string) => void;
  onDataChannelOpen: (remotePeerId: string, dc: RTCDataChannel) => void;
  onDataChannelClose: (remotePeerId: string) => void;
  onControlMessage: (remotePeerId: string, text: string) => void;
  onBinaryPacket: (remotePeerId: string, buffer: ArrayBuffer) => void;
  onSignalingError?: (message: string) => void;
}

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ],
  iceCandidatePoolSize: 2,
};

export class WebRtcPeerManager {
  private selfPeer: PeerInfo;
  private peerSecret: string;
  private customRoom: string;
  private currentRoomId = "lan-default";
  private callbacks: PeerManagerCallbacks;
  private peers = new Map<string, PeerEntry>();
  private approvedPeers = new Set<string>();
  private lockedPeerId: string | null = null;
  private ecdhPromise: Promise<EphemeralIdentityKeys | null> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private isPolling = false;
  private hasActiveTransfers = false;
  private boundOnlineHandler: () => void;
  private boundOfflineHandler: () => void;
  private boundUnloadHandler: () => void;

  constructor(
    selfPeer: PeerInfo,
    peerSecret: string,
    customRoom: string,
    callbacks: PeerManagerCallbacks
  ) {
    this.selfPeer = selfPeer;
    this.peerSecret = peerSecret;
    this.customRoom = customRoom;
    this.callbacks = callbacks;

    this.boundOnlineHandler = () => {
      this.scheduleNextPoll(100);
      for (const [peerId, entry] of this.peers.entries()) {
        if (
          this.approvedPeers.has(peerId) &&
          (entry.status === "disconnected" || entry.status === "reconnecting")
        ) {
          this.ensureConnection(peerId, true);
        }
      }
    };

    this.boundOfflineHandler = () => {
      for (const [peerId, entry] of this.peers.entries()) {
        if (entry.status === "connected" || entry.status === "connecting") {
          entry.status = "disconnected";
          this.callbacks.onDataChannelClose(peerId);
        }
      }
      this.emitPeers();
    };

    this.boundUnloadHandler = () => {
      this.sendBeaconLeave();
    };
  }

  private ensureEcdhKeys(): Promise<EphemeralIdentityKeys | null> {
    if (!this.ecdhPromise) {
      this.ecdhPromise = generateEphemeralEcdhKeys().catch(() => null);
    }
    return this.ecdhPromise;
  }

  start(): void {
    this.stopped = false;
    void this.ensureEcdhKeys();
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.boundOnlineHandler);
      window.addEventListener("offline", this.boundOfflineHandler);
      window.addEventListener("beforeunload", this.boundUnloadHandler);
    }
    void this.pollNow();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.boundOnlineHandler);
      window.removeEventListener("offline", this.boundOfflineHandler);
      window.removeEventListener("beforeunload", this.boundUnloadHandler);
    }
    this.sendBeaconLeave();
    for (const entry of this.peers.values()) {
      if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
      entry.bulkChannels.forEach((ch) => ch.close());
      entry.dc?.close();
      entry.pc?.close();
    }
    this.peers.clear();
  }

  refreshNow(): void {
    this.scheduleNextPoll(20);
  }

  updateSelfPeer(next: Partial<PeerInfo>): void {
    this.selfPeer = { ...this.selfPeer, ...next };
    this.scheduleNextPoll(50);
  }

  setCustomRoom(nextRoom: string): void {
    if (this.customRoom === nextRoom) return;
    this.sendBeaconLeave();
    for (const [peerId, entry] of this.peers.entries()) {
      if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
      entry.bulkChannels.forEach((ch) => ch.close());
      entry.dc?.close();
      entry.pc?.close();
      this.callbacks.onDataChannelClose(peerId);
    }
    this.peers.clear();
    this.approvedPeers.clear();
    this.lockedPeerId = null;
    this.emitPeers();
    this.customRoom = nextRoom;
    this.scheduleNextPoll(50);
  }

  setHasActiveTransfers(active: boolean): void {
    this.hasActiveTransfers = active;
  }

  setLockedPeer(peerId: string | null): void {
    this.lockedPeerId = peerId;
    if (peerId) {
      for (const [otherId, entry] of this.peers.entries()) {
        if (otherId !== peerId && this.approvedPeers.has(otherId)) {
          this.approvedPeers.delete(otherId);
          entry.crypto = null;
          entry.bulkChannels.forEach((ch) => ch.close());
          entry.bulkChannels = [];
          entry.dc?.close();
          entry.pc?.close();
          entry.pc = null;
          entry.dc = null;
          entry.status = "discovered";
          void this.sendSignal(otherId, "pair_unpair", {});
        }
      }
      this.emitPeers();
    }
  }

  getLockedPeerId(): string | null {
    return this.lockedPeerId;
  }

  getPeerCrypto(remotePeerId: string): DerivedPeerSessionCrypto | null {
    return this.peers.get(remotePeerId)?.crypto ?? null;
  }

  getDataChannel(remotePeerId: string): RTCDataChannel | null {
    const entry = this.peers.get(remotePeerId);
    if (entry?.dc && entry.dc.readyState === "open") {
      return entry.dc;
    }
    return null;
  }

  getBulkChannels(remotePeerId: string): RTCDataChannel[] {
    const entry = this.peers.get(remotePeerId);
    if (!entry) return [];
    const openBulk = entry.bulkChannels.filter((ch) => ch.readyState === "open");
    if (openBulk.length > 0) return openBulk;
    if (entry.dc && entry.dc.readyState === "open") return [entry.dc];
    return [];
  }

  getMaxChunkPayloadSize(remotePeerId: string): number {
    const entry = this.peers.get(remotePeerId);
    const maxMsg = entry?.pc?.sctp?.maxMessageSize;
    if (typeof maxMsg === "number" && maxMsg > 0) {
      if (maxMsg >= 262144) return HIGH_THROUGHPUT_CHUNK_SIZE;
      const safe = Math.floor((maxMsg - 256) / 1024) * 1024;
      return Math.max(DEFAULT_CHUNK_SIZE, Math.min(HIGH_THROUGHPUT_CHUNK_SIZE, safe));
    }
    return HIGH_THROUGHPUT_CHUNK_SIZE;
  }

  getPeerInfo(remotePeerId: string): PeerInfo | undefined {
    return this.peers.get(remotePeerId)?.info;
  }

  isPeerApproved(remotePeerId: string): boolean {
    return this.approvedPeers.has(remotePeerId);
  }

  requestPair(
    remotePeerId: string,
    method: "lan" | "pin" | "qr" = "lan",
    code?: string
  ): void {
    if (this.lockedPeerId && this.lockedPeerId !== remotePeerId) {
      this.callbacks.onConnectionRejected(
        remotePeerId,
        "Your device is currently locked to another connection. Unlock first."
      );
      return;
    }

    const entry = this.peers.get(remotePeerId);
    if (!entry) return;

    if (this.approvedPeers.has(remotePeerId)) {
      this.ensureConnection(remotePeerId, false);
      return;
    }

    entry.status = "awaiting_approval";
    this.emitPeers();

    void this.ensureEcdhKeys().then((keys) => {
      void this.sendSignal(remotePeerId, "pair_request", {
        deviceName: this.selfPeer.deviceName,
        deviceType: this.selfPeer.deviceType,
        platformLabel: this.selfPeer.platformLabel,
        method,
        code,
        ecdhPub: keys?.publicJwk ?? null,
      });
    });
  }

  acceptPair(remotePeerId: string, lockToDevice = false): void {
    this.approvedPeers.add(remotePeerId);
    if (lockToDevice) {
      this.setLockedPeer(remotePeerId);
    }

    const entry = this.peers.get(remotePeerId);
    if (entry) {
      entry.status = "connecting";
      this.emitPeers();
    }

    void this.ensureEcdhKeys().then((keys) => {
      void this.sendSignal(remotePeerId, "pair_accept", {
        locked: lockToDevice,
        ecdhPub: keys?.publicJwk ?? null,
      });

      if (this.selfPeer.peerId < remotePeerId) {
        this.ensureConnection(remotePeerId, false);
      }
    });
  }

  rejectPair(remotePeerId: string, reason = "Connection request rejected"): void {
    this.approvedPeers.delete(remotePeerId);
    const entry = this.peers.get(remotePeerId);
    if (entry) {
      entry.crypto = null;
      entry.bulkChannels.forEach((ch) => ch.close());
      entry.bulkChannels = [];
      entry.dc?.close();
      entry.pc?.close();
      entry.pc = null;
      entry.dc = null;
      entry.status = "discovered";
      this.emitPeers();
    }
    void this.sendSignal(remotePeerId, "pair_reject", { reason });
  }

  unpairPeer(remotePeerId: string): void {
    this.approvedPeers.delete(remotePeerId);
    if (this.lockedPeerId === remotePeerId) {
      this.lockedPeerId = null;
    }
    const entry = this.peers.get(remotePeerId);
    if (entry) {
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = null;
      }
      entry.crypto = null;
      entry.bulkChannels.forEach((ch) => ch.close());
      entry.bulkChannels = [];
      entry.dc?.close();
      entry.pc?.close();
      entry.pc = null;
      entry.dc = null;
      entry.status = "discovered";
      this.callbacks.onDataChannelClose(remotePeerId);
      this.emitPeers();
    }
    void this.sendSignal(remotePeerId, "pair_unpair", {});
  }

  connectToPeer(remotePeerId: string): void {
    if (this.approvedPeers.has(remotePeerId)) {
      this.ensureConnection(remotePeerId, false);
    } else {
      this.requestPair(remotePeerId, "lan");
    }
  }

  private sendBeaconLeave(): void {
    if (typeof navigator === "undefined" || !navigator.sendBeacon) return;
    const payload = JSON.stringify({
      action: "leave",
      customRoom: this.customRoom,
      peerId: this.selfPeer.peerId,
      peerSecret: this.peerSecret,
    });
    navigator.sendBeacon(
      "/api/signal",
      new Blob([payload], { type: "application/json" })
    );
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopped) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      void this.pollNow();
    }, delayMs);
  }

  private async pollNow(): Promise<void> {
    if (this.stopped || this.isPolling) return;
    this.isPolling = true;

    try {
      const res = await fetch("/api/signal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "poll",
          customRoom: this.customRoom,
          peerSecret: this.peerSecret,
          peer: {
            ...this.selfPeer,
            lastSeen: Date.now(),
          },
        }),
        cache: "no-store",
      });

      if (!res.ok) {
        throw new Error(`Signaling HTTP ${res.status}`);
      }

      const data = (await res.json()) as SignalPollResponse;
      if (this.stopped) return;

      this.currentRoomId = data.roomId;
      this.callbacks.onRoomUpdated({
        roomId: data.roomId,
        roomLabel: data.roomLabel,
        storageBackend: data.storageBackend,
      });

      this.reconcilePeers(data.peers);

      for (const msg of data.messages) {
        await this.handleSignalMessage(msg);
      }
    } catch (err) {
      if (!this.stopped) {
        this.callbacks.onSignalingError?.(
          err instanceof Error ? err.message : "Network unreachable"
        );
      }
    } finally {
      this.isPolling = false;
      if (!this.stopped) {
        const hasNegotiating = Array.from(this.peers.values()).some(
          (p) =>
            p.status === "connecting" ||
            p.status === "reconnecting" ||
            p.status === "awaiting_approval"
        );
        const nextDelay = hasNegotiating
          ? 650
          : this.hasActiveTransfers
            ? 2500
            : 1400;
        this.scheduleNextPoll(nextDelay);
      }
    }
  }

  private reconcilePeers(discoveredPeers: PeerInfo[]): void {
    const activeIds = new Set(discoveredPeers.map((p) => p.peerId));
    let changed = false;

    for (const remote of discoveredPeers) {
      const existing = this.peers.get(remote.peerId);
      if (existing) {
        existing.info = remote;
        if (
          this.approvedPeers.has(remote.peerId) &&
          existing.status === "disconnected" &&
          (!existing.dc || existing.dc.readyState !== "open")
        ) {
          this.ensureConnection(remote.peerId, true);
        }
      } else {
        this.peers.set(remote.peerId, {
          info: remote,
          pc: null,
          dc: null,
          bulkChannels: [],
          status: "discovered",
          crypto: null,
          makingOffer: false,
          ignoreOffer: false,
          isSettingRemoteAnswerPending: false,
          pendingIceCandidates: [],
          reconnectTimer: null,
          reconnectAttempts: 0,
        });
        changed = true;
      }
    }

    for (const [peerId, entry] of this.peers.entries()) {
      if (!activeIds.has(peerId)) {
        const isWebRtcAlive =
          entry.dc?.readyState === "open" &&
          entry.pc?.connectionState === "connected";
        if (!isWebRtcAlive) {
          if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
          entry.bulkChannels.forEach((ch) => ch.close());
          entry.dc?.close();
          entry.pc?.close();
          this.peers.delete(peerId);
          this.callbacks.onDataChannelClose(peerId);
          changed = true;
        }
      }
    }

    if (changed || discoveredPeers.length > 0) {
      this.emitPeers();
    }
  }

  private ensureConnection(
    remotePeerId: string,
    forceRebuild: boolean
  ): PeerEntry | null {
    const entry = this.peers.get(remotePeerId);
    if (!entry) return null;

    if (
      !forceRebuild &&
      entry.pc &&
      entry.pc.connectionState !== "closed" &&
      entry.pc.connectionState !== "failed"
    ) {
      return entry;
    }

    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    entry.bulkChannels.forEach((ch) => ch.close());
    entry.bulkChannels = [];
    entry.dc?.close();
    entry.pc?.close();
    entry.pendingIceCandidates = [];
    entry.makingOffer = false;
    entry.ignoreOffer = false;
    entry.isSettingRemoteAnswerPending = false;

    const pc = new RTCPeerConnection(RTC_CONFIG);
    entry.pc = pc;
    entry.status = entry.reconnectAttempts > 0 ? "reconnecting" : "connecting";

    // Channel 0: Ordered reliable control channel
    const dc = pc.createDataChannel("lan-control", {
      ordered: true,
      negotiated: true,
      id: 0,
    });
    dc.binaryType = "arraybuffer";
    entry.dc = dc;

    // Channels 1..4: Parallel unordered bulk packet lanes (eliminates SCTP HoL blocking)
    for (let lane = 0; lane < BULK_LANE_COUNT; lane++) {
      const bulk = pc.createDataChannel(`lan-bulk-${lane}`, {
        ordered: false,
        negotiated: true,
        id: lane + 1,
      });
      bulk.binaryType = "arraybuffer";
      bulk.onopen = () => {
        this.emitPeers();
      };
      bulk.onmessage = (event: MessageEvent) => {
        if (event.data instanceof ArrayBuffer) {
          this.callbacks.onBinaryPacket(remotePeerId, event.data);
        } else if (event.data instanceof Blob) {
          void event.data.arrayBuffer().then((buf) => {
            this.callbacks.onBinaryPacket(remotePeerId, buf);
          });
        }
      };
      entry.bulkChannels.push(bulk);
    }

    dc.onopen = () => {
      entry.status = "connected";
      entry.reconnectAttempts = 0;
      this.emitPeers();
      void this.refreshRouteDiagnostics(remotePeerId);
      this.callbacks.onDataChannelOpen(remotePeerId, dc);
    };

    dc.onclose = () => {
      if (entry.status === "connected") {
        entry.status = "disconnected";
        this.emitPeers();
        this.callbacks.onDataChannelClose(remotePeerId);
        if (this.approvedPeers.has(remotePeerId)) {
          this.scheduleReconnect(remotePeerId);
        }
      }
    };

    dc.onerror = () => {
      // Handled via state changes / close
    };

    dc.onmessage = (event: MessageEvent) => {
      if (typeof event.data === "string") {
        this.callbacks.onControlMessage(remotePeerId, event.data);
      } else if (event.data instanceof ArrayBuffer) {
        this.callbacks.onBinaryPacket(remotePeerId, event.data);
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => {
          this.callbacks.onBinaryPacket(remotePeerId, buf);
        });
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        void this.sendSignal(remotePeerId, "ice", event.candidate.toJSON());
      }
    };

    pc.onnegotiationneeded = async () => {
      if (pc.signalingState !== "stable") return;
      try {
        entry.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          await this.sendSignal(
            remotePeerId,
            "offer",
            pc.localDescription.toJSON()
          );
        }
      } catch (err) {
        console.warn("Negotiation error:", err);
      } finally {
        entry.makingOffer = false;
      }
    };

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      if (state === "disconnected") {
        if (entry.status === "connected") {
          entry.status = "reconnecting";
          this.emitPeers();
          this.callbacks.onDataChannelClose(remotePeerId);
        }
        if (this.approvedPeers.has(remotePeerId)) {
          this.scheduleReconnect(remotePeerId);
        }
      } else if (state === "failed") {
        if (entry.status === "connected" || entry.status === "reconnecting") {
          entry.status = "disconnected";
          this.emitPeers();
          this.callbacks.onDataChannelClose(remotePeerId);
        }
        pc.restartIce();
        if (this.approvedPeers.has(remotePeerId)) {
          this.scheduleReconnect(remotePeerId);
        }
      } else if (state === "connected" || state === "completed") {
        if (dc.readyState === "open") {
          entry.status = "connected";
          entry.reconnectAttempts = 0;
          if (entry.reconnectTimer) {
            clearTimeout(entry.reconnectTimer);
            entry.reconnectTimer = null;
          }
          this.emitPeers();
        }
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "connected") {
        entry.status = "connected";
        entry.reconnectAttempts = 0;
        this.emitPeers();
      } else if (
        state === "disconnected" ||
        state === "failed" ||
        state === "closed"
      ) {
        if (
          this.approvedPeers.has(remotePeerId) &&
          entry.status !== "disconnected"
        ) {
          entry.status = "disconnected";
          this.emitPeers();
          this.callbacks.onDataChannelClose(remotePeerId);
        }
        if (state === "failed" && this.approvedPeers.has(remotePeerId)) {
          this.scheduleReconnect(remotePeerId);
        }
      }
    };

    this.emitPeers();
    return entry;
  }

  private scheduleReconnect(remotePeerId: string): void {
    const entry = this.peers.get(remotePeerId);
    if (!entry || this.stopped || !this.approvedPeers.has(remotePeerId)) return;
    if (entry.reconnectTimer) return;
    if (entry.reconnectAttempts >= 8) return;

    const delay = Math.min(1000 * Math.pow(1.5, entry.reconnectAttempts), 10000);
    entry.reconnectAttempts += 1;
    entry.status = "reconnecting";
    this.emitPeers();

    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (this.stopped || !this.approvedPeers.has(remotePeerId)) return;
      if (!this.peers.has(remotePeerId)) return;
      if (this.selfPeer.peerId < remotePeerId || entry.reconnectAttempts > 1) {
        this.ensureConnection(remotePeerId, true);
      }
    }, delay);
  }

  private async deriveSessionForPeer(
    remotePeerId: string,
    remoteJwk: JsonWebKey | null | undefined
  ): Promise<DerivedPeerSessionCrypto | null> {
    if (!remoteJwk) return null;
    const localKeys = await this.ensureEcdhKeys();
    if (!localKeys) return null;

    const sortedPeers = [this.selfPeer.peerId, remotePeerId].sort();
    const contextId = `${this.currentRoomId}:${sortedPeers[0]}:${sortedPeers[1]}`;
    return derivePeerSessionCrypto(
      localKeys.keyPair.privateKey,
      localKeys.publicJwk,
      remoteJwk,
      contextId
    );
  }

  private async handleSignalMessage(msg: SignalMessage): Promise<void> {
    if (msg.to !== this.selfPeer.peerId) return;

    let entry = this.peers.get(msg.from);
    if (!entry) {
      const payloadMeta = (msg.payload ?? {}) as Partial<PeerInfo>;
      entry = {
        info: {
          peerId: msg.from,
          deviceName: sanitizeDeviceName(
            payloadMeta.deviceName,
            `Peer ${msg.from.slice(0, 6)}`
          ),
          deviceType: payloadMeta.deviceType ?? "desktop",
          platformLabel: sanitizeDeviceName(
            payloadMeta.platformLabel,
            "Browser"
          ),
          lastSeen: Date.now(),
        },
        pc: null,
        dc: null,
        bulkChannels: [],
        status: "discovered",
        crypto: null,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        pendingIceCandidates: [],
        reconnectTimer: null,
        reconnectAttempts: 0,
      };
      this.peers.set(msg.from, entry);
      this.emitPeers();
    }

    if (msg.type === "pair_request") {
      if (this.lockedPeerId && this.lockedPeerId !== msg.from) {
        await this.sendSignal(msg.from, "pair_reject", {
          reason: "Target device is locked to another connection.",
        });
        return;
      }

      const p = (msg.payload ?? {}) as {
        deviceName?: string;
        deviceType?: DeviceType;
        platformLabel?: string;
        method?: "lan" | "pin" | "qr";
        code?: string;
        ecdhPub?: JsonWebKey | null;
      };

      try {
        const derived = await this.deriveSessionForPeer(msg.from, p.ecdhPub);
        if (derived) {
          entry.crypto = derived;
        }
      } catch {
        await this.sendSignal(msg.from, "pair_reject", {
          reason: "Invalid cryptographic key exchange.",
        });
        return;
      }

      if (this.approvedPeers.has(msg.from)) {
        const keys = await this.ensureEcdhKeys();
        await this.sendSignal(msg.from, "pair_accept", {
          ecdhPub: keys?.publicJwk ?? null,
        });
        this.ensureConnection(msg.from, false);
        return;
      }

      this.callbacks.onConnectionRequest({
        fromPeerId: msg.from,
        deviceName: sanitizeDeviceName(p.deviceName, entry.info.deviceName),
        deviceType: p.deviceType || entry.info.deviceType,
        platformLabel: sanitizeDeviceName(
          p.platformLabel,
          entry.info.platformLabel
        ),
        method: p.method || "lan",
        code: p.code,
        e2eeFingerprint: entry.crypto?.fingerprint,
      });
      return;
    }

    if (msg.type === "pair_accept") {
      const p = (msg.payload ?? {}) as {
        ecdhPub?: JsonWebKey | null;
      };

      try {
        const derived = await this.deriveSessionForPeer(msg.from, p.ecdhPub);
        if (derived) {
          entry.crypto = derived;
        }
      } catch {
        this.callbacks.onConnectionRejected(
          msg.from,
          "Cryptographic key verification failed."
        );
        return;
      }

      this.approvedPeers.add(msg.from);
      entry.status = "connecting";
      this.emitPeers();
      if (this.selfPeer.peerId < msg.from) {
        this.ensureConnection(msg.from, false);
      }
      return;
    }

    if (msg.type === "pair_reject") {
      const p = (msg.payload ?? {}) as { reason?: string };
      this.approvedPeers.delete(msg.from);
      entry.crypto = null;
      entry.status = "rejected";
      this.emitPeers();
      this.callbacks.onConnectionRejected(msg.from, p.reason);
      return;
    }

    if (msg.type === "pair_unpair") {
      this.approvedPeers.delete(msg.from);
      if (this.lockedPeerId === msg.from) {
        this.lockedPeerId = null;
      }
      entry.crypto = null;
      entry.bulkChannels.forEach((ch) => ch.close());
      entry.bulkChannels = [];
      entry.dc?.close();
      entry.pc?.close();
      entry.pc = null;
      entry.dc = null;
      entry.status = "discovered";
      this.callbacks.onDataChannelClose(msg.from);
      this.emitPeers();
      return;
    }

    if (!this.approvedPeers.has(msg.from)) {
      return;
    }

    if (!entry.pc || entry.pc.connectionState === "closed") {
      this.ensureConnection(msg.from, false);
    }

    const pc = entry.pc;
    if (!pc) return;

    const polite = this.selfPeer.peerId > msg.from;

    try {
      if (msg.type === "offer") {
        const description = msg.payload as RTCSessionDescriptionInit;
        const readyForOffer =
          !entry.makingOffer &&
          (pc.signalingState === "stable" || entry.isSettingRemoteAnswerPending);
        const offerCollision = !readyForOffer;

        entry.ignoreOffer = !polite && offerCollision;
        if (entry.ignoreOffer) {
          return;
        }

        await pc.setRemoteDescription(description);
        await this.flushPendingIce(entry);
        await pc.setLocalDescription();
        if (pc.localDescription) {
          await this.sendSignal(msg.from, "answer", pc.localDescription.toJSON());
        }
      } else if (msg.type === "answer") {
        const description = msg.payload as RTCSessionDescriptionInit;
        entry.isSettingRemoteAnswerPending = true;
        try {
          if (pc.signalingState === "have-local-offer") {
            await pc.setRemoteDescription(description);
            await this.flushPendingIce(entry);
          }
        } finally {
          entry.isSettingRemoteAnswerPending = false;
        }
      } else if (msg.type === "ice") {
        const candidate = msg.payload as RTCIceCandidateInit;
        try {
          if (pc.remoteDescription) {
            await pc.addIceCandidate(candidate);
          } else {
            entry.pendingIceCandidates.push(candidate);
          }
        } catch (err) {
          if (!entry.ignoreOffer) {
            console.warn("ICE add error:", err);
          }
        }
      }
    } catch (err) {
      console.warn("Signal handling error:", err);
    }
  }

  private async flushPendingIce(entry: PeerEntry): Promise<void> {
    if (!entry.pc || !entry.pc.remoteDescription) return;
    const queued = entry.pendingIceCandidates.splice(0);
    for (const candidate of queued) {
      await entry.pc.addIceCandidate(candidate).catch(() => undefined);
    }
  }

  private async sendSignal(
    to: string,
    type: SignalMessage["type"],
    payload: unknown
  ): Promise<void> {
    try {
      await fetch("/api/signal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "send",
          customRoom: this.customRoom,
          peerId: this.selfPeer.peerId,
          peerSecret: this.peerSecret,
          to,
          type,
          payload,
        }),
        cache: "no-store",
      });
    } catch {
      // Transient signaling error; polling/reconnect handles recovery
    }
  }

  private async refreshRouteDiagnostics(remotePeerId: string): Promise<void> {
    const entry = this.peers.get(remotePeerId);
    if (!entry?.pc) return;
    try {
      const stats = await entry.pc.getStats();
      let nominatedLocalId: string | null = null;
      let rttSeconds: number | null = null;

      stats.forEach((report) => {
        if (
          report.type === "candidate-pair" &&
          (report.nominated || report.state === "succeeded")
        ) {
          nominatedLocalId = report.localCandidateId ?? null;
          if (typeof report.currentRoundTripTime === "number") {
            rttSeconds = report.currentRoundTripTime;
          }
        }
      });

      if (nominatedLocalId) {
        const local = stats.get(nominatedLocalId) as
          | { candidateType?: string }
          | undefined;
        const cType = local?.candidateType;
        entry.routeLabel =
          cType === "host"
            ? "Direct LAN"
            : cType === "relay"
              ? "TURN Relay"
              : "NAT / STUN";
      }
      if (rttSeconds !== null) {
        entry.rttMs = Math.max(1, Math.round(rttSeconds * 1000));
      }
      this.emitPeers();
    } catch {
      // Ignore stats failure on unsupported browsers
    }
  }

  private emitPeers(): void {
    const list = Array.from(this.peers.values())
      .map((entry) => ({
        ...entry.info,
        connectionStatus: entry.status,
        e2eeFingerprint: entry.crypto?.fingerprint,
        routeLabel: entry.routeLabel,
        rttMs: entry.rttMs,
        laneCount: entry.bulkChannels.filter((c) => c.readyState === "open").length,
        maxChunkSize: this.getMaxChunkPayloadSize(entry.info.peerId),
      }))
      .sort((a, b) => a.deviceName.localeCompare(b.deviceName));
    this.callbacks.onPeersUpdated(list);
  }
}
