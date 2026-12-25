"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  getOrCreatePeerSecret,
  getOrCreateSelfPeer,
  persistDeviceName,
} from "@/lib/identity";
import { isWebCryptoAvailable } from "@/lib/security/crypto";
import type { PeerInfo } from "@/lib/signaling/types";
import {
  TransferEngine,
  type IncomingOfferPrompt,
  type TransferItem,
} from "@/lib/transfer/engine";
import {
  WebRtcPeerManager,
  type IncomingConnectionRequest,
  type PeerConnectionStatus,
} from "@/lib/webrtc/peer-manager";

export type DiscoveredPeer = PeerInfo & {
  connectionStatus: PeerConnectionStatus;
  e2eeFingerprint?: string;
  routeLabel?: string;
  rttMs?: number;
  laneCount?: number;
  maxChunkSize?: number;
};

export interface PacketFeedEvent {
  id: string;
  direction: "tx" | "rx";
  transferId: string;
  chunkIndex: number;
  totalChunks: number;
  bytes: number;
  crcOk: boolean;
  ts: number;
}

export function useLanShare() {
  const searchParams = useSearchParams();
  const rawRoomParam = searchParams.get("pin") ?? searchParams.get("room") ?? "";
  const initialRoom = rawRoomParam
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "")
    .slice(0, 16);
  const initialHostPeerId = (searchParams.get("host") ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 64);

  const [selfPeer, setSelfPeer] = useState<PeerInfo | null>(null);
  const [isE2eeSupported, setIsE2eeSupported] = useState<boolean>(true);
  const [customRoom, setCustomRoomState] = useState<string>(initialRoom);
  const [roomInfo, setRoomInfo] = useState<{
    roomId: string;
    roomLabel: string;
    storageBackend: "redis" | "memory";
  }>({
    roomId: "",
    roomLabel: "Detecting local network...",
    storageBackend: "memory",
  });
  const [peers, setPeers] = useState<DiscoveredPeer[]>([]);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const [lockedPeerId, setLockedPeerId] = useState<string | null>(null);
  const [connectionQueue, setConnectionQueue] = useState<
    IncomingConnectionRequest[]
  >([]);
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [incomingOffer, setIncomingOffer] = useState<IncomingOfferPrompt | null>(
    null
  );
  const [packetFeed, setPacketFeed] = useState<PacketFeedEvent[]>([]);
  const [autoAccept, setAutoAcceptState] = useState<boolean>(false);
  const [turboDtlsOnly, setTurboDtlsOnlyState] = useState<boolean>(false);
  const [signalingError, setSignalingError] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);

  const pmRef = useRef<WebRtcPeerManager | null>(null);
  const engineRef = useRef<TransferEngine | null>(null);
  const packetSeqRef = useRef(0);
  const lastFeedUiRef = useRef(0);
  const autoPairedHostRef = useRef(false);

  useEffect(() => {
    const identity = getOrCreateSelfPeer();
    const secret = getOrCreatePeerSecret();

    const engine = new TransferEngine({
      onTransfersChanged: (list) => setTransfers(list),
      onIncomingOffer: (offer) => setIncomingOffer(offer),
      onPacketActivity: (ev) => {
        packetSeqRef.current += 1;
        const now = Date.now();
        if (
          ev.crcOk &&
          ev.chunkIndex !== ev.totalChunks - 1 &&
          now - lastFeedUiRef.current < 120
        ) {
          return;
        }
        lastFeedUiRef.current = now;
        const seq = packetSeqRef.current;
        setPacketFeed((prev) => {
          const entry: PacketFeedEvent = {
            id: `${seq}-${ev.chunkIndex}`,
            ...ev,
            ts: now,
          };
          return [entry, ...prev].slice(0, 16);
        });
      },
    });

    const pm = new WebRtcPeerManager(identity, secret, initialRoom, {
      onPeersUpdated: (list) => {
        setSignalingError(null);
        setPeers(list);
        setLockedPeerId(pm.getLockedPeerId());
        setSelectedPeerId((curr) => {
          if (curr && list.some((p) => p.peerId === curr)) return curr;
          const connected = list.find((p) => p.connectionStatus === "connected");
          return connected?.peerId ?? list[0]?.peerId ?? null;
        });

        // Auto-send pairing request when arriving via QR link (?pin=...&host=...)
        if (
          initialHostPeerId &&
          !autoPairedHostRef.current &&
          list.some((p) => p.peerId === initialHostPeerId)
        ) {
          autoPairedHostRef.current = true;
          setSelectedPeerId(initialHostPeerId);
          pm.requestPair(initialHostPeerId, "qr", initialRoom || undefined);
        }
      },
      onRoomUpdated: (info) => {
        setSignalingError(null);
        setRoomInfo(info);
      },
      onConnectionRequest: (req) => {
        setConnectionQueue((prev) => {
          if (prev.some((item) => item.fromPeerId === req.fromPeerId)) {
            return prev;
          }
          return [...prev, req];
        });
      },
      onConnectionRejected: (_remotePeerId, reason) => {
        setNoticeMessage(reason || "Connection request was rejected.");
      },
      onDataChannelOpen: (remotePeerId) => {
        setNoticeMessage(null);
        engine.onDataChannelOpen(remotePeerId);
      },
      onDataChannelClose: (remotePeerId) => {
        engine.onDataChannelClose(remotePeerId);
      },
      onControlMessage: (remotePeerId, text) => {
        engine.handleControlMessage(remotePeerId, text);
      },
      onBinaryPacket: (remotePeerId, buffer) => {
        engine.handleBinaryPacket(remotePeerId, buffer);
      },
      onSignalingError: (msg) => {
        setSignalingError(msg);
      },
    });

    engine.attachPeerManager(pm);
    engineRef.current = engine;
    pmRef.current = pm;

    void engine.hydrateFromDb().then(() => {
      setIsE2eeSupported(isWebCryptoAvailable());
      setSelfPeer(identity);
      pm.start();
    });

    return () => {
      pm.stop();
      pmRef.current = null;
      engineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const updateDeviceName = useCallback((nextName: string) => {
    const clean = persistDeviceName(nextName);
    setSelfPeer((prev) => (prev ? { ...prev, deviceName: clean } : prev));
    pmRef.current?.updateSelfPeer({ deviceName: clean });
  }, []);

  const setCustomRoom = useCallback((roomCode: string) => {
    const clean = roomCode
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, "")
      .slice(0, 16);
    setCustomRoomState(clean);
    setLockedPeerId(null);
    setConnectionQueue([]);
    pmRef.current?.setCustomRoom(clean);

    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.delete("host");
      url.searchParams.delete("room");
      if (clean) {
        url.searchParams.set("pin", clean);
      } else {
        url.searchParams.delete("pin");
      }
      window.history.replaceState({}, "", url.toString());
    }
  }, []);

  const setAutoAccept = useCallback((enabled: boolean) => {
    setAutoAcceptState(enabled);
    engineRef.current?.setAutoAccept(enabled);
  }, []);

  const setTurboDtlsOnly = useCallback((enabled: boolean) => {
    setTurboDtlsOnlyState(enabled);
    engineRef.current?.setTurboDtlsOnly(enabled);
  }, []);

  const requestConnect = useCallback(
    (peerId: string, method: "lan" | "pin" | "qr" = "lan") => {
      setNoticeMessage(null);
      setSelectedPeerId(peerId);
      pmRef.current?.requestPair(peerId, method, customRoom || undefined);
    },
    [customRoom]
  );

  const acceptConnection = useCallback(
    (fromPeerId: string, lockToDevice = false) => {
      setConnectionQueue((prev) =>
        prev.filter((r) => r.fromPeerId !== fromPeerId)
      );
      setSelectedPeerId(fromPeerId);
      pmRef.current?.acceptPair(fromPeerId, lockToDevice);
      if (lockToDevice) {
        setLockedPeerId(fromPeerId);
      }
    },
    []
  );

  const rejectConnection = useCallback((fromPeerId: string) => {
    setConnectionQueue((prev) =>
      prev.filter((r) => r.fromPeerId !== fromPeerId)
    );
    pmRef.current?.rejectPair(fromPeerId);
  }, []);

  const unpairPeer = useCallback((peerId: string) => {
    pmRef.current?.unpairPeer(peerId);
    setLockedPeerId((curr) => (curr === peerId ? null : curr));
  }, []);

  const toggleLockPeer = useCallback((peerId: string) => {
    const pm = pmRef.current;
    if (!pm) return;
    const next = pm.getLockedPeerId() === peerId ? null : peerId;
    pm.setLockedPeer(next);
    setLockedPeerId(next);
  }, []);

  const refreshPeers = useCallback(() => {
    pmRef.current?.refreshNow();
  }, []);

  const sendFiles = useCallback(
    async (peerId: string, files: File[]) => {
      if (!engineRef.current || files.length === 0) return;
      const peer = peers.find((p) => p.peerId === peerId);
      await engineRef.current.sendFiles(
        peerId,
        peer?.deviceName ?? "Peer",
        files
      );
    },
    [peers]
  );

  const reattachSenderFile = useCallback(
    async (transferId: string, file: File) => {
      await engineRef.current?.reattachSenderFile(transferId, file);
    },
    []
  );

  const acceptOffer = useCallback(async (transferId: string) => {
    await engineRef.current?.acceptIncomingOffer(transferId);
  }, []);

  const declineOffer = useCallback(async (transferId: string) => {
    await engineRef.current?.declineIncomingOffer(transferId);
  }, []);

  const pauseTransfer = useCallback(async (transferId: string) => {
    await engineRef.current?.pauseTransfer(transferId);
  }, []);

  const resumeTransfer = useCallback(async (transferId: string) => {
    await engineRef.current?.resumeTransfer(transferId);
  }, []);

  const cancelTransfer = useCallback(async (transferId: string) => {
    await engineRef.current?.cancelTransfer(transferId);
  }, []);

  const removeTransfer = useCallback(async (transferId: string) => {
    await engineRef.current?.removeTransfer(transferId);
  }, []);

  const connectToPeer = useCallback((peerId: string) => {
    pmRef.current?.connectToPeer(peerId);
  }, []);

  const downloadFile = useCallback((url: string, fileName: string) => {
    engineRef.current?.triggerBrowserDownload(url, fileName);
  }, []);

  const clearNotice = useCallback(() => setNoticeMessage(null), []);

  return {
    selfPeer,
    isE2eeSupported,
    updateDeviceName,
    customRoom,
    setCustomRoom,
    roomInfo,
    peers,
    selectedPeerId,
    setSelectedPeerId,
    lockedPeerId,
    toggleLockPeer,
    incomingConnection: connectionQueue[0] ?? null,
    acceptConnection,
    rejectConnection,
    requestConnect,
    unpairPeer,
    refreshPeers,
    transfers,
    incomingOffer,
    packetFeed,
    autoAccept,
    setAutoAccept,
    turboDtlsOnly,
    setTurboDtlsOnly,
    signalingError,
    noticeMessage,
    clearNotice,
    sendFiles,
    reattachSenderFile,
    acceptOffer,
    declineOffer,
    pauseTransfer,
    resumeTransfer,
    cancelTransfer,
    removeTransfer,
    connectToPeer,
    downloadFile,
  };
}
