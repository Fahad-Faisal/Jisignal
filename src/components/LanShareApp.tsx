"use client";

import { useMemo, useRef, useState } from "react";
import {
  Check,
  Database,
  Edit3,
  HardDrive,
  Image as ImageIcon,
  Laptop,
  Link2,
  Lock,
  LockOpen,
  QrCode,
  Radio,
  RefreshCw,
  Search,
  Send,
  Shield,
  Smartphone,
  Tablet,
  Unplug,
  UploadCloud,
  Wifi,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { IncomingConnectionModal } from "@/components/IncomingConnectionModal";
import { IncomingOfferModal } from "@/components/IncomingOfferModal";
import { PacketTelemetryCard } from "@/components/PacketTelemetryCard";
import { QrRoomModal } from "@/components/QrRoomModal";
import { TransferQueue } from "@/components/TransferQueue";
import { useLanShare } from "@/hooks/useLanShare";
import type { DeviceType } from "@/lib/signaling/types";
import type { PeerConnectionStatus } from "@/lib/webrtc/peer-manager";

function DeviceIcon({
  type,
  className,
}: {
  type: DeviceType;
  className?: string;
}) {
  if (type === "mobile") return <Smartphone className={className} />;
  if (type === "tablet") return <Tablet className={className} />;
  return <Laptop className={className} />;
}

function PeerStatusPill({ status }: { status: PeerConnectionStatus }) {
  switch (status) {
    case "connected":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
          Connected
        </span>
      );
    case "awaiting_approval":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-cyan-500/15 px-2 py-0.5 text-[11px] font-medium text-cyan-300">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cyan-400" />
          Waiting Accept
        </span>
      );
    case "connecting":
    case "reconnecting":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
          {status === "reconnecting" ? "Reconnecting" : "Handshaking"}
        </span>
      );
    case "disconnected":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300">
          <WifiOff className="h-3 w-3" />
          Lost
        </span>
      );
    case "rejected":
      return (
        <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300">
          Rejected
        </span>
      );
    default:
      return (
        <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400">
          Available
        </span>
      );
  }
}

export function LanShareApp() {
  const {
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
    incomingConnection,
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
  } = useLanShare();

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [deviceQuery, setDeviceQuery] = useState("");
  const [roomModalOpen, setRoomModalOpen] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);

  const filteredPeers = useMemo(() => {
    const q = deviceQuery.trim().toLowerCase();
    if (!q) return peers;
    return peers.filter(
      (p) =>
        p.deviceName.toLowerCase().includes(q) ||
        p.platformLabel.toLowerCase().includes(q) ||
        p.deviceType.toLowerCase().includes(q)
    );
  }, [peers, deviceQuery]);

  const selectedPeer = peers.find((p) => p.peerId === selectedPeerId) ?? null;
  const lockedPeer = peers.find((p) => p.peerId === lockedPeerId) ?? null;

  const handleDispatchFiles = async (
    targetPeerId: string | null,
    fileList: FileList | File[]
  ) => {
    setUiError(null);
    const files = Array.from(fileList);
    if (files.length === 0) return;

    if (!targetPeerId) {
      setUiError("Search and select a connected device on your Wi-Fi / LAN first.");
      return;
    }

    try {
      await sendFiles(targetPeerId, files);
    } catch (err) {
      setUiError(err instanceof Error ? err.message : "Could not start transfer.");
    }
  };

  const handleReattach = async (transferId: string, file: File) => {
    setUiError(null);
    try {
      await reattachSenderFile(transferId, file);
    } catch (err) {
      setUiError(err instanceof Error ? err.message : "File mismatch.");
    }
  };

  return (
    <div className="min-h-screen overflow-x-hidden bg-slate-950 text-slate-100 selection:bg-cyan-500/30">
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-40 left-1/2 h-96 w-[42rem] -translate-x-1/2 rounded-full bg-cyan-500/10 blur-3xl" />
      </div>

      <div className="relative mx-auto flex max-w-6xl flex-col gap-4 px-3 py-4 sm:gap-5 sm:px-6 sm:py-6 lg:px-8">
        {/* Header Bar */}
        <header className="flex flex-col gap-3 rounded-2xl border border-slate-800/90 bg-slate-900/75 p-3.5 backdrop-blur sm:p-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-cyan-400 to-emerald-400 text-slate-950 shadow-lg shadow-cyan-500/20 sm:h-11 sm:w-11">
              <Radio className="h-5 w-5 sm:h-6 sm:w-6" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-base font-bold tracking-tight text-white sm:text-lg">
                  LanPulse
                </h1>
                <span className="rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 text-[10px] font-medium text-cyan-300 sm:text-[11px]">
                  No Login • Zero Cloud
                </span>
              </div>
              <p className="truncate text-[11px] text-slate-400 sm:text-xs">
                PC ↔ Phone ↔ Tablet direct Wi-Fi packet file transfer
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Self Device Badge */}
            <div className="flex min-h-[38px] items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-3 py-1.5">
              {selfPeer && (
                <DeviceIcon
                  type={selfPeer.deviceType}
                  className="h-4 w-4 shrink-0 text-cyan-400"
                />
              )}
              {editingName ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    updateDeviceName(nameDraft);
                    setEditingName(false);
                  }}
                  className="flex items-center gap-1"
                >
                  <input
                    autoFocus
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    className="w-28 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-xs text-white outline-none focus:border-cyan-500 sm:w-32"
                    maxLength={40}
                  />
                  <button
                    type="submit"
                    className="rounded p-1 text-emerald-400 hover:bg-slate-800"
                    aria-label="Save name"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setNameDraft(selfPeer?.deviceName ?? "");
                    setEditingName(true);
                  }}
                  className="flex items-center gap-1.5 text-xs font-medium text-slate-200 hover:text-cyan-300"
                  title="Rename this device"
                >
                  <span className="max-w-[130px] truncate sm:max-w-none">
                    {selfPeer?.deviceName ?? "Loading..."}
                  </span>
                  <Edit3 className="h-3 w-3 shrink-0 text-slate-500" />
                </button>
              )}
            </div>

            {/* One-Time PIN / QR Pairing */}
            <button
              type="button"
              onClick={() => setRoomModalOpen(true)}
              className="flex min-h-[38px] items-center gap-1.5 rounded-xl border border-cyan-500/30 bg-cyan-500/10 px-3 py-1.5 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/20"
            >
              <QrCode className="h-4 w-4 text-cyan-400" />
              <span>{customRoom ? `PIN: ${customRoom}` : "PIN / QR Pair"}</span>
            </button>

            {/* Auto-Accept Files Toggle */}
            <label className="flex min-h-[38px] cursor-pointer items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-3 py-1.5 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={autoAccept}
                onChange={(e) => setAutoAccept(e.target.checked)}
                className="h-3.5 w-3.5 accent-cyan-400"
              />
              <span>Auto-accept files</span>
            </label>

            {/* Optional DTLS-Only Turbo Toggle */}
            <label
              className={`flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs transition ${
                turboDtlsOnly
                  ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                  : "border-slate-800 bg-slate-950/70 text-slate-300"
              }`}
              title="Optional: Use WebRTC DTLS encryption only (skips extra AES-256-GCM layer) for max throughput on older phones over trusted home Wi-Fi"
            >
              <input
                type="checkbox"
                checked={turboDtlsOnly}
                onChange={(e) => setTurboDtlsOnly(e.target.checked)}
                className="h-3.5 w-3.5 accent-amber-400"
              />
              <Zap className="h-3.5 w-3.5 text-amber-400" />
              <span>DTLS Turbo</span>
            </label>
          </div>
        </header>

        {/* Network & Device Lock Strip */}
        <div className="flex flex-col gap-2 rounded-xl border border-slate-800/80 bg-slate-900/50 px-3.5 py-2.5 text-xs text-slate-400 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <span className="inline-flex items-center gap-1.5">
              <Wifi className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span>Network:</span>
              <strong className="text-slate-200">{roomInfo.roomLabel}</strong>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Database className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
              <span>Signaling:</span>
              <strong className="text-slate-200">
                {roomInfo.storageBackend === "redis"
                  ? "Upstash Redis"
                  : "Local Memory"}
              </strong>
            </span>
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-400">
            <Shield
              className={`h-3.5 w-3.5 shrink-0 ${
                isE2eeSupported ? "text-emerald-400" : "text-amber-400"
              }`}
            />
            {isE2eeSupported
              ? "ECDH P-256 + AES-256-GCM E2EE • 0 bytes stored on server"
              : "WebRTC DTLS Active (Use HTTPS for AES-256-GCM E2EE)"}
          </span>
        </div>

        {/* Device Lock Banner */}
        {lockedPeerId && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
            <div className="flex items-center gap-2">
              <Lock className="h-4 w-4 shrink-0 text-amber-400" />
              <span>
                <strong>Device Lock active:</strong> Locked exclusively to{" "}
                <strong>{lockedPeer?.deviceName ?? "paired device"}</strong>.
                Other devices on this Wi-Fi cannot connect.
              </span>
            </div>
            <button
              type="button"
              onClick={() => toggleLockPeer(lockedPeerId)}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-400/40 bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30"
            >
              <LockOpen className="h-3.5 w-3.5" />
              Unlock
            </button>
          </div>
        )}

        {(signalingError || uiError || noticeMessage) && (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
            <span>
              {uiError || noticeMessage || `Signaling warning: ${signalingError}`}
            </span>
            <button
              type="button"
              onClick={() => {
                setUiError(null);
                clearNotice();
              }}
              className="rounded p-1 hover:bg-rose-500/20"
              aria-label="Dismiss message"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Main Responsive Grid */}
        <div className="grid grid-cols-1 gap-4 sm:gap-5 lg:grid-cols-12">
          {/* Left: LAN Device Search & Pairing Radar */}
          <aside className="space-y-4 lg:col-span-5 xl:col-span-4">
            <section className="rounded-2xl border border-slate-800/90 bg-slate-900/70 p-4 backdrop-blur">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-100">
                  Devices on Wi-Fi / LAN
                </h2>
                <div className="flex items-center gap-1.5">
                  <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                    {peers.length} found
                  </span>
                  <button
                    type="button"
                    onClick={refreshPeers}
                    className="rounded-lg border border-slate-700 bg-slate-800/80 p-1.5 text-slate-300 hover:bg-slate-700"
                    title="Scan LAN now"
                    aria-label="Scan LAN now"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Search Device Input */}
              <div className="relative mt-3">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  value={deviceQuery}
                  onChange={(e) => setDeviceQuery(e.target.value)}
                  placeholder="Search device (name, PC, mobile...)"
                  className="w-full rounded-xl border border-slate-800 bg-slate-950/80 py-2 pl-8 pr-8 text-xs text-slate-200 placeholder:text-slate-500 outline-none focus:border-cyan-500/60"
                />
                {deviceQuery && (
                  <button
                    type="button"
                    onClick={() => setDeviceQuery("")}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
                    aria-label="Clear search"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {filteredPeers.length === 0 ? (
                <div className="mt-4 rounded-xl border border-dashed border-slate-800 px-4 py-7 text-center">
                  <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-cyan-500/10 text-cyan-400">
                    <Radio className="h-5 w-5 animate-pulse" />
                  </div>
                  <p className="mt-2.5 text-xs font-medium text-slate-300">
                    {peers.length === 0
                      ? "Scanning for nearby devices..."
                      : "No device matches your search"}
                  </p>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                    Open this URL on your PC or phone on the same Wi-Fi, or tap{" "}
                    <strong>PIN / QR Pair</strong> to link with a 4/5-digit PIN.
                  </p>
                </div>
              ) : (
                <div className="mt-3 space-y-2.5">
                  {filteredPeers.map((peer) => {
                    const isSelected = peer.peerId === selectedPeerId;
                    const isConnected = peer.connectionStatus === "connected";
                    const isLockedToThis = lockedPeerId === peer.peerId;
                    const canConnect =
                      peer.connectionStatus === "discovered" ||
                      peer.connectionStatus === "rejected";

                    return (
                      <div
                        key={peer.peerId}
                        onClick={() => setSelectedPeerId(peer.peerId)}
                        onDragOver={(e) => {
                          e.preventDefault();
                          setSelectedPeerId(peer.peerId);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          setSelectedPeerId(peer.peerId);
                          if (isConnected) {
                            void handleDispatchFiles(
                              peer.peerId,
                              e.dataTransfer.files
                            );
                          }
                        }}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            setSelectedPeerId(peer.peerId);
                          }
                        }}
                        className={`cursor-pointer rounded-xl border p-3 transition ${
                          isSelected
                            ? "border-cyan-500/60 bg-cyan-500/10 shadow-sm shadow-cyan-500/10"
                            : "border-slate-800 bg-slate-950/60 hover:border-slate-700"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <div
                              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                                isConnected
                                  ? "bg-emerald-500/20 text-emerald-300"
                                  : isSelected
                                    ? "bg-cyan-500/20 text-cyan-300"
                                    : "bg-slate-800 text-slate-400"
                              }`}
                            >
                              <DeviceIcon
                                type={peer.deviceType}
                                className="h-4 w-4"
                              />
                            </div>
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-slate-100">
                                {peer.deviceName}
                              </p>
                              <p className="truncate text-[11px] text-slate-400">
                                {peer.platformLabel}
                              </p>
                            </div>
                          </div>
                          <PeerStatusPill status={peer.connectionStatus} />
                        </div>

                        {peer.e2eeFingerprint && isConnected && (
                          <div className="mt-2 space-y-1.5">
                            <div className="flex items-center justify-between rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-1 text-[11px]">
                              <span className="flex items-center gap-1 text-emerald-300">
                                <Shield className="h-3 w-3" />
                                {turboDtlsOnly ? "DTLS Turbo" : "AES-256-GCM Code"}
                              </span>
                              <span className="font-mono font-semibold tracking-wider text-emerald-200">
                                {peer.e2eeFingerprint}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-1 rounded-lg bg-slate-900/90 px-2.5 py-1 font-mono text-[10px] text-slate-400">
                              <span>
                                {peer.routeLabel ?? "Checking route..."}
                                {typeof peer.rttMs === "number"
                                  ? ` • ${peer.rttMs}ms`
                                  : ""}
                              </span>
                              <span>
                                {peer.laneCount ?? 1}x Lanes •{" "}
                                {Math.round((peer.maxChunkSize ?? 245760) / 1024)} KB/pkt
                              </span>
                            </div>
                          </div>
                        )}

                        {/* Action controls */}
                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                          {canConnect && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                requestConnect(
                                  peer.peerId,
                                  customRoom ? "pin" : "lan"
                                );
                              }}
                              className="flex min-h-[34px] flex-1 items-center justify-center gap-1.5 rounded-lg bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
                            >
                              <Link2 className="h-3.5 w-3.5" />
                              Connect
                            </button>
                          )}

                          {peer.connectionStatus === "disconnected" && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                connectToPeer(peer.peerId);
                              }}
                              className="flex min-h-[34px] flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                            >
                              <RefreshCw className="h-3.5 w-3.5" />
                              Reconnect
                            </button>
                          )}

                          {isConnected && (
                            <>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleLockPeer(peer.peerId);
                                }}
                                className={`flex min-h-[34px] flex-1 items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
                                  isLockedToThis
                                    ? "border-amber-400/50 bg-amber-500/20 text-amber-200"
                                    : "border-slate-700 bg-slate-800/80 text-slate-200 hover:bg-slate-800"
                                }`}
                              >
                                {isLockedToThis ? (
                                  <>
                                    <Lock className="h-3.5 w-3.5 text-amber-400" />
                                    Locked
                                  </>
                                ) : (
                                  <>
                                    <LockOpen className="h-3.5 w-3.5 text-slate-400" />
                                    Lock Device
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  unpairPeer(peer.peerId);
                                }}
                                className="flex min-h-[34px] items-center justify-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-400 hover:border-rose-500/40 hover:text-rose-300"
                                title="Disconnect from device"
                              >
                                <Unplug className="h-3.5 w-3.5" />
                                Unpair
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="rounded-2xl border border-slate-800/90 bg-slate-900/50 p-4 text-xs text-slate-400">
              <div className="flex items-center gap-2 font-medium text-slate-200">
                <HardDrive className="h-4 w-4 text-emerald-400" />
                How Fast LAN + Resume Works
              </div>
              <ul className="mt-2 space-y-1.5 text-[11px] leading-relaxed">
                <li>
                  • <strong>4x Parallel Lanes:</strong> Streams{" "}
                  <strong>240 KB packets</strong> across 4 unordered WebRTC
                  lanes with <strong>2 MB read-ahead</strong>.
                </li>
                <li>
                  • <strong>Zero-Block OPFS Worker:</strong> Writes directly to
                  local disk via a background Web Worker.
                </li>
                <li>
                  • <strong>Connection Loss Recovery:</strong> Progress saves
                  and resumes from the exact missing packets when Wi-Fi returns.
                </li>
              </ul>
            </section>
          </aside>

          {/* Right: Send Files/Photos, Transfer Queue & Packet Telemetry */}
          <main className="space-y-4 sm:space-y-5 lg:col-span-7 xl:col-span-8">
            <section
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingOver(true);
              }}
              onDragLeave={() => setIsDraggingOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDraggingOver(false);
                void handleDispatchFiles(selectedPeerId, e.dataTransfer.files);
              }}
              className={`rounded-2xl border-2 border-dashed p-5 text-center transition sm:p-7 ${
                isDraggingOver
                  ? "border-cyan-400 bg-cyan-500/10"
                  : "border-slate-800 bg-slate-900/60 hover:border-slate-700"
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) {
                    void handleDispatchFiles(selectedPeerId, e.target.files);
                  }
                  e.target.value = "";
                }}
              />
              <input
                ref={mediaInputRef}
                type="file"
                multiple
                accept="image/*,video/*"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) {
                    void handleDispatchFiles(selectedPeerId, e.target.files);
                  }
                  e.target.value = "";
                }}
              />

              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-cyan-500/15 text-cyan-400 sm:h-12 sm:w-12">
                <UploadCloud className="h-6 w-6" />
              </div>

              <h2 className="mt-3 text-sm font-semibold text-white sm:text-base">
                {selectedPeer
                  ? selectedPeer.connectionStatus === "connected"
                    ? `Ready to share with ${selectedPeer.deviceName}`
                    : `Selected: ${selectedPeer.deviceName}`
                  : "Select or connect a device to send files"}
              </h2>
              <p className="mt-1 text-xs text-slate-400">
                {selectedPeer
                  ? selectedPeer.connectionStatus === "connected"
                    ? "Drag & drop or choose any files, photos, or videos — recipient can Accept or Reject."
                    : selectedPeer.connectionStatus === "awaiting_approval"
                      ? "Waiting for the other device to click Accept..."
                      : "Click Connect on the device card first so the other device can Accept."
                  : "Find your PC or phone in the device list, tap Connect, then send from either end."}
              </p>

              <div className="mt-4 flex flex-col items-stretch justify-center gap-2.5 sm:flex-row sm:items-center">
                {selectedPeer &&
                selectedPeer.connectionStatus !== "connected" &&
                selectedPeer.connectionStatus !== "awaiting_approval" ? (
                  <button
                    type="button"
                    onClick={() =>
                      requestConnect(
                        selectedPeer.peerId,
                        customRoom ? "pin" : "lan"
                      )
                    }
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-cyan-500 px-5 py-2.5 text-xs font-semibold text-slate-950 transition hover:bg-cyan-400"
                  >
                    <Link2 className="h-4 w-4" />
                    Connect to {selectedPeer.deviceName}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={
                        !selectedPeer ||
                        selectedPeer.connectionStatus !== "connected"
                      }
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-cyan-500 px-5 py-2.5 text-xs font-semibold text-slate-950 transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Send className="h-4 w-4" />
                      Send Any Files
                    </button>
                    <button
                      type="button"
                      disabled={
                        !selectedPeer ||
                        selectedPeer.connectionStatus !== "connected"
                      }
                      onClick={() => mediaInputRef.current?.click()}
                      className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-700 bg-slate-800/80 px-4 py-2.5 text-xs font-semibold text-slate-100 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <ImageIcon className="h-4 w-4 text-emerald-400" />
                      Photos & Videos
                    </button>
                  </>
                )}
              </div>
            </section>

            {/* Transfer Queue */}
            <TransferQueue
              transfers={transfers}
              onPause={(id) => void pauseTransfer(id)}
              onResume={(id) => void resumeTransfer(id)}
              onCancel={(id) => void cancelTransfer(id)}
              onRemove={(id) => void removeTransfer(id)}
              onDownload={downloadFile}
              onReattachFile={(id, file) => void handleReattach(id, file)}
            />

            {/* Live Packet Telemetry */}
            <PacketTelemetryCard packetFeed={packetFeed} transfers={transfers} />
          </main>
        </div>
      </div>

      <QrRoomModal
        key={roomModalOpen ? `open-${customRoom}` : "closed"}
        open={roomModalOpen}
        customRoom={customRoom}
        selfPeerId={selfPeer?.peerId ?? ""}
        roomLabel={roomInfo.roomLabel}
        onClose={() => setRoomModalOpen(false)}
        onApplyRoom={setCustomRoom}
      />

      <IncomingConnectionModal
        request={incomingConnection}
        onAccept={(fromId, lock) => acceptConnection(fromId, lock)}
        onReject={(fromId) => rejectConnection(fromId)}
      />

      <IncomingOfferModal
        offer={incomingOffer}
        onAccept={(id) => void acceptOffer(id)}
        onDecline={(id) => void declineOffer(id)}
      />
    </div>
  );
}
