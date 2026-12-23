"use client";

import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import {
  Camera,
  Check,
  Copy,
  KeyRound,
  QrCode,
  RefreshCw,
  Wifi,
  X,
} from "lucide-react";
import { generateOneTimePin } from "@/lib/identity";

interface QrRoomModalProps {
  open: boolean;
  customRoom: string;
  selfPeerId: string;
  roomLabel: string;
  onClose: () => void;
  onApplyRoom: (roomCode: string) => void;
}

type ModalTab = "share" | "join";

export function QrRoomModal({
  open,
  customRoom,
  selfPeerId,
  roomLabel,
  onClose,
  onApplyRoom,
}: QrRoomModalProps) {
  const [tab, setTab] = useState<ModalTab>("share");
  const [pinLength, setPinLength] = useState<4 | 5>(5);
  const [sharePin, setSharePin] = useState(() =>
    customRoom || generateOneTimePin(5)
  );
  const [joinPin, setJoinPin] = useState("");
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const shareUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/?pin=${encodeURIComponent(
          sharePin
        )}&host=${encodeURIComponent(selfPeerId)}`
      : "";

  useEffect(() => {
    if (!open || !shareUrl) return;
    let cancelled = false;
    void QRCode.toDataURL(shareUrl, {
      width: 240,
      margin: 2,
      color: { dark: "#0f172a", light: "#ffffff" },
    }).then((url) => {
      if (!cancelled) setQrDataUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [open, shareUrl]);

  const releaseCameraStream = () => {
    if (scanTimerRef.current) {
      clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  };

  const stopCamera = () => {
    releaseCameraStream();
    setScanning(false);
  };

  useEffect(() => {
    return () => releaseCameraStream();
  }, []);

  if (!open) return null;

  const handleCopy = async () => {
    if (!shareUrl) return;
    await navigator.clipboard.writeText(shareUrl).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleStartHostPin = (len: 4 | 5) => {
    const nextPin = generateOneTimePin(len);
    setPinLength(len);
    setSharePin(nextPin);
    onApplyRoom(nextPin);
  };

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = joinPin
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, "")
      .slice(0, 16);
    if (cleaned.length < 4) return;
    stopCamera();
    onApplyRoom(cleaned);
    onClose();
  };

  const startQrScan = async () => {
    setScanError(null);
    const DetectorCtor = (
      window as unknown as {
        BarcodeDetector?: new (opts: { formats: string[] }) => {
          detect: (
            source: HTMLVideoElement
          ) => Promise<Array<{ rawValue?: string }>>;
        };
      }
    ).BarcodeDetector;

    if (!DetectorCtor || !navigator.mediaDevices?.getUserMedia) {
      setScanError(
        "In-app camera QR scanning isn't supported on this browser. Open your phone's Camera app to scan the QR directly, or type the 4/5-digit PIN above."
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
      streamRef.current = stream;
      setScanning(true);
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play();
        }
      });

      const detector = new DetectorCtor({ formats: ["qr_code"] });
      scanTimerRef.current = setInterval(async () => {
        if (!videoRef.current || videoRef.current.readyState < 2) return;
        try {
          const codes = await detector.detect(videoRef.current);
          const raw = codes[0]?.rawValue;
          if (!raw) return;
          stopCamera();
          try {
            const parsed = new URL(raw);
            if (parsed.origin === window.location.origin) {
              window.location.href = parsed.toString();
              return;
            }
            const pinParam =
              parsed.searchParams.get("pin") ?? parsed.searchParams.get("room");
            if (pinParam) {
              onApplyRoom(pinParam);
              onClose();
              return;
            }
          } catch {
            if (/^[A-Za-z0-9_-]{4,16}$/.test(raw.trim())) {
              onApplyRoom(raw.trim());
              onClose();
              return;
            }
          }
          setScanError("QR code scanned, but no valid pairing PIN was found.");
        } catch {
          // ignore transient frame error
        }
      }, 350);
    } catch {
      setScanError("Camera permission denied or unavailable.");
      stopCamera();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 p-5 text-slate-100 shadow-2xl sm:p-6">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-400">
              <QrCode className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold">One-Time PIN & QR Pair</h2>
              <p className="text-xs text-slate-400">Active: {roomLabel}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              stopCamera();
              onClose();
            }}
            className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            aria-label="Close modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="mt-4 grid grid-cols-2 gap-1.5 rounded-xl border border-slate-800 bg-slate-950 p-1">
          <button
            type="button"
            onClick={() => {
              stopCamera();
              setTab("share");
            }}
            className={`flex min-h-[38px] items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition ${
              tab === "share"
                ? "bg-cyan-500 text-slate-950"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <QrCode className="h-3.5 w-3.5" />
            Show QR / PIN
          </button>
          <button
            type="button"
            onClick={() => setTab("join")}
            className={`flex min-h-[38px] items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition ${
              tab === "join"
                ? "bg-cyan-500 text-slate-950"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" />
            Enter PIN / Scan
          </button>
        </div>

        {tab === "share" ? (
          <div className="mt-4">
            <p className="text-xs leading-relaxed text-slate-400">
              Scan this QR with your phone&apos;s camera or enter the one-time
              digit PIN on the other device to pair without any login.
            </p>

            <div className="mt-3 flex flex-col items-center rounded-xl border border-slate-800 bg-slate-950/70 p-4">
              {qrDataUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={qrDataUrl}
                  alt="One-time pairing QR code"
                  className="h-44 w-44 rounded-xl bg-white p-2"
                />
              ) : (
                <div className="h-44 w-44 animate-pulse rounded-xl bg-slate-800" />
              )}

              <div className="mt-3 flex items-center gap-2">
                <span className="rounded-xl border border-cyan-500/30 bg-cyan-500/10 px-4 py-2 font-mono text-2xl font-bold tracking-[0.25em] text-cyan-300">
                  {sharePin}
                </span>
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => handleStartHostPin(4)}
                  className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium ${
                    pinLength === 4
                      ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-300"
                      : "border-slate-700 bg-slate-800 text-slate-300"
                  }`}
                >
                  New 4-Digit PIN
                </button>
                <button
                  type="button"
                  onClick={() => handleStartHostPin(5)}
                  className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium ${
                    pinLength === 5
                      ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-300"
                      : "border-slate-700 bg-slate-800 text-slate-300"
                  }`}
                >
                  New 5-Digit PIN
                </button>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied ? "Copied" : "Copy Link"}
                </button>
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  onApplyRoom("");
                  onClose();
                }}
                className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
              >
                <Wifi className="h-4 w-4 text-emerald-400" />
                Back to Auto Wi-Fi
              </button>

              <button
                type="button"
                onClick={() => {
                  onApplyRoom(sharePin);
                  onClose();
                }}
                className="flex min-h-[40px] items-center gap-1.5 rounded-xl bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Activate PIN {sharePin}
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <form onSubmit={handleJoinSubmit} className="space-y-3">
              <label className="block text-xs text-slate-300">
                Enter 4 or 5-digit PIN shown on the other device:
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  autoFocus
                  value={joinPin}
                  onChange={(e) =>
                    setJoinPin(
                      e.target.value
                        .toUpperCase()
                        .replace(/[^A-Z0-9_-]/g, "")
                        .slice(0, 16)
                    )
                  }
                  placeholder="e.g. 48291"
                  className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-center font-mono text-xl font-bold tracking-[0.25em] text-cyan-300 outline-none focus:border-cyan-500"
                />
                <button
                  type="submit"
                  disabled={joinPin.trim().length < 4}
                  className="min-h-[48px] rounded-xl bg-cyan-500 px-5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Connect
                </button>
              </div>
            </form>

            <div className="border-t border-slate-800 pt-3">
              {!scanning ? (
                <button
                  type="button"
                  onClick={() => void startQrScan()}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-slate-700 bg-slate-800/80 px-4 py-2.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
                >
                  <Camera className="h-4 w-4 text-cyan-400" />
                  Scan QR Code with Camera
                </button>
              ) : (
                <div className="space-y-2">
                  <video
                    ref={videoRef}
                    playsInline
                    muted
                    className="aspect-square w-full rounded-xl border border-slate-700 bg-black object-cover"
                  />
                  <button
                    type="button"
                    onClick={stopCamera}
                    className="w-full rounded-xl border border-slate-700 py-2 text-xs text-slate-300 hover:bg-slate-800"
                  >
                    Stop Camera
                  </button>
                </div>
              )}

              {scanError && (
                <p className="mt-2 rounded-lg bg-amber-500/10 p-2.5 text-[11px] leading-relaxed text-amber-300">
                  {scanError}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
