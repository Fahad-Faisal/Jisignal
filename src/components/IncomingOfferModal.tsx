"use client";

import { Download, FileUp, ShieldCheck, XCircle } from "lucide-react";
import { formatBytes } from "@/lib/identity";
import type { IncomingOfferPrompt } from "@/lib/transfer/engine";

interface IncomingOfferModalProps {
  offer: IncomingOfferPrompt | null;
  onAccept: (transferId: string) => void;
  onDecline: (transferId: string) => void;
}

export function IncomingOfferModal({
  offer,
  onAccept,
  onDecline,
}: IncomingOfferModalProps) {
  if (!offer) return null;

  const isResume = offer.existingChunks > 0;
  const pct =
    offer.totalChunks > 0
      ? Math.round((offer.existingChunks / offer.totalChunks) * 100)
      : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-cyan-500/30 bg-slate-900 p-5 text-slate-100 shadow-2xl sm:p-6">
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-400">
            <FileUp className="h-6 w-6" />
          </div>
          <div className="min-w-0 flex-1">
            <span className="inline-flex items-center gap-1 rounded-full bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium text-cyan-300">
              <ShieldCheck className="h-3 w-3" />
              Direct Wi-Fi P2P Transfer
            </span>
            <h3 className="mt-1.5 truncate text-base font-semibold text-white">
              {offer.peerName} wants to send a file
            </h3>
          </div>
        </div>

        <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/70 p-4">
          <p className="truncate text-sm font-medium text-slate-100">
            {offer.fileName}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
            <span>Size: {formatBytes(offer.fileSize)}</span>
            <span>
              Packets: {offer.totalChunks.toLocaleString()} (
              {Math.round(offer.chunkSize / 1024)} KB/pkt)
            </span>
          </div>
          {isResume && (
            <p className="mt-2 rounded-lg bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-300">
              Saved progress found ({pct}% / {offer.existingChunks.toLocaleString()}{" "}
              packets). Will resume from where it stopped.
            </p>
          )}
        </div>

        <div className="mt-5 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={() => onDecline(offer.transferId)}
            className="flex items-center gap-1.5 rounded-xl border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            <XCircle className="h-4 w-4 text-rose-400" />
            Decline
          </button>
          <button
            type="button"
            onClick={() => onAccept(offer.transferId)}
            className="flex items-center gap-1.5 rounded-xl bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
          >
            <Download className="h-4 w-4" />
            {isResume ? "Resume Receive" : "Accept & Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
