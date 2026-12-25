/// <reference lib="webworker" />

type WorkerRequest =
  | {
      id: number;
      cmd: "OPEN";
      transferId: string;
      fileSize: number;
      resume: boolean;
    }
  | {
      id: number;
      cmd: "WRITE_BATCH";
      transferId: string;
      writes: Array<{ offset: number; data: ArrayBuffer }>;
    }
  | {
      id: number;
      cmd: "FLUSH";
      transferId: string;
    }
  | {
      id: number;
      cmd: "FINALIZE_GET_FILE";
      transferId: string;
      fileSize: number;
    }
  | {
      id: number;
      cmd: "DELETE";
      transferId: string;
    };

const handles = new Map<string, FileSystemSyncAccessHandle>();
const fileHandles = new Map<string, FileSystemFileHandle>();
let rootDirPromise: Promise<FileSystemDirectoryHandle> | null = null;

function safePartName(transferId: string): string {
  return `${transferId.replace(/[^a-zA-Z0-9_-]/g, "_")}.part`;
}

async function getWorkDir(): Promise<FileSystemDirectoryHandle> {
  if (!rootDirPromise) {
    rootDirPromise = (async () => {
      const root = await navigator.storage.getDirectory();
      return root.getDirectoryHandle("lanpulse-rx", { create: true });
    })();
  }
  return rootDirPromise;
}

async function ensureOpenHandle(
  transferId: string,
  fileSize?: number,
  resume = true
): Promise<FileSystemSyncAccessHandle> {
  const existing = handles.get(transferId);
  if (existing) return existing;

  const dir = await getWorkDir();
  const fh = await dir.getFileHandle(safePartName(transferId), {
    create: true,
  });

  if (typeof fh.createSyncAccessHandle !== "function") {
    throw new Error("OPFS createSyncAccessHandle is unavailable");
  }

  const sync = await fh.createSyncAccessHandle();
  if (!resume) {
    sync.truncate(0);
  } else if (typeof fileSize === "number" && sync.getSize() > fileSize) {
    sync.truncate(fileSize);
  }

  fileHandles.set(transferId, fh);
  handles.set(transferId, sync);
  return sync;
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.cmd === "OPEN") {
      await ensureOpenHandle(msg.transferId, msg.fileSize, msg.resume);
      self.postMessage({ id: msg.id, ok: true });
      return;
    }

    if (msg.cmd === "WRITE_BATCH") {
      const sync = await ensureOpenHandle(msg.transferId);
      for (const w of msg.writes) {
        sync.write(new Uint8Array(w.data), { at: w.offset });
      }
      self.postMessage({ id: msg.id, ok: true });
      return;
    }

    if (msg.cmd === "FLUSH") {
      const sync = handles.get(msg.transferId);
      if (sync) {
        sync.flush();
      }
      self.postMessage({ id: msg.id, ok: true });
      return;
    }

    if (msg.cmd === "FINALIZE_GET_FILE") {
      const sync = handles.get(msg.transferId);
      if (sync) {
        sync.truncate(msg.fileSize);
        sync.flush();
        sync.close();
        handles.delete(msg.transferId);
      }

      let fh = fileHandles.get(msg.transferId);
      if (!fh) {
        const dir = await getWorkDir();
        fh = await dir.getFileHandle(safePartName(msg.transferId), {
          create: false,
        });
      }

      const file = await fh.getFile();
      fileHandles.delete(msg.transferId);
      self.postMessage({ id: msg.id, ok: true, file });
      return;
    }

    if (msg.cmd === "DELETE") {
      const sync = handles.get(msg.transferId);
      if (sync) {
        try {
          sync.close();
        } catch {
          // ignore
        }
        handles.delete(msg.transferId);
      }
      fileHandles.delete(msg.transferId);
      const dir = await getWorkDir();
      await dir.removeEntry(safePartName(msg.transferId)).catch(() => undefined);
      self.postMessage({ id: msg.id, ok: true });
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : "OPFS worker error",
    });
  }
};
