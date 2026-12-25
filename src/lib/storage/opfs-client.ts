interface WorkerReply {
  id: number;
  ok: boolean;
  file?: File;
  error?: string;
}

class OpfsStorageClient {
  private worker: Worker | null = null;
  private reqId = 0;
  private pending = new Map<
    number,
    { resolve: (r: WorkerReply) => void; reject: (err: Error) => void }
  >();
  private disabled = false;

  isSupported(): boolean {
    if (this.disabled) return false;
    return (
      typeof window !== "undefined" &&
      typeof Worker !== "undefined" &&
      typeof navigator !== "undefined" &&
      Boolean(navigator.storage?.getDirectory)
    );
  }

  private getWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL("./opfs.worker.ts", import.meta.url));
      this.worker.onmessage = (event: MessageEvent<WorkerReply>) => {
        const reply = event.data;
        const entry = this.pending.get(reply.id);
        if (!entry) return;
        this.pending.delete(reply.id);
        if (reply.ok) {
          entry.resolve(reply);
        } else {
          entry.reject(new Error(reply.error || "OPFS operation failed"));
        }
      };
      this.worker.onerror = () => {
        this.disabled = true;
        for (const entry of this.pending.values()) {
          entry.reject(new Error("OPFS worker failed"));
        }
        this.pending.clear();
      };
    }
    return this.worker;
  }

  private call(
    payload: Record<string, unknown>,
    transferables: Transferable[] = []
  ): Promise<WorkerReply> {
    if (!this.isSupported()) {
      return Promise.reject(new Error("OPFS unavailable"));
    }
    const id = ++this.reqId;
    const worker = this.getWorker();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, ...payload }, transferables);
    });
  }

  async open(
    transferId: string,
    fileSize: number,
    resume: boolean
  ): Promise<boolean> {
    if (!this.isSupported()) return false;
    try {
      await this.call({ cmd: "OPEN", transferId, fileSize, resume });
      return true;
    } catch {
      this.disabled = true;
      return false;
    }
  }

  async writeBatch(
    transferId: string,
    writes: Array<{ offset: number; data: ArrayBuffer }>
  ): Promise<void> {
    if (writes.length === 0) return;
    const transferables = writes.map((w) => w.data);
    await this.call({ cmd: "WRITE_BATCH", transferId, writes }, transferables);
  }

  async flush(transferId: string): Promise<void> {
    if (!this.isSupported()) return;
    await this.call({ cmd: "FLUSH", transferId }).catch(() => undefined);
  }

  async finalizeGetFile(transferId: string, fileSize: number): Promise<File> {
    const reply = await this.call({
      cmd: "FINALIZE_GET_FILE",
      transferId,
      fileSize,
    });
    if (!reply.file) {
      throw new Error("OPFS did not return assembled file");
    }
    return reply.file;
  }

  async remove(transferId: string): Promise<void> {
    if (!this.isSupported()) return;
    await this.call({ cmd: "DELETE", transferId }).catch(() => undefined);
  }
}

export const opfsClient = new OpfsStorageClient();
