import {
  decryptPacketPayload,
  encryptPacketPayload,
} from "@/lib/security/crypto";
import {
  sanitizeFileName,
  validateOfferBounds,
} from "@/lib/security/sanitize";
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
  isChunkInRanges,
  mergeChunkIntoRanges,
  PACKET_FLAG_ENCRYPTED,
  PacketType,
  type ChunkRange,
} from "@/lib/webrtc/packet";
import type { WebRtcPeerManager } from "@/lib/webrtc/peer-manager";

export interface TransferItem extends PersistedTransferRecord {
  speedBps: number;
  etaSeconds: number | null;
  crcErrors: number;
  retransmits: number;
  hasFileHandle: boolean;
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
  pendingChunks: Array<{ chunkIndex: number; data: ArrayBuffer }>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
  completing: boolean;
  lastBytesMark: number;
  lastSpeedTime: number;
  lastAckTime: number;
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

const HIGH_WATER_MARK = 512 * 1024;
const LOW_WATER_MARK = 128 * 1024;
const IDB_BATCH_SIZE = 16;
const IDB_FLUSH_INTERVAL_MS = 300;
const ACK_INTERVAL_MS = 250;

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
  private emitScheduled = false;

  constructor(callbacks: TransferEngineCallbacks) {
    this.callbacks = callbacks;
  }

  attachPeerManager(pm: WebRtcPeerManager): void {
    this.peerManager = pm;
  }

  setAutoAccept(enabled: boolean): void {
    this.autoAccept = enabled;
  }

  async hydrateFromDb(): Promise<void> {
    try {
      const records = await listTransferRecords();
      for (const rec of records) {
        // Any previously active/assembling transfer across reload starts as disconnected/paused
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
        this.tagToTransferId.set(getTransferTagString(rec.transferId), rec.transferId);

        if (normalizedStatus !== rec.status) {
          await saveTransferRecord(this.toPersisted(item));
        }
      }
      this.scheduleEmit();
    } catch (err) {
      console.warn("IndexedDB hydration failed:", err);
    }
  }

  async sendFiles(peerId: string, peerName: string, files: File[]): Promise<void> {
    const dc = this.peerManager?.getDataChannel(peerId);
    if (!dc) {
      throw new Error("Peer DataChannel is not open yet. Wait for connection.");
    }

    for (const file of files) {
      const transferId = crypto.randomUUID();
      const chunkSize = DEFAULT_CHUNK_SIZE;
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
      };

      this.senderFiles.set(transferId, file);
      this.items.set(transferId, item);
      this.tagToTransferId.set(getTransferTagString(transferId), transferId);
      await saveTransferRecord(this.toPersisted(item));
      this.scheduleEmit();

      this.sendControl(peerId, {
        kind: "TRANSFER_OFFER",
        transferId,
        fileName: item.fileName,
        fileSize: item.fileSize,
        mimeType: item.mimeType,
        lastModified: item.lastModified,
        chunkSize: item.chunkSize,
        totalChunks: item.totalChunks,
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
    this.scheduleEmit();

    this.sendControl(item.peerId, {
      kind: "TRANSFER_OFFER",
      transferId: item.transferId,
      fileName: item.fileName,
      fileSize: item.fileSize,
      mimeType: item.mimeType,
      lastModified: item.lastModified,
      chunkSize: item.chunkSize,
      totalChunks: item.totalChunks,
    });
  }

  async acceptIncomingOffer(transferId: string): Promise<void> {
    this.pendingOffers = this.pendingOffers.filter((o) => o.transferId !== transferId);
    this.emitTopOffer();

    const item = this.items.get(transferId);
    if (!item) return;

    item.status = "transferring";
    await saveTransferRecord(this.toPersisted(item));
    this.scheduleEmit();
    this.syncActiveTransferFlag();

    this.sendControl(item.peerId, {
      kind: "TRANSFER_ACCEPT",
      transferId,
      receivedRanges: item.receivedRanges,
    });
  }

  async declineIncomingOffer(transferId: string): Promise<void> {
    this.pendingOffers = this.pendingOffers.filter((o) => o.transferId !== transferId);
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
    this.scheduleEmit();
    this.syncActiveTransferFlag();
  }

  async pauseTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;

    if (item.direction === "send") {
      const rt = this.senderRuntimes.get(transferId);
      if (rt) rt.paused = true;
    } else {
      await this.flushReceiverBatch(transferId);
    }

    item.status = "paused";
    item.speedBps = 0;
    item.etaSeconds = null;
    await saveTransferRecord(this.toPersisted(item));
    this.sendControl(item.peerId, { kind: "TRANSFER_PAUSE", transferId });
    this.scheduleEmit();
    this.syncActiveTransferFlag();
  }

  async resumeTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;

    if (!this.peerManager?.getDataChannel(item.peerId)) {
      this.peerManager?.connectToPeer(item.peerId);
      item.status = "disconnected";
      this.scheduleEmit();
      return;
    }

    if (item.direction === "receive") {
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
        this.scheduleEmit();
        return;
      }
      item.status = "transferring";
      await saveTransferRecord(this.toPersisted(item));
      // Send offer so receiver responds with its exact receivedRanges (or resumes)
      this.sendControl(item.peerId, {
        kind: "TRANSFER_OFFER",
        transferId: item.transferId,
        fileName: item.fileName,
        fileSize: item.fileSize,
        mimeType: item.mimeType,
        lastModified: item.lastModified,
        chunkSize: item.chunkSize,
        totalChunks: item.totalChunks,
      });
    }

    this.scheduleEmit();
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
      await clearChunksForTransfer(transferId).catch(() => undefined);
    }

    this.pendingOffers = this.pendingOffers.filter((o) => o.transferId !== transferId);
    this.emitTopOffer();

    this.sendControl(item.peerId, { kind: "TRANSFER_CANCEL", transferId });
    item.status = "cancelled";
    item.speedBps = 0;
    item.etaSeconds = null;
    await saveTransferRecord(this.toPersisted(item));
    this.scheduleEmit();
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
    await deleteTransferData(transferId).catch(() => undefined);
    this.scheduleEmit();
    this.syncActiveTransferFlag();
  }

  onDataChannelOpen(remotePeerId: string): void {
    // Automatically resume transfers that were interrupted by connection loss
    for (const item of this.items.values()) {
      if (item.peerId !== remotePeerId) continue;

      if (item.direction === "receive" && item.status === "disconnected") {
        item.status = "transferring";
        item.error = undefined;
        void saveTransferRecord(this.toPersisted(item));
        this.sendControl(remotePeerId, {
          kind: "RESUME_SYNC",
          transferId: item.transferId,
          receivedRanges: item.receivedRanges,
        });
      } else if (
        item.direction === "send" &&
        (item.status === "disconnected" || item.status === "waiting_acceptance") &&
        this.senderFiles.has(item.transferId)
      ) {
        // Re-offer so even if receiver didn't have it or reloaded, both sides sync cleanly
        this.sendControl(remotePeerId, {
          kind: "TRANSFER_OFFER",
          transferId: item.transferId,
          fileName: item.fileName,
          fileSize: item.fileSize,
          mimeType: item.mimeType,
          lastModified: item.lastModified,
          chunkSize: item.chunkSize,
          totalChunks: item.totalChunks,
        });
      }
    }
    this.scheduleEmit();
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
          void this.flushReceiverBatch(item.transferId);
        }
        item.status = "disconnected";
        item.speedBps = 0;
        item.etaSeconds = null;
        void saveTransferRecord(this.toPersisted(item));
      }
    }
    this.scheduleEmit();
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
      if (maybeEnvelope && maybeEnvelope.enc === 1 && typeof maybeEnvelope.b64 === "string") {
        if (!peerCrypto?.aesKey) return;
        const bin = Uint8Array.from(atob(maybeEnvelope.b64), (c) =>
          c.charCodeAt(0)
        );
        const aad = new TextEncoder().encode("lanpulse-ctrl-v1");
        const plain = await decryptPacketPayload(peerCrypto.aesKey, bin, aad);
        jsonText = new TextDecoder().decode(plain);
      } else if (peerCrypto?.aesKey) {
        // Reject unencrypted control messages once E2EE session key is established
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

    // Enforce E2EE whenever session key exists (prevent downgrade attacks)
    if (peerCrypto?.aesKey && !isEncryptedFlag) {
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
        // AES-GCM authentication tag failure (tampered or corrupted packet)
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

    if (!isChunkInRanges(decoded.chunkIndex, item.receivedRanges)) {
      const payloadCopy = plainPayload.slice().buffer;
      item.receivedRanges = mergeChunkIntoRanges(
        item.receivedRanges,
        decoded.chunkIndex
      );
      item.receivedCount = countChunksInRanges(item.receivedRanges);
      item.status = "transferring";

      const rt = this.getOrCreateReceiverRuntime(transferId);
      rt.pendingChunks.push({
        chunkIndex: decoded.chunkIndex,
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

      if (rt.pendingChunks.length >= IDB_BATCH_SIZE) {
        void this.flushReceiverBatch(transferId);
      } else if (!rt.flushTimer) {
        rt.flushTimer = setTimeout(() => {
          rt.flushTimer = null;
          void this.flushReceiverBatch(transferId);
        }, IDB_FLUSH_INTERVAL_MS);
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
    // Enforce Device Lock & offer bounds validation against malicious payloads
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
      // Resuming an already-known transfer!
      existing.peerId = remotePeerId;
      existing.peerName = peerName;
      if (existing.status === "completed") {
        this.sendControl(remotePeerId, {
          kind: "TRANSFER_COMPLETE",
          transferId: msg.transferId,
        });
        return;
      }
      if (existing.status === "disconnected" || existing.status === "transferring") {
        existing.status = "transferring";
        await saveTransferRecord(this.toPersisted(existing));
        this.sendControl(remotePeerId, {
          kind: "TRANSFER_ACCEPT",
          transferId: msg.transferId,
          receivedRanges: existing.receivedRanges,
        });
        this.scheduleEmit();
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
    this.scheduleEmit();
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
      this.scheduleEmit();
      return;
    }

    const file = this.senderFiles.get(transferId);
    if (!file) {
      item.status = "paused";
      item.error = "Re-select the file to resume sending.";
      await saveTransferRecord(this.toPersisted(item));
      this.scheduleEmit();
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

    this.scheduleEmit();
    this.syncActiveTransferFlag();

    if (!rt.running) {
      void this.pumpSender(transferId);
    }
  }

  private async pumpSender(transferId: string): Promise<void> {
    const rt = this.senderRuntimes.get(transferId);
    const item = this.items.get(transferId);
    const file = this.senderFiles.get(transferId);
    if (!rt || !item || !file) return;

    rt.running = true;
    rt.lastSpeedTime = Date.now();
    rt.lastBytesMark = item.receivedCount * item.chunkSize;
    let sentSinceYield = 0;

    try {
      // Special case: 0-byte empty file
      if (item.totalChunks === 0) {
        const dc = this.peerManager?.getDataChannel(item.peerId);
        if (dc) {
          const peerCrypto = this.peerManager?.getPeerCrypto(item.peerId);
          let payload = new Uint8Array(0);
          let flags = 0;
          if (peerCrypto?.aesKey) {
            payload = await encryptPacketPayload(
              peerCrypto.aesKey,
              payload,
              buildPacketAad(transferId, 0, PacketType.EOF)
            );
            flags = PACKET_FLAG_ENCRYPTED;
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
        const nextIndex =
          rt.retryQueue.length > 0 ? rt.retryQueue.shift()! : rt.queue.shift();

        if (nextIndex === undefined) {
          break;
        }

        const dc = this.peerManager?.getDataChannel(item.peerId);
        if (!dc || dc.readyState !== "open") {
          // Put chunk back so it is never skipped on disconnect
          rt.queue.unshift(nextIndex);
          rt.paused = true;
          break;
        }

        if (dc.bufferedAmount > HIGH_WATER_MARK) {
          await this.waitForBufferDrain(dc, rt);
          if (rt.paused || rt.cancelled) {
            rt.queue.unshift(nextIndex);
            break;
          }
        }

        const start = nextIndex * item.chunkSize;
        const end = Math.min(start + item.chunkSize, file.size);
        const sliceBuf = await file.slice(start, end).arrayBuffer();

        let wirePayload: Uint8Array<ArrayBuffer> = new Uint8Array(sliceBuf);
        let flags = 0;
        const peerCrypto = this.peerManager?.getPeerCrypto(item.peerId);
        if (peerCrypto?.aesKey) {
          wirePayload = await encryptPacketPayload(
            peerCrypto.aesKey,
            wirePayload,
            buildPacketAad(transferId, nextIndex, PacketType.CHUNK)
          );
          flags = PACKET_FLAG_ENCRYPTED;
        }

        // Check connection again after async File.slice + AES-GCM encrypt
        const activeDc = this.peerManager?.getDataChannel(item.peerId);
        if (!activeDc || activeDc.readyState !== "open" || rt.paused || rt.cancelled) {
          rt.queue.unshift(nextIndex);
          break;
        }

        const packet = encodePacket({
          type: PacketType.CHUNK,
          transferId,
          chunkIndex: nextIndex,
          payload: wirePayload,
          flags,
        });

        activeDc.send(packet);

        this.callbacks.onPacketActivity?.({
          direction: "tx",
          transferId,
          chunkIndex: nextIndex,
          totalChunks: item.totalChunks,
          bytes: sliceBuf.byteLength,
          crcOk: true,
        });

        sentSinceYield++;
        if (sentSinceYield >= 8) {
          sentSinceYield = 0;
          await new Promise<void>((r) => setTimeout(r, 0));
        }
      }
    } catch (err) {
      item.status = "disconnected";
      item.error = err instanceof Error ? err.message : "Transfer interrupted";
      await saveTransferRecord(this.toPersisted(item));
    } finally {
      rt.running = false;
      this.scheduleEmit();
      this.syncActiveTransferFlag();
    }
  }

  private waitForBufferDrain(
    dc: RTCDataChannel,
    rt: SenderRuntime
  ): Promise<void> {
    return new Promise((resolve) => {
      if (dc.bufferedAmount <= LOW_WATER_MARK || dc.readyState !== "open" || rt.paused || rt.cancelled) {
        resolve();
        return;
      }

      dc.bufferedAmountLowThreshold = LOW_WATER_MARK;
      let settled = false;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        dc.removeEventListener("bufferedamountlow", onLow);
        dc.removeEventListener("close", onClose);
        clearInterval(guard);
        resolve();
      };

      const onLow = () => cleanup();
      const onClose = () => cleanup();

      dc.addEventListener("bufferedamountlow", onLow);
      dc.addEventListener("close", onClose);

      const guard = setInterval(() => {
        if (
          rt.paused ||
          rt.cancelled ||
          dc.readyState !== "open" ||
          dc.bufferedAmount <= LOW_WATER_MARK
        ) {
          cleanup();
        }
      }, 150);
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
      if (elapsedSec >= 0.35) {
        const bytesNow = Math.min(item.receivedCount * item.chunkSize, item.fileSize);
        const delta = Math.max(0, bytesNow - rt.lastBytesMark);
        const instantSpeed = delta / elapsedSec;
        item.speedBps =
          item.speedBps === 0 ? instantSpeed : item.speedBps * 0.6 + instantSpeed * 0.4;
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
    this.scheduleEmit();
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
    this.scheduleEmit();
    this.syncActiveTransferFlag();
  }

  private async onRemotePause(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;
    if (item.direction === "send") {
      const rt = this.senderRuntimes.get(transferId);
      if (rt) rt.paused = true;
    } else {
      await this.flushReceiverBatch(transferId);
    }
    item.status = "paused";
    item.speedBps = 0;
    item.etaSeconds = null;
    await saveTransferRecord(this.toPersisted(item));
    this.scheduleEmit();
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
      await clearChunksForTransfer(transferId).catch(() => undefined);
    }
    this.pendingOffers = this.pendingOffers.filter((o) => o.transferId !== transferId);
    this.emitTopOffer();

    item.status = "cancelled";
    item.speedBps = 0;
    await saveTransferRecord(this.toPersisted(item));
    this.scheduleEmit();
    this.syncActiveTransferFlag();
  }

  private getOrCreateReceiverRuntime(transferId: string): ReceiverRuntime {
    let rt = this.receiverRuntimes.get(transferId);
    if (!rt) {
      rt = {
        pendingChunks: [],
        flushTimer: null,
        flushing: false,
        completing: false,
        lastBytesMark: 0,
        lastSpeedTime: Date.now(),
        lastAckTime: 0,
      };
      this.receiverRuntimes.set(transferId, rt);
    }
    return rt;
  }

  private updateReceiverSpeed(item: TransferItem, rt: ReceiverRuntime): void {
    const now = Date.now();
    const elapsedSec = (now - rt.lastSpeedTime) / 1000;
    if (elapsedSec >= 0.35) {
      const bytesNow = Math.min(item.receivedCount * item.chunkSize, item.fileSize);
      const delta = Math.max(0, bytesNow - rt.lastBytesMark);
      const instant = delta / elapsedSec;
      item.speedBps = item.speedBps === 0 ? instant : item.speedBps * 0.6 + instant * 0.4;
      const remaining = Math.max(0, item.fileSize - bytesNow);
      item.etaSeconds = item.speedBps > 0 ? remaining / item.speedBps : null;
      rt.lastBytesMark = bytesNow;
      rt.lastSpeedTime = now;
    }
  }

  private async flushReceiverBatch(transferId: string): Promise<void> {
    const rt = this.receiverRuntimes.get(transferId);
    const item = this.items.get(transferId);
    if (!rt || !item || rt.flushing) return;
    if (rt.pendingChunks.length === 0) return;

    rt.flushing = true;
    const batch = rt.pendingChunks.splice(0);
    try {
      await saveChunksBatch(
        transferId,
        batch,
        item.receivedRanges,
        item.status
      );
    } catch (err) {
      // Re-queue if transient error, or mark storage error
      item.error = err instanceof Error ? err.message : "Failed saving chunks locally";
    } finally {
      rt.flushing = false;
      if (rt.pendingChunks.length > 0 && !rt.completing) {
        void this.flushReceiverBatch(transferId);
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

    // Wait for any in-flight flush, then flush remainder
    while (rt.flushing) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (rt.pendingChunks.length > 0) {
      await saveChunksBatch(
        transferId,
        rt.pendingChunks.splice(0),
        item.receivedRanges,
        "assembling"
      );
    }

    item.status = "assembling";
    this.scheduleEmit();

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

      const blob = await assembleTransferBlob(
        transferId,
        item.totalChunks,
        safeBlobMime
      );
      const url = URL.createObjectURL(blob);
      item.downloadUrl = url;
      item.status = "completed";
      item.speedBps = 0;
      item.etaSeconds = 0;
      await saveTransferRecord(this.toPersisted(item));

      // Notify sender & trigger browser download automatically
      this.sendControl(item.peerId, {
        kind: "TRANSFER_COMPLETE",
        transferId,
      });
      this.triggerBrowserDownload(url, sanitizeFileName(item.fileName));

      // Free raw chunk entries in IndexedDB once assembled into Blob URL
      await clearChunksForTransfer(transferId).catch(() => undefined);
    } catch (err) {
      item.status = "failed";
      item.error = err instanceof Error ? err.message : "Failed assembling file";
      await saveTransferRecord(this.toPersisted(item));
    } finally {
      this.receiverRuntimes.delete(transferId);
      this.scheduleEmit();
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

  private async dispatchControl(peerId: string, msg: ControlMessage): Promise<void> {
    const dc = this.peerManager?.getDataChannel(peerId);
    if (!dc || dc.readyState !== "open") return;

    try {
      const jsonText = encodeControlMessage(msg);
      const peerCrypto = this.peerManager?.getPeerCrypto(peerId);
      if (peerCrypto?.aesKey) {
        const plain = new TextEncoder().encode(jsonText);
        const aad = new TextEncoder().encode("lanpulse-ctrl-v1");
        const encrypted = await encryptPacketPayload(peerCrypto.aesKey, plain, aad);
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

  private scheduleEmit(): void {
    if (this.emitScheduled) return;
    this.emitScheduled = true;
    queueMicrotask(() => {
      this.emitScheduled = false;
      const list = Array.from(this.items.values()).sort(
        (a, b) => b.updatedAt - a.updatedAt
      );
      this.callbacks.onTransfersChanged(list);
    });
  }
}
