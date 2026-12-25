import type { ChunkRange } from "@/lib/webrtc/packet";

export type ControlMessage =
  | {
      kind: "TRANSFER_OFFER";
      transferId: string;
      fileName: string;
      fileSize: number;
      mimeType: string;
      lastModified: number;
      chunkSize: number;
      totalChunks: number;
      dtlsTurbo?: boolean;
    }
  | {
      kind: "TRANSFER_ACCEPT";
      transferId: string;
      receivedRanges: ChunkRange[];
    }
  | {
      kind: "TRANSFER_DECLINE";
      transferId: string;
      reason?: string;
    }
  | {
      kind: "TRANSFER_PAUSE";
      transferId: string;
    }
  | {
      kind: "TRANSFER_CANCEL";
      transferId: string;
    }
  | {
      kind: "CHUNK_ACK";
      transferId: string;
      receivedRanges: ChunkRange[];
      crcErrors?: number;
    }
  | {
      kind: "RESUME_SYNC";
      transferId: string;
      receivedRanges: ChunkRange[];
    }
  | {
      kind: "CHUNK_RETRY";
      transferId: string;
      chunkIndex: number;
    }
  | {
      kind: "TRANSFER_COMPLETE";
      transferId: string;
    };

export function encodeControlMessage(msg: ControlMessage): string {
  return JSON.stringify(msg);
}

export function decodeControlMessage(raw: string): ControlMessage | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ControlMessage>;
    if (parsed && typeof parsed.kind === "string" && typeof parsed.transferId === "string") {
      return parsed as ControlMessage;
    }
    return null;
  } catch {
    return null;
  }
}
