import type { ChunkRange } from "@/lib/webrtc/packet";
import { countChunksInRanges } from "@/lib/webrtc/packet";

export type TransferDirection = "send" | "receive";

export type TransferStatus =
  | "waiting_acceptance"
  | "transferring"
  | "paused"
  | "disconnected"
  | "assembling"
  | "completed"
  | "failed"
  | "cancelled";

export interface PersistedTransferRecord {
  transferId: string;
  direction: TransferDirection;
  peerId: string;
  peerName: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  lastModified: number;
  chunkSize: number;
  totalChunks: number;
  receivedRanges: ChunkRange[];
  receivedCount: number;
  status: TransferStatus;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

interface ChunkRecord {
  transferId: string;
  chunkIndex: number;
  data: ArrayBuffer;
}

const DB_NAME = "lan-fileshare-db";
const DB_VERSION = 1;
const STORE_TRANSFERS = "transfers";
const STORE_CHUNKS = "chunks";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable in this environment"));
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_TRANSFERS)) {
        const transferStore = db.createObjectStore(STORE_TRANSFERS, {
          keyPath: "transferId",
        });
        transferStore.createIndex("updatedAt", "updatedAt", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
        const chunkStore = db.createObjectStore(STORE_CHUNKS, {
          keyPath: ["transferId", "chunkIndex"],
        });
        chunkStore.createIndex("byTransfer", "transferId", { unique: false });
      }
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error("Failed to open IndexedDB"));
    };
  });

  return dbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export async function saveTransferRecord(
  record: PersistedTransferRecord
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_TRANSFERS, "readwrite");
  tx.objectStore(STORE_TRANSFERS).put({
    ...record,
    receivedCount: countChunksInRanges(record.receivedRanges),
    updatedAt: Date.now(),
  });
  await txDone(tx);
}

export async function getTransferRecord(
  transferId: string
): Promise<PersistedTransferRecord | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORE_TRANSFERS, "readonly");
  return reqToPromise<PersistedTransferRecord | undefined>(
    tx.objectStore(STORE_TRANSFERS).get(transferId)
  );
}

export async function listTransferRecords(): Promise<PersistedTransferRecord[]> {
  const db = await openDb();
  const tx = db.transaction(STORE_TRANSFERS, "readonly");
  const all = await reqToPromise<PersistedTransferRecord[]>(
    tx.objectStore(STORE_TRANSFERS).getAll()
  );
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveChunksBatch(
  transferId: string,
  chunks: Array<{ chunkIndex: number; data: ArrayBuffer }>,
  updatedRanges?: ChunkRange[],
  status?: TransferStatus
): Promise<void> {
  if (chunks.length === 0 && !updatedRanges) return;
  const db = await openDb();
  const stores = updatedRanges
    ? [STORE_CHUNKS, STORE_TRANSFERS]
    : [STORE_CHUNKS];
  const tx = db.transaction(stores, "readwrite");
  const chunkStore = tx.objectStore(STORE_CHUNKS);

  for (const chunk of chunks) {
    const entry: ChunkRecord = {
      transferId,
      chunkIndex: chunk.chunkIndex,
      data: chunk.data,
    };
    chunkStore.put(entry);
  }

  if (updatedRanges) {
    const transferStore = tx.objectStore(STORE_TRANSFERS);
    const existing = await reqToPromise<PersistedTransferRecord | undefined>(
      transferStore.get(transferId)
    );
    if (existing) {
      existing.receivedRanges = updatedRanges;
      existing.receivedCount = countChunksInRanges(updatedRanges);
      if (status) existing.status = status;
      existing.updatedAt = Date.now();
      transferStore.put(existing);
    }
  }

  await txDone(tx);
}

export async function getStoredChunkIndices(
  transferId: string
): Promise<number[]> {
  const db = await openDb();
  const tx = db.transaction(STORE_CHUNKS, "readonly");
  const store = tx.objectStore(STORE_CHUNKS);
  const range = IDBKeyRange.bound([transferId, 0], [transferId, Number.MAX_SAFE_INTEGER]);
  const keys = await reqToPromise<IDBValidKey[]>(store.getAllKeys(range));
  return keys
    .map((k) => (Array.isArray(k) ? Number(k[1]) : -1))
    .filter((idx) => idx >= 0);
}

export async function assembleTransferBlob(
  transferId: string,
  totalChunks: number,
  mimeType: string,
  onProgress?: (assembled: number, total: number) => void
): Promise<Blob> {
  if (totalChunks === 0) {
    onProgress?.(0, 0);
    return new Blob([], { type: mimeType || "application/octet-stream" });
  }
  const db = await openDb();
  const tx = db.transaction(STORE_CHUNKS, "readonly");
  const store = tx.objectStore(STORE_CHUNKS);
  const range = IDBKeyRange.bound([transferId, 0], [transferId, totalChunks - 1]);

  const parts: ArrayBuffer[] = new Array(totalChunks);
  let count = 0;

  await new Promise<void>((resolve, reject) => {
    const cursorReq = store.openCursor(range);
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) {
        resolve();
        return;
      }
      const record = cursor.value as ChunkRecord;
      if (record.chunkIndex >= 0 && record.chunkIndex < totalChunks) {
        parts[record.chunkIndex] = record.data;
        count++;
        if (onProgress && count % 32 === 0) {
          onProgress(count, totalChunks);
        }
      }
      cursor.continue();
    };
    cursorReq.onerror = () =>
      reject(cursorReq.error ?? new Error("Failed reading chunks for assembly"));
  });

  for (let i = 0; i < totalChunks; i++) {
    if (!parts[i]) {
      throw new Error(`Missing packet #${i} during file assembly`);
    }
  }

  onProgress?.(totalChunks, totalChunks);
  return new Blob(parts, { type: mimeType || "application/octet-stream" });
}

export async function deleteTransferData(transferId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_TRANSFERS, STORE_CHUNKS], "readwrite");
  tx.objectStore(STORE_TRANSFERS).delete(transferId);

  const chunkStore = tx.objectStore(STORE_CHUNKS);
  const range = IDBKeyRange.bound([transferId, 0], [transferId, Number.MAX_SAFE_INTEGER]);
  chunkStore.delete(range);

  await txDone(tx);
}

export async function clearChunksForTransfer(transferId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_CHUNKS, "readwrite");
  const range = IDBKeyRange.bound([transferId, 0], [transferId, Number.MAX_SAFE_INTEGER]);
  tx.objectStore(STORE_CHUNKS).delete(range);
  await txDone(tx);
}
