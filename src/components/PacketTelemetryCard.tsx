"use client";

import { Activity, ArrowDownLeft, ArrowUpRight, ShieldCheck } from "lucide-react";
import type { PacketFeedEvent } from "@/hooks/useLanShare";
import type { TransferItem } from "@/lib/transfer/engine";
import { formatBytes } from "@/lib/identity";

interface PacketTelemetryCardProps {
  packetFeed: PacketFeedEvent[];
  transfers: TransferItem[];
}

export function PacketTelemetryCard({
  packetFeed,
  transfers,
}: PacketTelemetryCardProps) {
  const activeTransfer =
    transfers.find(
      (t) =>
        t.status === "transferring" ||
        t.status === "disconnected" ||
        t.status === "paused"
    ) ?? transfers[0];

  const segments = 32;
  const activeTotal = activeTransfer?.totalChunks ?? 0;
  const chunkKb = Math.round((activeTransfer?.chunkSize ?? 240 * 1024) / 1024);
  const cryptoLabel = activeTransfer?.dtlsTurbo ? "DTLS Turbo" : "AES-256-GCM";
  const storageLabel =
    activeTransfer?.storageEngine === "opfs"
      ? "OPFS Worker"
      : activeTransfer?.storageEngine === "idb"
        ? "IndexedDB"
        : "4x SCTP Lanes";

  return (
    <section className="rounded-2xl border border-slate-800/90 bg-slate-900/70 p-4 backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-cyan-400" />
          <h3 className="text-sm font-semibold text-slate-100">
            Packet Stream & Pipeline Telemetry
          </h3>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] text-emerald-300">
          <ShieldCheck className="h-3 w-3" />
          LANP v1 • {chunkKb} KB/pkt • {cryptoLabel} • {storageLabel}
        </span>
      </div>

      {activeTransfer && activeTotal > 0 && (
        <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span className="truncate font-medium text-slate-300">
              Packet Map: {activeTransfer.fileName}
            </span>
            <span className="font-mono">
              {activeTransfer.receivedCount}/{activeTotal} pkts
            </span>
          </div>
          <div
            className="mt-2 grid gap-0.5"
            style={{ gridTemplateColumns: "repeat(32, minmax(0, 1fr))" }}
          >
            {Array.from({ length: segments }).map((_, idx) => {
              const segStart = Math.floor((idx / segments) * activeTotal);
              const segEnd = Math.max(
                segStart,
                Math.floor(((idx + 1) / segments) * activeTotal) - 1
              );
              const segCount = segEnd - segStart + 1;
              let covered = 0;
              for (const [rs, re] of activeTransfer.receivedRanges) {
                const os = Math.max(segStart, rs);
                const oe = Math.min(segEnd, re);
                if (oe >= os) covered += oe - os + 1;
              }
              const ratio = segCount > 0 ? covered / segCount : 0;
              const bgClass =
                ratio >= 1
                  ? "bg-emerald-400"
                  : ratio > 0
                    ? "bg-cyan-400/70"
                    : "bg-slate-800";
              return (
                <div
                  key={idx}
                  className={`h-2.5 rounded-[2px] transition-colors ${bgClass}`}
                  title={`Packets ${segStart}-${segEnd}: ${Math.round(ratio * 100)}%`}
                />
              );
            })}
          </div>
        </div>
      )}

      <div className="mt-3 max-h-40 space-y-1 overflow-y-auto pr-1 font-mono text-[11px]">
        {packetFeed.length === 0 ? (
          <p className="py-4 text-center text-xs text-slate-500">
            Packets will appear here in real time during P2P transfer.
          </p>
        ) : (
          packetFeed.map((ev) => (
            <div
              key={ev.id}
              className="flex items-center justify-between rounded-lg bg-slate-950/60 px-2.5 py-1 text-slate-300"
            >
              <div className="flex items-center gap-2">
                {ev.direction === "tx" ? (
                  <ArrowUpRight className="h-3.5 w-3.5 text-cyan-400" />
                ) : (
                  <ArrowDownLeft className="h-3.5 w-3.5 text-emerald-400" />
                )}
                <span className="text-slate-400">
                  {ev.direction.toUpperCase()}
                </span>
                <span>
                  PKT #{ev.chunkIndex.toString().padStart(4, "0")}/
                  {Math.max(0, ev.totalChunks - 1)}
                </span>
                <span className="text-slate-500">({formatBytes(ev.bytes)})</span>
              </div>
              <span
                className={
                  ev.crcOk ? "text-emerald-400" : "font-semibold text-rose-400"
                }
              >
                {ev.crcOk ? "CRC OK" : "CRC RETRY"}
              </span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
