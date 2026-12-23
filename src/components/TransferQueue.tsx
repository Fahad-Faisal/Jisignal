"use client";

import { useRef } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  Download,
  FileIcon,
  FolderOpen,
  Pause,
  Play,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import { formatBytes, formatEta, formatSpeed } from "@/lib/identity";
import type { TransferItem } from "@/lib/transfer/engine";

interface TransferQueueProps {
  transfers: TransferItem[];
  onPause: (transferId: string) => void;
  onResume: (transferId: string) => void;
  onCancel: (transferId: string) => void;
  onRemove: (transferId: string) => void;
  onDownload: (url: string, fileName: string) => void;
  onReattachFile: (transferId: string, file: File) => void;
}

function StatusBadge({ status }: { status: TransferItem["status"] }) {
  switch (status) {
    case "transferring":
      return (
        <span className="rounded-full bg-cyan-500/15 px-2 py-0.5 text-[11px] font-medium text-cyan-300">
          Transferring
        </span>
      );
    case "waiting_acceptance":
      return (
        <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
          Waiting acceptance
        </span>
      );
    case "paused":
      return (
        <span className="rounded-full bg-slate-700/70 px-2 py-0.5 text-[11px] font-medium text-slate-300">
          Paused (Saved)
        </span>
      );
    case "disconnected":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
          <WifiOff className="h-3 w-3" />
          Connection lost • Kept
        </span>
      );
    case "assembling":
      return (
        <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-300">
          Assembling file...
        </span>
      );
    case "completed":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
          <CheckCircle2 className="h-3 w-3" />
          Completed
        </span>
      );
    case "failed":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300">
          <AlertTriangle className="h-3 w-3" />
          Failed
        </span>
      );
    case "cancelled":
      return (
        <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-400">
          Cancelled
        </span>
      );
  }
}

export function TransferQueue({
  transfers,
  onPause,
  onResume,
  onCancel,
  onRemove,
  onDownload,
  onReattachFile,
}: TransferQueueProps) {
  const reattachInputRef = useRef<HTMLInputElement | null>(null);
  const reattachTargetIdRef = useRef<string | null>(null);

  const handlePickReattach = (transferId: string) => {
    reattachTargetIdRef.current = transferId;
    reattachInputRef.current?.click();
  };

  return (
    <section className="rounded-2xl border border-slate-800/90 bg-slate-900/70 p-4 backdrop-blur">
      <input
        ref={reattachInputRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const tid = reattachTargetIdRef.current;
          if (file && tid) {
            onReattachFile(tid, file);
          }
          e.target.value = "";
        }}
      />

      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-slate-100">
          Transfers & Resumable Queue
        </h3>
        <span className="text-xs text-slate-400">
          {transfers.length} {transfers.length === 1 ? "item" : "items"}
        </span>
      </div>

      {transfers.length === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-slate-800 py-8 text-center">
          <FileIcon className="mx-auto h-7 w-7 text-slate-600" />
          <p className="mt-2 text-xs text-slate-400">
            No transfers yet. Select a device and drop any file to begin.
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Interrupted transfers are saved locally in IndexedDB and resume
            automatically when connection returns.
          </p>
        </div>
      ) : (
        <div className="mt-3 space-y-2.5">
          {transfers.map((item) => {
            const pct =
              item.totalChunks === 0
                ? item.status === "completed"
                  ? 100
                  : 0
                : Math.min(
                    100,
                    Math.round((item.receivedCount / item.totalChunks) * 100)
                  );
            const transferredBytes =
              item.status === "completed"
                ? item.fileSize
                : Math.min(item.receivedCount * item.chunkSize, item.fileSize);

            const canPause =
              item.status === "transferring" ||
              item.status === "waiting_acceptance";
            const canResume =
              item.status === "paused" || item.status === "disconnected";
            const needsReattach =
              item.direction === "send" &&
              !item.hasFileHandle &&
              item.status !== "completed" &&
              item.status !== "cancelled";
            const isFinished =
              item.status === "completed" ||
              item.status === "cancelled" ||
              item.status === "failed";

            return (
              <div
                key={item.transferId}
                className="rounded-xl border border-slate-800 bg-slate-950/70 p-3.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <div
                      className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                        item.direction === "send"
                          ? "bg-cyan-500/15 text-cyan-400"
                          : "bg-emerald-500/15 text-emerald-400"
                      }`}
                    >
                      {item.direction === "send" ? (
                        <ArrowUpFromLine className="h-4 w-4" />
                      ) : (
                        <ArrowDownToLine className="h-4 w-4" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-sm font-medium text-slate-100">
                          {item.fileName}
                        </p>
                        <StatusBadge status={item.status} />
                      </div>
                      <p className="mt-0.5 text-xs text-slate-400">
                        {item.direction === "send" ? "To" : "From"}{" "}
                        <span className="text-slate-300">{item.peerName}</span> •{" "}
                        {formatBytes(transferredBytes)} / {formatBytes(item.fileSize)}{" "}
                        ({item.receivedCount.toLocaleString()}/
                        {item.totalChunks.toLocaleString()} pkts)
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {needsReattach && (
                      <button
                        type="button"
                        onClick={() => handlePickReattach(item.transferId)}
                        className="flex items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/30"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        Re-select File
                      </button>
                    )}

                    {canPause && (
                      <button
                        type="button"
                        onClick={() => onPause(item.transferId)}
                        className="rounded-lg border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:bg-slate-700"
                        title="Pause transfer"
                      >
                        <Pause className="h-3.5 w-3.5" />
                      </button>
                    )}

                    {canResume && !needsReattach && (
                      <button
                        type="button"
                        onClick={() => onResume(item.transferId)}
                        className="flex items-center gap-1 rounded-lg bg-cyan-500/20 px-2.5 py-1.5 text-xs font-medium text-cyan-300 hover:bg-cyan-500/30"
                        title="Resume transfer"
                      >
                        <Play className="h-3.5 w-3.5" />
                        Resume
                      </button>
                    )}

                    {item.status === "completed" && item.downloadUrl && (
                      <button
                        type="button"
                        onClick={() =>
                          onDownload(item.downloadUrl!, item.fileName)
                        }
                        className="flex items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/30"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Save
                      </button>
                    )}

                    {!isFinished ? (
                      <button
                        type="button"
                        onClick={() => onCancel(item.transferId)}
                        className="rounded-lg border border-slate-800 p-1.5 text-slate-400 hover:border-rose-500/40 hover:text-rose-400"
                        title="Cancel transfer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onRemove(item.transferId)}
                        className="rounded-lg border border-slate-800 p-1.5 text-slate-400 hover:text-slate-200"
                        title="Remove from list"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Progress bar */}
                <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full rounded-full transition-all duration-200 ${
                      item.status === "completed"
                        ? "bg-emerald-400"
                        : item.status === "disconnected" || item.status === "paused"
                          ? "bg-amber-400"
                          : item.status === "failed" || item.status === "cancelled"
                            ? "bg-rose-500"
                            : "bg-cyan-400"
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>

                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                  <span>{pct}%</span>
                  <div className="flex items-center gap-3 font-mono">
                    {item.status === "transferring" && (
                      <>
                        <span className="text-cyan-300">
                          {formatSpeed(item.speedBps)}
                        </span>
                        <span>ETA {formatEta(item.etaSeconds)}</span>
                      </>
                    )}
                    {(item.crcErrors > 0 || item.retransmits > 0) && (
                      <span className="text-amber-300">
                        Retries: {item.crcErrors || item.retransmits}
                      </span>
                    )}
                  </div>
                </div>

                {item.error && (
                  <p className="mt-1.5 text-xs text-rose-400">{item.error}</p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
