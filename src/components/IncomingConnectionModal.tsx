"use client";

import { useState } from "react";
import {
  CheckCircle2,
  Laptop,
  Lock,
  QrCode,
  ShieldCheck,
  Smartphone,
  Tablet,
  Wifi,
  XCircle,
} from "lucide-react";
import type { IncomingConnectionRequest } from "@/lib/webrtc/peer-manager";

interface IncomingConnectionModalProps {
  request: IncomingConnectionRequest | null;
  onAccept: (fromPeerId: string, lockToDevice: boolean) => void;
  onReject: (fromPeerId: string) => void;
}

export function IncomingConnectionModal({
  request,
  onAccept,
  onReject,
}: IncomingConnectionModalProps) {
  const [lockOnAccept, setLockOnAccept] = useState(false);

  if (!request) return null;

  const DeviceIcon =
    request.deviceType === "mobile"
      ? Smartphone
      : request.deviceType === "tablet"
        ? Tablet
        : Laptop;

  const methodBadge =
    request.method === "qr"
      ? "Scanned QR Code"
      : request.method === "pin"
        ? `Matched PIN ${request.code ?? ""}`
        : "Same Wi-Fi / LAN";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-cyan-500/30 bg-slate-900 p-5 text-slate-100 shadow-2xl sm:p-6">
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-400">
            <DeviceIcon className="h-6 w-6" />
          </div>
          <div className="min-w-0 flex-1">
            <span className="inline-flex items-center gap-1 rounded-full bg-cyan-500/10 px-2.5 py-0.5 text-[11px] font-medium text-cyan-300">
              {request.method === "qr" ? (
                <QrCode className="h-3 w-3" />
              ) : (
                <Wifi className="h-3 w-3" />
              )}
              {methodBadge}
            </span>
            <h3 className="mt-1.5 text-base font-semibold text-white">
              Device Connection Request
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              Accept to allow two-way file sharing with this device.
            </p>
          </div>
        </div>

        <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/70 p-4">
          <p className="truncate text-sm font-semibold text-white">
            {request.deviceName}
          </p>
          <p className="mt-0.5 text-xs text-slate-400">
            {request.platformLabel} • {request.deviceType.toUpperCase()}
          </p>
          {request.e2eeFingerprint && (
            <div className="mt-3 flex items-center justify-between rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-xs">
              <span className="flex items-center gap-1.5 text-emerald-300">
                <ShieldCheck className="h-3.5 w-3.5" />
                E2EE Verify Code
              </span>
              <span className="font-mono text-sm font-bold tracking-wider text-emerald-200">
                {request.e2eeFingerprint}
              </span>
            </div>
          )}
        </div>

        <label className="mt-3.5 flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-800 bg-slate-950/40 p-3 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={lockOnAccept}
            onChange={(e) => setLockOnAccept(e.target.checked)}
            className="mt-0.5 h-4 w-4 accent-cyan-400"
          />
          <span>
            <span className="flex items-center gap-1.5 font-medium text-slate-100">
              <Lock className="h-3.5 w-3.5 text-amber-400" />
              Lock connection to this device only
            </span>
            <span className="mt-0.5 block text-[11px] text-slate-400">
              Blocks other devices on this Wi-Fi from connecting until unlocked.
            </span>
          </span>
        </label>

        <div className="mt-5 grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => onReject(request.fromPeerId)}
            className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800/70 px-4 py-2.5 text-xs font-semibold text-slate-200 hover:bg-slate-800"
          >
            <XCircle className="h-4 w-4 text-rose-400" />
            Reject
          </button>
          <button
            type="button"
            onClick={() => onAccept(request.fromPeerId, lockOnAccept)}
            className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-cyan-500 px-4 py-2.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
          >
            {lockOnAccept ? (
              <ShieldCheck className="h-4 w-4" />
            ) : (
              <CheckCircle2 className="h-4 w-4" />
            )}
            Accept
          </button>
        </div>
      </div>
    </div>
  );
}
