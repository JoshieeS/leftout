import { forgetStaleDrops, loadReceiverDrop } from './dropstore';

const DAY = 24 * 60 * 60 * 1000;
const INIT_TIMEOUT_MS = 10000; // older iPhones can take >3s to spin up the worker + OPFS

export type Sink = {
  kind: 'disk' | 'memory';
  sizes(ids: string[]): Promise<Record<string, number>>;
  open(id: string, offset: number): void;
  write(buf: ArrayBuffer): void;
  close(): Promise<void>;
  getFile(id: string, name: string, type: string): Promise<File | null>;
  dispose(): void;
};

export async function createSink(slug: string, onError: (msg: string) => void): Promise<Sink> {
  await sweep(slug);
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear our files
  return (await diskSink(slug, onError)) ?? memorySink();
}

// Delete drops older than 3 days, folders with no record, and folders from the old version.
async function sweep(keep: string) {
  try {
    if (!navigator.storage?.getDirectory) return;
    forgetStaleDrops(3 * DAY);
    const root = await navigator.storage.getDirectory();
    const doomed: string[] = [];
    const entries = (root as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries();
    for await (const [name] of entries) {
      if (name.startsWith('incoming-')) doomed.push(name);
      else if (name.startsWith('drop-')) {
        const s = name.slice(5);
        if (s !== keep && !loadReceiverDrop(s)) doomed.push(name);
      }
    }
    for (const n of doomed) await root.removeEntry(n, { recursive: true }).catch(() => {});
  } catch {
    // cleanup is best effort
  }
}

type Reply = { op?: string; ok?: boolean; message?: string; sizes?: Record<string, number> };

async function diskSink(slug: string, onError: (msg: string) => void): Promise<Sink | null> {
  if (typeof Worker === 'undefined' || !navigator.storage?.getDirectory) return null;

  const dirName = `drop-${slug}`;
  let worker: Worker;
  try {
    worker = new Worker('/sink-worker.js');
  } catch {
    return null;
  }
  const waiters: ((reply: Reply) => void)[] = [];
  let lastError = '';
  let dead = false;

  const failAll = (message: string) => {
    dead = true;
    onError(message);
    while (waiters.length) waiters.shift()!({ ok: false, message });
  };

  worker.onmessage = (e: MessageEvent<Reply>) => {
    if (e.data.op === 'error') {
      if (e.data.message !== lastError) onError(e.data.message ?? 'write failed'); // don't repeat the same error
      lastError = e.data.message ?? '';
      return;
    }
    waiters.shift()?.(e.data);
  };
  // A crashed worker used to leave every pending ask() hanging forever.
  worker.onerror = (e) => failAll(`storage worker crashed: ${e.message || 'unknown error'}`);

  const ask = (msg: object) =>
    new Promise<Reply>((resolve) => {
      if (dead) return resolve({ ok: false, message: 'storage worker is not running' });
      waiters.push(resolve);
      worker.postMessage(msg);
    });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Reply>((r) => (timer = setTimeout(() => r({ ok: false }), INIT_TIMEOUT_MS)));
  const ready = await Promise.race([ask({ op: 'init', dir: dirName }), timeout]);
  clearTimeout(timer);
  if (!ready.ok) {
    worker.terminate();
    return null;
  }

  return {
    kind: 'disk',
    async sizes(ids) {
      return (await ask({ op: 'sizes', ids })).sizes ?? {};
    },
    open(id, offset) {
      lastError = '';
      worker.postMessage({ op: 'open', id, offset });
    },
    write(buf) {
      worker.postMessage({ op: 'write', buf }, [buf]); // hand over without copying
    },
    async close() {
      const reply = await ask({ op: 'close' });
      if (!reply.ok) throw new Error(reply.message || 'could not finish writing the file');
    },
    async getFile(id, name, type) {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle(dirName);
        const f = await (await dir.getFileHandle(id)).getFile();
        return new File([f], name, { type, lastModified: f.lastModified });
      } catch {
        return null;
      }
    },
    dispose() {
      dead = true;
      worker.terminate();
    },
  };
}

// Fallback when disk storage isn't available: works, but forgets everything on reload.
function memorySink(): Sink {
  const store = new Map<string, ArrayBuffer[]>();
  let current = '';
  const size = (id: string) => (store.get(id) ?? []).reduce((s, b) => s + b.byteLength, 0);

  return {
    kind: 'memory',
    async sizes(ids) {
      return Object.fromEntries(ids.map((id) => [id, size(id)]));
    },
    open(id, offset) {
      // Keep exactly `offset` bytes (the old version could keep fewer, and the next write landed in the wrong place).
      const kept: ArrayBuffer[] = [];
      let n = 0;
      for (const b of store.get(id) ?? []) {
        if (n >= offset) break;
        const take = Math.min(b.byteLength, offset - n);
        kept.push(take === b.byteLength ? b : b.slice(0, take));
        n += take;
      }
      store.set(id, kept);
      current = id;
    },
    write(buf) {
      store.get(current)?.push(buf);
    },
    async close() {},
    async getFile(id, name, type) {
      const parts = store.get(id);
      return parts ? new File(parts, name, { type }) : null;
    },
    dispose() {
      store.clear();
    },
  };
}
