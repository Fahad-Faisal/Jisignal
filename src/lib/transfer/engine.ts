import {
  decryptPacketPayload,
  encryptPacketPayload,
} from "@/lib/security/crypto";
import {
  sanitizeFileName,
  validateOfferBounds,
} from "@/lib/security/sanitize";
import { opfsClient } from "@/lib/storage/opfs-client";
import {
  assembleTransferBlob,
  clearChunksForTransfer,
  deleteTransferData,
  listTransferRecords,
  saveChunksBatch,
  saveTransferRecord,
  type PersistedTransferRecord,
} from "@/lib/storage/transfer-db";
import {
  decodeControlMessage,
  encodeControlMessage,
  type ControlMessage,
} from "@/lib/transfer/protocol";
import {
  buildPacketAad,
  countChunksInRanges,
  decodePacket,
  DEFAULT_CHUNK_SIZE,
  encodePacket,
  getMissingChunkIndices,
  getTransferTagString,
  HIGH_THROUGHPUT_CHUNK_SIZE,
  isChunkInRanges,
  mergeChunkIntoRanges,
  PACKET_FLAG_ENCRYPTED,
  PACKET_FLAG_SKIP_CRC,
  PacketType,
  type ChunkRange,
} from "@/lib/webrtc/packet";
import type { WebRtcPeerManager } from "@/lib/webrtc/peer-manager";

export type TransferStorageEngine = "opfs" | "idb";

export interface TransferItem extends PersistedTransferRecord {
  speedBps: number;
  etaSeconds: number | null;
  crcErrors: number;
  retransmits: number;
  hasFileHandle: boolean;
  storageEngine?: TransferStorageEngine;
  dtlsTurbo?: boolean;
  downloadUrl?: string;
}

export interface IncomingOfferPrompt {
  transferId: string;
  peerId: string;
  peerName: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  totalChunks: number;
  chunkSize: number;
  existingChunks: number;
}

interface SenderRuntime {
  running: boolean;
  paused: boolean;
  cancelled: boolean;
  queue: number[];
  retryQueue: number[];
  lastBytesMark: number;
  lastSpeedTime: number;
}

interface ReceiverRuntime {
  storageEngine: TransferStorageEngine | null;
  storageInitPromise: Promise<TransferStorageEngine> | null;
  pendingChunks: Array<{ chunkIndex: number; offset: number; data: ArrayBuffer }>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
  completing: boolean;
  lastBytesMark: number;
  lastSpeedTime: number;
  lastAckTime: number;
  lastMetaSaveTime: number;
}

export interface TransferEngineCallbacks {
  onTransfersChanged: (items: TransferItem[]) => void;
  onIncomingOffer: (offer: IncomingOfferPrompt | null) => void;
  onPacketActivity?: (event: {
    direction: "tx" | "rx";
    transferId: string;
    chunkIndex: number;
    totalChunks: number;
    bytes: number;
    crcOk: boolean;
  }) => void;
}

// Per-lane SCTP watermarks (4 lanes × 1.5 MB = 6 MB total window)
const LANE_HIGH_WATER_MARK = 1536 * 1024;
const LANE_LOW_WATER_MARK = 512 * 1024;
const SENDER_BATCH_CHUNKS = 8; // ~1.92 MB read-ahead block at 240 KB/chunk
const RECEIVER_FLUSH_CHUNKS = 8; // ~1.92 MB zero-copy worker batch
const RECEIVER_FLUSH_INTERVAL_MS = 150;
const ACK_INTERVAL_MS = 250;
const META_SAVE_INTERVAL_MS = 450;
const UI_EMIT_THROTTLE_MS = 100;

/**
 * Zero-clamp yield using MessageChannel (avoids 4ms-15.6ms setTimeout browser clamping).
 */
const yieldMacro = (() => {
  if (typeof MessageChannel === "undefined") {
    return () => new Promise<void>((r) => setTimeout(r, 0));
  }
  const channel = new MessageChannel();
  const waiters: Array<() => void> = [];
  channel.port1.onmessage = () => {
    const fn = waiters.shift();
    if (fn) fn();
  };
  return () =>
    new Promise<void>((resolve) => {
      waiters.push(resolve);
      channel.port2.postMessage(null);
    });
})();

export class TransferEngine {
  private peerManager: WebRtcPeerManager | null = null;
  private callbacks: TransferEngineCallbacks;
  private items = new Map<string, TransferItem>();
  private tagToTransferId = new Map<string, string>();
  private senderFiles = new Map<string, File>();
  private senderRuntimes = new Map<string, SenderRuntime>();
  private receiverRuntimes = new Map<string, ReceiverRuntime>();
  private pendingOffers: IncomingOfferPrompt[] = [];
  private autoAccept = false;
  private turboDtlsOnly = false;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEmitTime = 0;

  constructor(callbacks: TransferEngineCallbacks) {
    this.callbacks = callbacks;
  }

  attachPeerManager(pm: WebRtcPeerManager): void {
    this.peerManager = pm;
  }

  setAutoAccept(enabled: boolean): void {
    this.autoAccept = enabled;
  }

  setTurboDtlsOnly(enabled: boolean): void {
    this.turboDtlsOnly = enabled;
  }

  async hydrateFromDb(): Promise<void> {
    try {
      const records = await listTransferRecords();
      for (const rec of records) {
        let normalizedStatus = rec.status;
        if (
          normalizedStatus === "transferring" ||
          normalizedStatus === "waiting_acceptance" ||
          normalizedStatus === "assembling"
        ) {
          normalizedStatus = "disconnected";
        }

        const item: TransferItem = {
          ...rec,
          status: normalizedStatus,
          speedBps: 0,
          etaSeconds: null,
          crcErrors: 0,
          retransmits: 0,
          hasFileHandle: this.senderFiles.has(rec.transferId),
        };
        this.items.set(rec.transferId, item);
        this.tagToTransferId.set(
          getTransferTagString(rec.transferId),
          rec.transferId
        );

        if (normalizedStatus !== rec.status) {
          await saveTransferRecord(this.toPersisted(item));
        }
      }
      this.emitImmediate();
    } catch (err) {
      console.warn("IndexedDB hydration failed:", err);
    }
  }

  async sendFiles(peerId: string, peerName: string, files: File[]): Promise<void> {
    const dc = this.peerManager?.getDataChannel(peerId);
    if (!dc) {
      throw new Error("Peer DataChannel is not open yet. Wait for connection.");
    }

    const negotiatedChunkSize =
      this.peerManager?.getMaxChunkPayloadSize(peerId) ??
      HIGH_THROUGHPUT_CHUNK_SIZE;

    for (const file of files) {
      const transferId = crypto.randomUUID();
      const chunkSize =
        file.size <= DEFAULT_CHUNK_SIZE ? DEFAULT_CHUNK_SIZE : negotiatedChunkSize;
      const totalChunks = file.size === 0 ? 0 : Math.ceil(file.size / chunkSize);

      const item: TransferItem = {
        transferId,
        direction: "send",
        peerId,
        peerName,
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type || "application/octet-stream",
        lastModified: file.lastModified || Date.now(),
        chunkSize,
        totalChunks,
        receivedRanges: [],
        receivedCount: 0,
        status: "waiting_acceptance",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        speedBps: 0,
        etaSeconds: null,
        crcErrors: 0,
        retransmits: 0,
        hasFileHandle: true,
        dtlsTurbo: this.turboDtlsOnly,
      };

      this.senderFiles.set(transferId, file);
      this.items.set(transferId, item);
      this.tagToTransferId.set(getTransferTagString(transferId), transferId);
      await saveTransferRecord(this.toPersisted(item));
      this.emitImmediate();

      this.sendControl(peerId, {
        kind: "TRANSFER_OFFER",
        transferId,
        fileName: item.fileName,
        fileSize: item.fileSize,
        mimeType: item.mimeType,
        lastModified: item.lastModified,
        chunkSize: item.chunkSize,
        totalChunks: item.totalChunks,
        dtlsTurbo: this.turboDtlsOnly,
      });
    }
    this.syncActiveTransferFlag();
  }

  async reattachSenderFile(transferId: string, file: File): Promise<void> {
    const item = this.items.get(transferId);
    if (!item || item.direction !== "send") return;

    if (file.size !== item.fileSize) {
      throw new Error(
        `Selected file size (${file.size} bytes) does not match original transfer (${item.fileSize} bytes).`
      );
    }

    this.senderFiles.set(transferId, file);
    item.hasFileHandle = true;
    item.error = undefined;
    item.status = "waiting_acceptance";
    await saveTransferRecord(this.toPersisted(item));
    this.emitImmediate();

    this.sendControl(item.peerId, {
      kind: "TRANSFER_OFFER",
      transferId: item.transferId,
      fileName: item.fileName,
      fileSize: item.fileSize,
      mimeType: item.mimeType,
      lastModified: item.lastModified,
      chunkSize: item.chunkSize,
      totalChunks: item.totalChunks,
      dtlsTurbo: item.dtlsTurbo,
    });
  }

  async acceptIncomingOffer(transferId: string): Promise<void> {
    this.pendingOffers = this.pendingOffers.filter(
      (o) => o.transferId !== transferId
    );
    this.emitTopOffer();

    const item = this.items.get(transferId);
    if (!item) return;

    await this.ensureReceiverStorageReady(item);
    item.status = "transferring";
    await saveTransferRecord(this.toPersisted(item));
    this.emitImmediate();
    this.syncActiveTransferFlag();

    this.sendControl(item.peerId, {
      kind: "TRANSFER_ACCEPT",
      transferId,
      receivedRanges: item.receivedRanges,
    });
  }

  async declineIncomingOffer(transferId: string): Promise<void> {
    this.pendingOffers = this.pendingOffers.filter(
      (o) => o.transferId !== transferId
    );
    this.emitTopOffer();

    const item = this.items.get(transferId);
    if (!item) return;

    this.sendControl(item.peerId, {
      kind: "TRANSFER_DECLINE",
      transferId,
      reason: "Declined by recipient",
    });

    item.status = "cancelled";
    await saveTransferRecord(this.toPersisted(item));
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  async pauseTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;

    if (item.direction === "send") {
      const rt = this.senderRuntimes.get(transferId);
      if (rt) rt.paused = true;
    } else {
      await this.flushReceiverBatch(transferId, true);
    }

    item.status = "paused";
    item.speedBps = 0;
    item.etaSeconds = null;
    await saveTransferRecord(this.toPersisted(item));
    this.sendControl(item.peerId, { kind: "TRANSFER_PAUSE", transferId });
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  async resumeTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;

    if (!this.peerManager?.getDataChannel(item.peerId)) {
      this.peerManager?.connectToPeer(item.peerId);
      item.status = "disconnected";
      this.emitImmediate();
      return;
    }

    if (item.direction === "receive") {
      await this.ensureReceiverStorageReady(item);
      item.status = "transferring";
      await saveTransferRecord(this.toPersisted(item));
      this.sendControl(item.peerId, {
        kind: "RESUME_SYNC",
        transferId,
        receivedRanges: item.receivedRanges,
      });
    } else {
      if (!this.senderFiles.has(transferId)) {
        item.error = "Re-select the file to resume after page reload.";
        this.emitImmediate();
        return;
      }
      item.status = "transferring";
      await saveTransferRecord(this.toPersisted(item));
      this.sendControl(item.peerId, {
        kind: "TRANSFER_OFFER",
        transferId: item.transferId,
        fileName: item.fileName,
        fileSize: item.fileSize,
        mimeType: item.mimeType,
        lastModified: item.lastModified,
        chunkSize: item.chunkSize,
        totalChunks: item.totalChunks,
        dtlsTurbo: item.dtlsTurbo,
      });
    }

    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  async cancelTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;

    if (item.direction === "send") {
      const rt = this.senderRuntimes.get(transferId);
      if (rt) {
        rt.cancelled = true;
        rt.paused = true;
      }
      this.senderFiles.delete(transferId);
    } else {
      const rt = this.receiverRuntimes.get(transferId);
      if (rt?.flushTimer) clearTimeout(rt.flushTimer);
      this.receiverRuntimes.delete(transferId);
      await opfsClient.remove(transferId);
      await clearChunksForTransfer(transferId).catch(() => undefined);
    }

    this.pendingOffers = this.pendingOffers.filter(
      (o) => o.transferId !== transferId
    );
    this.emitTopOffer();

    this.sendControl(item.peerId, { kind: "TRANSFER_CANCEL", transferId });
    item.status = "cancelled";
    item.speedBps = 0;
    item.etaSeconds = null;
    await saveTransferRecord(this.toPersisted(item));
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  async removeTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (item?.downloadUrl) {
      URL.revokeObjectURL(item.downloadUrl);
    }
    this.senderFiles.delete(transferId);
    this.senderRuntimes.delete(transferId);
    const rx = this.receiverRuntimes.get(transferId);
    if (rx?.flushTimer) clearTimeout(rx.flushTimer);
    this.receiverRuntimes.delete(transferId);
    this.items.delete(transferId);
    await opfsClient.remove(transferId);
    await deleteTransferData(transferId).catch(() => undefined);
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  onDataChannelOpen(remotePeerId: string): void {
    for (const item of this.items.values()) {
      if (item.peerId !== remotePeerId) continue;

      if (item.direction === "receive" && item.status === "disconnected") {
        void this.ensureReceiverStorageReady(item).then(() => {
          item.status = "transferring";
          item.error = undefined;
          void saveTransferRecord(this.toPersisted(item));
          this.sendControl(remotePeerId, {
            kind: "RESUME_SYNC",
            transferId: item.transferId,
            receivedRanges: item.receivedRanges,
          });
          this.emitImmediate();
        });
      } else if (
        item.direction === "send" &&
        (item.status === "disconnected" || item.status === "waiting_acceptance") &&
        this.senderFiles.has(item.transferId)
      ) {
        this.sendControl(remotePeerId, {
          kind: "TRANSFER_OFFER",
          transferId: item.transferId,
          fileName: item.fileName,
          fileSize: item.fileSize,
          mimeType: item.mimeType,
          lastModified: item.lastModified,
          chunkSize: item.chunkSize,
          totalChunks: item.totalChunks,
          dtlsTurbo: item.dtlsTurbo,
        });
      }
    }
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  onDataChannelClose(remotePeerId: string): void {
    for (const item of this.items.values()) {
      if (item.peerId !== remotePeerId) continue;

      if (
        item.status === "transferring" ||
        item.status === "waiting_acceptance"
      ) {
        if (item.direction === "send") {
          const rt = this.senderRuntimes.get(item.transferId);
          if (rt) rt.paused = true;
        } else {
          void this.flushReceiverBatch(item.transferId, true);
        }
        item.status = "disconnected";
        item.speedBps = 0;
        item.etaSeconds = null;
        void saveTransferRecord(this.toPersisted(item));
      }
    }
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  handleControlMessage(remotePeerId: string, raw: string): void {
    void this.processControlMessage(remotePeerId, raw);
  }

  private async processControlMessage(
    remotePeerId: string,
    raw: string
  ): Promise<void> {
    let jsonText = raw;
    const peerCrypto = this.peerManager?.getPeerCrypto(remotePeerId);

    try {
      const maybeEnvelope = JSON.parse(raw) as { enc?: number; b64?: string };
      if (
        maybeEnvelope &&
        maybeEnvelope.enc === 1 &&
        typeof maybeEnvelope.b64 === "string"
      ) {
        if (!peerCrypto?.aesKey) return;
        const bin = Uint8Array.from(atob(maybeEnvelope.b64), (c) =>
          c.charCodeAt(0)
        );
        const aad = new TextEncoder().encode("lanpulse-ctrl-v1");
        const plain = await decryptPacketPayload(peerCrypto.aesKey, bin, aad);
        jsonText = new TextDecoder().decode(plain);
      } else if (peerCrypto?.aesKey && !this.turboDtlsOnly) {
        return;
      }
    } catch {
      return;
    }

    const msg = decodeControlMessage(jsonText);
    if (!msg) return;

    switch (msg.kind) {
      case "TRANSFER_OFFER":
        void this.onTransferOffer(remotePeerId, msg);
        break;
      case "TRANSFER_ACCEPT":
        void this.onTransferAcceptOrResume(msg.transferId, msg.receivedRanges);
        break;
      case "RESUME_SYNC":
        void this.onTransferAcceptOrResume(msg.transferId, msg.receivedRanges);
        break;
      case "TRANSFER_DECLINE":
        void this.onTransferDecline(msg.transferId, msg.reason);
        break;
      case "TRANSFER_PAUSE":
        void this.onRemotePause(msg.transferId);
        break;
      case "TRANSFER_CANCEL":
        void this.onRemoteCancel(msg.transferId);
        break;
      case "CHUNK_ACK":
        this.onChunkAck(msg.transferId, msg.receivedRanges, msg.crcErrors);
        break;
      case "CHUNK_RETRY":
        this.onChunkRetry(msg.transferId, msg.chunkIndex);
        break;
      case "TRANSFER_COMPLETE":
        void this.onRemoteComplete(msg.transferId);
        break;
    }
  }

  handleBinaryPacket(remotePeerId: string, buffer: ArrayBuffer): void {
    void this.processBinaryPacket(remotePeerId, buffer);
  }

  private async processBinaryPacket(
    remotePeerId: string,
    buffer: ArrayBuffer
  ): Promise<void> {
    const decoded = decodePacket(buffer);
    if (!decoded) return;

    const transferId = this.tagToTransferId.get(decoded.transferTag);
    if (!transferId) return;

    const item = this.items.get(transferId);
    if (!item || item.direction !== "receive" || item.peerId !== remotePeerId) {
      return;
    }
    if (
      item.status === "paused" ||
      item.status === "cancelled" ||
      item.status === "completed"
    ) {
      return;
    }

    if (!decoded.crcValid) {
      item.crcErrors += 1;
      this.callbacks.onPacketActivity?.({
        direction: "rx",
        transferId,
        chunkIndex: decoded.chunkIndex,
        totalChunks: item.totalChunks,
        bytes: decoded.payload.byteLength,
        crcOk: false,
      });
      this.sendControl(remotePeerId, {
        kind: "CHUNK_RETRY",
        transferId,
        chunkIndex: decoded.chunkIndex,
      });
      this.scheduleEmit();
      return;
    }

    const peerCrypto = this.peerManager?.getPeerCrypto(remotePeerId);
    const isEncryptedFlag = (decoded.flags & PACKET_FLAG_ENCRYPTED) !== 0;
    const allowUnencryptedTurbo =
      this.turboDtlsOnly && item.dtlsTurbo === true;

    if (peerCrypto?.aesKey && !isEncryptedFlag && !allowUnencryptedTurbo) {
      return;
    }

    let plainPayload = decoded.payload;
    if (isEncryptedFlag) {
      if (!peerCrypto?.aesKey) return;
      try {
        const aad = buildPacketAad(transferId, decoded.chunkIndex, decoded.type);
        plainPayload = await decryptPacketPayload(
          peerCrypto.aesKey,
          decoded.payload,
          aad
        );
      } catch {
        item.crcErrors += 1;
        this.callbacks.onPacketActivity?.({
          direction: "rx",
          transferId,
          chunkIndex: decoded.chunkIndex,
          totalChunks: item.totalChunks,
          bytes: decoded.payload.byteLength,
          crcOk: false,
        });
        this.sendControl(remotePeerId, {
          kind: "CHUNK_RETRY",
          transferId,
          chunkIndex: decoded.chunkIndex,
        });
        this.scheduleEmit();
        return;
      }
    }

    if (decoded.type === PacketType.EOF && item.totalChunks === 0) {
      void this.finalizeReceive(transferId);
      return;
    }

    if (decoded.chunkIndex >= item.totalChunks) return;
    if (plainPayload.byteLength > item.chunkSize) return;

    const rt = this.getOrCreateReceiverRuntime(transferId);
    await this.ensureReceiverStorageReady(item);

    if (!isChunkInRanges(decoded.chunkIndex, item.receivedRanges)) {
      const payloadCopy = plainPayload.slice().buffer;
      item.receivedRanges = mergeChunkIntoRanges(
        item.receivedRanges,
        decoded.chunkIndex
      );
      item.receivedCount = countChunksInRanges(item.receivedRanges);
      item.status = "transferring";

      rt.pendingChunks.push({
        chunkIndex: decoded.chunkIndex,
        offset: decoded.chunkIndex * item.chunkSize,
        data: payloadCopy,
      });

      this.updateReceiverSpeed(item, rt);

      this.callbacks.onPacketActivity?.({
        direction: "rx",
        transferId,
        chunkIndex: decoded.chunkIndex,
        totalChunks: item.totalChunks,
        bytes: payloadCopy.byteLength,
        crcOk: true,
      });

      if (rt.pendingChunks.length >= RECEIVER_FLUSH_CHUNKS) {
        void this.flushReceiverBatch(transferId, false);
      } else if (!rt.flushTimer) {
        rt.flushTimer = setTimeout(() => {
          rt.flushTimer = null;
          void this.flushReceiverBatch(transferId, false);
        }, RECEIVER_FLUSH_INTERVAL_MS);
      }

      const now = Date.now();
      if (now - rt.lastAckTime >= ACK_INTERVAL_MS) {
        rt.lastAckTime = now;
        this.sendControl(item.peerId, {
          kind: "CHUNK_ACK",
          transferId,
          receivedRanges: item.receivedRanges,
          crcErrors: item.crcErrors,
        });
      }

      if (item.receivedCount >= item.totalChunks) {
        void this.finalizeReceive(transferId);
      } else {
        this.scheduleEmit();
      }
    }
  }

  private async onTransferOffer(
    remotePeerId: string,
    msg: Extract<ControlMessage, { kind: "TRANSFER_OFFER" }>
  ): Promise<void> {
    const lockedId = this.peerManager?.getLockedPeerId();
    if (lockedId && lockedId !== remotePeerId) {
      this.sendControl(remotePeerId, {
        kind: "TRANSFER_DECLINE",
        transferId: msg.transferId,
        reason: "Device is locked to another peer.",
      });
      return;
    }

    if (
      !validateOfferBounds({
        fileSize: msg.fileSize,
        chunkSize: msg.chunkSize,
        totalChunks: msg.totalChunks,
      })
    ) {
      this.sendControl(remotePeerId, {
        kind: "TRANSFER_DECLINE",
        transferId: msg.transferId,
        reason: "Invalid file offer parameters.",
      });
      return;
    }

    const safeFileName = sanitizeFileName(msg.fileName);
    const peerInfo = this.peerManager?.getPeerInfo(remotePeerId);
    const peerName = peerInfo?.deviceName ?? `Peer ${remotePeerId.slice(0, 6)}`;
    const existing = this.items.get(msg.transferId);

    if (existing) {
      existing.peerId = remotePeerId;
      existing.peerName = peerName;
      existing.dtlsTurbo = Boolean(msg.dtlsTurbo && this.turboDtlsOnly);
      if (existing.status === "completed") {
        this.sendControl(remotePeerId, {
          kind: "TRANSFER_COMPLETE",
          transferId: msg.transferId,
        });
        return;
      }
      if (
        existing.status === "disconnected" ||
        existing.status === "transferring"
      ) {
        await this.ensureReceiverStorageReady(existing);
        existing.status = "transferring";
        await saveTransferRecord(this.toPersisted(existing));
        this.sendControl(remotePeerId, {
          kind: "TRANSFER_ACCEPT",
          transferId: msg.transferId,
          receivedRanges: existing.receivedRanges,
        });
        this.emitImmediate();
        return;
      }
    }

    const item: TransferItem = existing ?? {
      transferId: msg.transferId,
      direction: "receive",
      peerId: remotePeerId,
      peerName,
      fileName: safeFileName,
      fileSize: msg.fileSize,
      mimeType: msg.mimeType || "application/octet-stream",
      lastModified: msg.lastModified,
      chunkSize: msg.chunkSize,
      totalChunks: msg.totalChunks,
      receivedRanges: [],
      receivedCount: 0,
      status: "waiting_acceptance",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      speedBps: 0,
      etaSeconds: null,
      crcErrors: 0,
      retransmits: 0,
      hasFileHandle: false,
      dtlsTurbo: Boolean(msg.dtlsTurbo && this.turboDtlsOnly),
    };

    this.items.set(msg.transferId, item);
    this.tagToTransferId.set(getTransferTagString(msg.transferId), msg.transferId);
    await saveTransferRecord(this.toPersisted(item));

    if (this.autoAccept) {
      await this.acceptIncomingOffer(msg.transferId);
      return;
    }

    const alreadyPrompted = this.pendingOffers.some(
      (o) => o.transferId === msg.transferId
    );
    if (!alreadyPrompted) {
      this.pendingOffers.push({
        transferId: msg.transferId,
        peerId: remotePeerId,
        peerName,
        fileName: safeFileName,
        fileSize: msg.fileSize,
        mimeType: msg.mimeType,
        totalChunks: msg.totalChunks,
        chunkSize: msg.chunkSize,
        existingChunks: item.receivedCount,
      });
      this.emitTopOffer();
    }
    this.emitImmediate();
  }

  private async onTransferAcceptOrResume(
    transferId: string,
    receivedRanges: ChunkRange[]
  ): Promise<void> {
    const item = this.items.get(transferId);
    if (!item || item.direction !== "send") return;

    item.receivedRanges = receivedRanges;
    item.receivedCount = countChunksInRanges(receivedRanges);
    item.error = undefined;

    if (item.totalChunks > 0 && item.receivedCount >= item.totalChunks) {
      item.status = "completed";
      await saveTransferRecord(this.toPersisted(item));
      this.emitImmediate();
      return;
    }

    const file = this.senderFiles.get(transferId);
    if (!file) {
      item.status = "paused";
      item.error = "Re-select the file to resume sending.";
      await saveTransferRecord(this.toPersisted(item));
      this.emitImmediate();
      return;
    }

    item.status = "transferring";
    await saveTransferRecord(this.toPersisted(item));

    const missing = getMissingChunkIndices(item.totalChunks, receivedRanges);
    const existingRt = this.senderRuntimes.get(transferId);
    if (existingRt?.running && !existingRt.paused && !existingRt.cancelled) {
      return;
    }
    const rt: SenderRuntime = existingRt ?? {
      running: false,
      paused: false,
      cancelled: false,
      queue: missing,
      retryQueue: [],
      lastBytesMark: item.receivedCount * item.chunkSize,
      lastSpeedTime: Date.now(),
    };

    rt.paused = false;
    rt.cancelled = false;
    rt.queue = missing;
    this.senderRuntimes.set(transferId, rt);

    this.emitImmediate();
    this.syncActiveTransferFlag();

    if (!rt.running) {
      void this.pumpSender(transferId);
    }
  }

  private isContiguous(indices: number[]): boolean {
    for (let i = 1; i < indices.length; i++) {
      if (indices[i] !== indices[i - 1] + 1) return false;
    }
    return true;
  }

  private pickLightestLane(channels: RTCDataChannel[]): RTCDataChannel | null {
    let best: RTCDataChannel | null = null;
    let lowest = Infinity;
    for (const ch of channels) {
      if (ch.readyState !== "open") continue;
      if (ch.bufferedAmount < lowest) {
        lowest = ch.bufferedAmount;
        best = ch;
      }
    }
    return best;
  }

  private async pumpSender(transferId: string): Promise<void> {
    const rt = this.senderRuntimes.get(transferId);
    const item = this.items.get(transferId);
    const file = this.senderFiles.get(transferId);
    if (!rt || !item || !file) return;

    rt.running = true;
    rt.lastSpeedTime = Date.now();
    rt.lastBytesMark = item.receivedCount * item.chunkSize;
    let sliceStartMs = performance.now();

    try {
      if (item.totalChunks === 0) {
        const dc = this.peerManager?.getDataChannel(item.peerId);
        if (dc) {
          const peerCrypto = this.peerManager?.getPeerCrypto(item.peerId);
          const encryptActive =
            Boolean(peerCrypto?.aesKey) && !item.dtlsTurbo;
          let payload = new Uint8Array(0);
          let flags = 0;
          if (encryptActive && peerCrypto?.aesKey) {
            payload = await encryptPacketPayload(
              peerCrypto.aesKey,
              payload,
              buildPacketAad(transferId, 0, PacketType.EOF)
            );
            flags = PACKET_FLAG_ENCRYPTED | PACKET_FLAG_SKIP_CRC;
          } else if (item.dtlsTurbo) {
            flags = PACKET_FLAG_SKIP_CRC;
          }
          const eofPacket = encodePacket({
            type: PacketType.EOF,
            transferId,
            chunkIndex: 0,
            payload,
            flags,
          });
          dc.send(eofPacket);
        }
        return;
      }

      while (!rt.paused && !rt.cancelled) {
        // Pop batch of up to SENDER_BATCH_CHUNKS (prioritizing retries)
        const batchIndices: number[] = [];
        while (
          batchIndices.length < SENDER_BATCH_CHUNKS &&
          (rt.retryQueue.length > 0 || rt.queue.length > 0)
        ) {
          const idx =
            rt.retryQueue.length > 0 ? rt.retryQueue.shift()! : rt.queue.shift()!;
          batchIndices.push(idx);
        }
        if (batchIndices.length === 0) break;

        let lanes = this.peerManager?.getBulkChannels(item.peerId) ?? [];
        if (lanes.length === 0) {
          rt.queue.unshift(...batchIndices);
          rt.paused = true;
          break;
        }

        // Wait if every bulk lane exceeds LANE_HIGH_WATER_MARK
        let lightest = this.pickLightestLane(lanes);
        if (lightest && lightest.bufferedAmount > LANE_HIGH_WATER_MARK) {
          await this.waitForAnyLaneDrain(lanes, rt);
          if (rt.paused || rt.cancelled) {
            rt.queue.unshift(...batchIndices);
            break;
          }
        }

        // Read-ahead optimization: single File.slice() for contiguous chunks
        let rawSlices: Uint8Array[];
        if (batchIndices.length > 1 && this.isContiguous(batchIndices)) {
          const blockStart = batchIndices[0] * item.chunkSize;
          const lastIdx = batchIndices[batchIndices.length - 1];
          const blockEnd = Math.min(
            (lastIdx + 1) * item.chunkSize,
            file.size
          );
          const blockBuf = await file.slice(blockStart, blockEnd).arrayBuffer();
          const blockView = new Uint8Array(blockBuf);
          rawSlices = batchIndices.map((idx) => {
            const relStart = (idx - batchIndices[0]) * item.chunkSize;
            const relEnd = Math.min(
              relStart + item.chunkSize,
              blockView.byteLength
            );
            return blockView.subarray(relStart, relEnd);
          });
        } else {
          rawSlices = await Promise.all(
            batchIndices.map(async (idx) => {
              const s = idx * item.chunkSize;
              const e = Math.min(s + item.chunkSize, file.size);
              return new Uint8Array(await file.slice(s, e).arrayBuffer());
            })
          );
        }

        const peerCrypto = this.peerManager?.getPeerCrypto(item.peerId);
        const useAppAes = Boolean(peerCrypto?.aesKey) && !item.dtlsTurbo;

        // Parallel AES-256-GCM encryption + binary packet framing
        const framedPackets = await Promise.all(
          batchIndices.map(async (chunkIdx, i) => {
            const rawSlice = rawSlices[i];
            let wirePayload = rawSlice;
            let flags = 0;

            if (useAppAes && peerCrypto?.aesKey) {
              wirePayload = await encryptPacketPayload(
                peerCrypto.aesKey,
                rawSlice,
                buildPacketAad(transferId, chunkIdx, PacketType.CHUNK)
              );
              flags = PACKET_FLAG_ENCRYPTED | PACKET_FLAG_SKIP_CRC;
            } else if (item.dtlsTurbo) {
              flags = PACKET_FLAG_SKIP_CRC;
            }

            return {
              chunkIdx,
              rawBytes: rawSlice.byteLength,
              packet: encodePacket({
                type: PacketType.CHUNK,
                transferId,
                chunkIndex: chunkIdx,
                payload: wirePayload,
                flags,
              }),
            };
          })
        );

        // Stripe batch across the lightest open bulk DataChannel lanes
        for (let i = 0; i < framedPackets.length; i++) {
          if (rt.paused || rt.cancelled) {
            const remaining = framedPackets.slice(i).map((f) => f.chunkIdx);
            rt.queue.unshift(...remaining);
            break;
          }

          lanes = this.peerManager?.getBulkChannels(item.peerId) ?? [];
          lightest = this.pickLightestLane(lanes);
          if (!lightest) {
            const remaining = framedPackets.slice(i).map((f) => f.chunkIdx);
            rt.queue.unshift(...remaining);
            rt.paused = true;
            break;
          }

          if (lightest.bufferedAmount > LANE_HIGH_WATER_MARK) {
            await this.waitForAnyLaneDrain(lanes, rt);
            lightest = this.pickLightestLane(
              this.peerManager?.getBulkChannels(item.peerId) ?? []
            );
            if (!lightest || rt.paused || rt.cancelled) {
              const remaining = framedPackets.slice(i).map((f) => f.chunkIdx);
              rt.queue.unshift(...remaining);
              break;
            }
          }

          const itemPkt = framedPackets[i];
          lightest.send(itemPkt.packet);

          this.callbacks.onPacketActivity?.({
            direction: "tx",
            transferId,
            chunkIndex: itemPkt.chunkIdx,
            totalChunks: item.totalChunks,
            bytes: itemPkt.rawBytes,
            crcOk: true,
          });
        }

        // Zero-clamp MessageChannel yield only when budget > 8ms
        if (performance.now() - sliceStartMs >= 8) {
          await yieldMacro();
          sliceStartMs = performance.now();
        }
      }
    } catch (err) {
      item.status = "disconnected";
      item.error = err instanceof Error ? err.message : "Transfer interrupted";
      await saveTransferRecord(this.toPersisted(item));
    } finally {
      rt.running = false;
      this.emitImmediate();
      this.syncActiveTransferFlag();
    }
  }

  private waitForAnyLaneDrain(
    lanes: RTCDataChannel[],
    rt: SenderRuntime
  ): Promise<void> {
    return new Promise((resolve) => {
      const anyBelow = lanes.some(
        (ch) =>
          ch.readyState === "open" && ch.bufferedAmount <= LANE_LOW_WATER_MARK
      );
      if (anyBelow || rt.paused || rt.cancelled) {
        resolve();
        return;
      }

      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        for (const ch of lanes) {
          ch.removeEventListener("bufferedamountlow", onLow);
          ch.removeEventListener("close", onCheck);
        }
        clearInterval(guard);
        resolve();
      };

      const onLow = () => cleanup();
      const onCheck = () => {
        const allClosed = lanes.every((ch) => ch.readyState !== "open");
        if (allClosed || rt.paused || rt.cancelled) cleanup();
      };

      for (const ch of lanes) {
        ch.bufferedAmountLowThreshold = LANE_LOW_WATER_MARK;
        ch.addEventListener("bufferedamountlow", onLow);
        ch.addEventListener("close", onCheck);
      }

      const guard = setInterval(() => {
        if (
          rt.paused ||
          rt.cancelled ||
          lanes.every((ch) => ch.readyState !== "open") ||
          lanes.some(
            (ch) =>
              ch.readyState === "open" &&
              ch.bufferedAmount <= LANE_LOW_WATER_MARK
          )
        ) {
          cleanup();
        }
      }, 60);
    });
  }

  private onChunkAck(
    transferId: string,
    receivedRanges: ChunkRange[],
    crcErrors?: number
  ): void {
    const item = this.items.get(transferId);
    if (!item || item.direction !== "send") return;

    item.receivedRanges = receivedRanges;
    item.receivedCount = countChunksInRanges(receivedRanges);
    if (typeof crcErrors === "number") {
      item.crcErrors = crcErrors;
    }

    const rt = this.senderRuntimes.get(transferId);
    if (rt) {
      const now = Date.now();
      const elapsedSec = (now - rt.lastSpeedTime) / 1000;
      if (elapsedSec >= 0.25) {
        const bytesNow = Math.min(
          item.receivedCount * item.chunkSize,
          item.fileSize
        );
        const delta = Math.max(0, bytesNow - rt.lastBytesMark);
        const instantSpeed = delta / elapsedSec;
        item.speedBps =
          item.speedBps === 0
            ? instantSpeed
            : item.speedBps * 0.55 + instantSpeed * 0.45;
        const remainingBytes = Math.max(0, item.fileSize - bytesNow);
        item.etaSeconds = item.speedBps > 0 ? remainingBytes / item.speedBps : null;
        rt.lastBytesMark = bytesNow;
        rt.lastSpeedTime = now;
      }
    }

    void saveTransferRecord(this.toPersisted(item));
    this.scheduleEmit();
  }

  private onChunkRetry(transferId: string, chunkIndex: number): void {
    const item = this.items.get(transferId);
    const rt = this.senderRuntimes.get(transferId);
    if (!item || !rt) return;

    item.retransmits += 1;
    rt.retryQueue.unshift(chunkIndex);
    if (!rt.running && !rt.paused && !rt.cancelled) {
      void this.pumpSender(transferId);
    }
    this.scheduleEmit();
  }

  private async onRemoteComplete(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;

    item.receivedRanges =
      item.totalChunks > 0 ? [[0, item.totalChunks - 1]] : [];
    item.receivedCount = item.totalChunks;
    item.status = "completed";
    item.speedBps = 0;
    item.etaSeconds = 0;
    const rt = this.senderRuntimes.get(transferId);
    if (rt) rt.paused = true;
    await saveTransferRecord(this.toPersisted(item));
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  private async onTransferDecline(
    transferId: string,
    reason?: string
  ): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;
    item.status = "cancelled";
    item.error = reason || "Declined by recipient";
    this.senderFiles.delete(transferId);
    await saveTransferRecord(this.toPersisted(item));
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  private async onRemotePause(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;
    if (item.direction === "send") {
      const rt = this.senderRuntimes.get(transferId);
      if (rt) rt.paused = true;
    } else {
      await this.flushReceiverBatch(transferId, true);
    }
    item.status = "paused";
    item.speedBps = 0;
    item.etaSeconds = null;
    await saveTransferRecord(this.toPersisted(item));
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  private async onRemoteCancel(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;
    if (item.direction === "send") {
      const rt = this.senderRuntimes.get(transferId);
      if (rt) {
        rt.cancelled = true;
        rt.paused = true;
      }
      this.senderFiles.delete(transferId);
    } else {
      await opfsClient.remove(transferId);
      await clearChunksForTransfer(transferId).catch(() => undefined);
    }
    this.pendingOffers = this.pendingOffers.filter(
      (o) => o.transferId !== transferId
    );
    this.emitTopOffer();

    item.status = "cancelled";
    item.speedBps = 0;
    await saveTransferRecord(this.toPersisted(item));
    this.emitImmediate();
    this.syncActiveTransferFlag();
  }

  private getOrCreateReceiverRuntime(transferId: string): ReceiverRuntime {
    let rt = this.receiverRuntimes.get(transferId);
    if (!rt) {
      rt = {
        storageEngine: null,
        storageInitPromise: null,
        pendingChunks: [],
        flushTimer: null,
        flushing: false,
        completing: false,
        lastBytesMark: 0,
        lastSpeedTime: Date.now(),
        lastAckTime: 0,
        lastMetaSaveTime: 0,
      };
      this.receiverRuntimes.set(transferId, rt);
    }
    return rt;
  }

  private async ensureReceiverStorageReady(
    item: TransferItem
  ): Promise<TransferStorageEngine> {
    const rt = this.getOrCreateReceiverRuntime(item.transferId);
    if (rt.storageEngine) return rt.storageEngine;
    if (!rt.storageInitPromise) {
      rt.storageInitPromise = (async () => {
        const useOpfs = await opfsClient.open(
          item.transferId,
          item.fileSize,
          item.receivedCount > 0
        );
        const engine: TransferStorageEngine = useOpfs ? "opfs" : "idb";
        rt.storageEngine = engine;
        item.storageEngine = engine;
        return engine;
      })();
    }
    return rt.storageInitPromise;
  }

  private updateReceiverSpeed(item: TransferItem, rt: ReceiverRuntime): void {
    const now = Date.now();
    const elapsedSec = (now - rt.lastSpeedTime) / 1000;
    if (elapsedSec >= 0.25) {
      const bytesNow = Math.min(
        item.receivedCount * item.chunkSize,
        item.fileSize
      );
      const delta = Math.max(0, bytesNow - rt.lastBytesMark);
      const instant = delta / elapsedSec;
      item.speedBps =
        item.speedBps === 0 ? instant : item.speedBps * 0.55 + instant * 0.45;
      const remaining = Math.max(0, item.fileSize - bytesNow);
      item.etaSeconds = item.speedBps > 0 ? remaining / item.speedBps : null;
      rt.lastBytesMark = bytesNow;
      rt.lastSpeedTime = now;
    }
  }

  private async flushReceiverBatch(
    transferId: string,
    forceMetaSave: boolean
  ): Promise<void> {
    const rt = this.receiverRuntimes.get(transferId);
    const item = this.items.get(transferId);
    if (!rt || !item || rt.flushing) return;
    if (rt.pendingChunks.length === 0) return;

    rt.flushing = true;
    const batch = rt.pendingChunks.splice(0);
    try {
      const engine = await this.ensureReceiverStorageReady(item);
      if (engine === "opfs") {
        await opfsClient.writeBatch(
          transferId,
          batch.map((c) => ({ offset: c.offset, data: c.data }))
        );
        const now = Date.now();
        if (forceMetaSave || now - rt.lastMetaSaveTime >= META_SAVE_INTERVAL_MS) {
          rt.lastMetaSaveTime = now;
          await saveTransferRecord(this.toPersisted(item));
        }
      } else {
        await saveChunksBatch(
          transferId,
          batch.map((c) => ({ chunkIndex: c.chunkIndex, data: c.data })),
          item.receivedRanges,
          item.status
        );
      }
    } catch (err) {
      item.error =
        err instanceof Error ? err.message : "Failed saving chunks locally";
    } finally {
      rt.flushing = false;
      if (rt.pendingChunks.length > 0 && !rt.completing) {
        void this.flushReceiverBatch(transferId, forceMetaSave);
      }
    }
  }

  private async finalizeReceive(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    const rt = this.getOrCreateReceiverRuntime(transferId);
    if (!item || rt.completing) return;

    rt.completing = true;
    if (rt.flushTimer) {
      clearTimeout(rt.flushTimer);
      rt.flushTimer = null;
    }

    while (rt.flushing) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const engine = await this.ensureReceiverStorageReady(item);
    if (rt.pendingChunks.length > 0) {
      const remainder = rt.pendingChunks.splice(0);
      if (engine === "opfs") {
        await opfsClient.writeBatch(
          transferId,
          remainder.map((c) => ({ offset: c.offset, data: c.data }))
        );
      } else {
        await saveChunksBatch(
          transferId,
          remainder.map((c) => ({ chunkIndex: c.chunkIndex, data: c.data })),
          item.receivedRanges,
          "assembling"
        );
      }
    }

    item.status = "assembling";
    this.emitImmediate();

    try {
      const lowerMime = (item.mimeType || "").toLowerCase();
      const isActiveScriptMime =
        lowerMime.includes("html") ||
        lowerMime.includes("svg") ||
        lowerMime.includes("javascript") ||
        lowerMime.includes("ecmascript");
      const safeBlobMime = isActiveScriptMime
        ? "application/octet-stream"
        : item.mimeType || "application/octet-stream";

      let blob: Blob;
      if (engine === "opfs") {
        const diskFile = await opfsClient.finalizeGetFile(
          transferId,
          item.fileSize
        );
        // Slice wrapper assigns safe MIME with zero RAM copy
        blob = diskFile.slice(0, diskFile.size, safeBlobMime);
      } else {
        blob = await assembleTransferBlob(
          transferId,
          item.totalChunks,
          safeBlobMime
        );
        await clearChunksForTransfer(transferId).catch(() => undefined);
      }

      const url = URL.createObjectURL(blob);
      item.downloadUrl = url;
      item.status = "completed";
      item.speedBps = 0;
      item.etaSeconds = 0;
      await saveTransferRecord(this.toPersisted(item));

      this.sendControl(item.peerId, {
        kind: "TRANSFER_COMPLETE",
        transferId,
      });
      this.triggerBrowserDownload(url, sanitizeFileName(item.fileName));
    } catch (err) {
      item.status = "failed";
      item.error =
        err instanceof Error ? err.message : "Failed assembling file";
      await saveTransferRecord(this.toPersisted(item));
    } finally {
      this.receiverRuntimes.delete(transferId);
      this.emitImmediate();
      this.syncActiveTransferFlag();
    }
  }

  triggerBrowserDownload(url: string, fileName: string): void {
    if (typeof document === "undefined") return;
    const a = document.createElement("a");
    a.href = url;
    a.download = sanitizeFileName(fileName);
    a.rel = "noopener noreferrer";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1000);
  }

  private sendControl(peerId: string, msg: ControlMessage): void {
    void this.dispatchControl(peerId, msg);
  }

  private async dispatchControl(
    peerId: string,
    msg: ControlMessage
  ): Promise<void> {
    const dc = this.peerManager?.getDataChannel(peerId);
    if (!dc || dc.readyState !== "open") return;

    try {
      const jsonText = encodeControlMessage(msg);
      const peerCrypto = this.peerManager?.getPeerCrypto(peerId);
      if (peerCrypto?.aesKey && !this.turboDtlsOnly) {
        const plain = new TextEncoder().encode(jsonText);
        const aad = new TextEncoder().encode("lanpulse-ctrl-v1");
        const encrypted = await encryptPacketPayload(
          peerCrypto.aesKey,
          plain,
          aad
        );
        let binary = "";
        for (let i = 0; i < encrypted.length; i++) {
          binary += String.fromCharCode(encrypted[i]);
        }
        dc.send(JSON.stringify({ enc: 1, b64: btoa(binary) }));
      } else {
        dc.send(jsonText);
      }
    } catch {
      // Ignore transient send failure; disconnect handler manages pause/resume
    }
  }

  private syncActiveTransferFlag(): void {
    const active = Array.from(this.items.values()).some(
      (t) => t.status === "transferring" || t.status === "waiting_acceptance"
    );
    this.peerManager?.setHasActiveTransfers(active);
  }

  private toPersisted(item: TransferItem): PersistedTransferRecord {
    return {
      transferId: item.transferId,
      direction: item.direction,
      peerId: item.peerId,
      peerName: item.peerName,
      fileName: item.fileName,
      fileSize: item.fileSize,
      mimeType: item.mimeType,
      lastModified: item.lastModified,
      chunkSize: item.chunkSize,
      totalChunks: item.totalChunks,
      receivedRanges: item.receivedRanges,
      receivedCount: item.receivedCount,
      status: item.status,
      error: item.error,
      createdAt: item.createdAt,
      updatedAt: Date.now(),
    };
  }

  private emitTopOffer(): void {
    this.callbacks.onIncomingOffer(this.pendingOffers[0] ?? null);
  }

  private emitImmediate(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.lastEmitTime = Date.now();
    const list = Array.from(this.items.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt
    );
    this.callbacks.onTransfersChanged(list);
  }

  private scheduleEmit(): void {
    const elapsed = Date.now() - this.lastEmitTime;
    if (elapsed >= UI_EMIT_THROTTLE_MS) {
      this.emitImmediate();
      return;
    }
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emitImmediate();
    }, UI_EMIT_THROTTLE_MS - elapsed);
  }
}
