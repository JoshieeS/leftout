/**
 * Adaptive transfer tuning.
 * 1. Both peers send their capabilities right after the data channel opens.
 * 2. Both run negotiate(mine, theirs) → identical starting plan.
 * 3. The sender grows its window while the buffer drains cleanly and halves it when
 *    the receiver reports it is falling behind on disk writes.
 */
export type Caps = {
  os: 'ios' | 'android' | 'windows' | 'mac' | 'linux' | 'other';
  browser: 'safari' | 'chrome' | 'firefox' | 'edge' | 'other';
  maxMsg: number;
  memGB: number;
  opfs: boolean;
  relay: boolean;
  native: boolean;
};

export type Plan = { chunk: number; window: number; maxWindow: number; label: string };

const KB = 1024;
const MB = 1024 * KB;
const MIN_CHUNK = 16 * KB;
const MAX_CHUNK = 256 * KB;
const SAFE_CHUNK = 64 * KB; // accepted by every current browser

export function detectOS(): Caps['os'] {
  const ua = navigator.userAgent;
  if (/iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Mac OS X/i.test(ua)) return 'mac';
  if (/Linux/i.test(ua)) return 'linux';
  return 'other';
}

export function detectBrowser(): Caps['browser'] {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'edge';
  if (/Firefox|FxiOS/.test(ua)) return 'firefox';
  if (/Chrome|CriOS/.test(ua)) return 'chrome';
  if (/Safari/.test(ua)) return 'safari';
  return 'other';
}

/** True if the selected ICE candidate pair goes through a TURN relay. */
export async function isRelayed(pc: RTCPeerConnection): Promise<boolean> {
  try {
    const stats = await pc.getStats();
    let relay = false;
    stats.forEach((r: any) => {
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) {
        const l = stats.get(r.localCandidateId) as any;
        const rm = stats.get(r.remoteCandidateId) as any;
        if (l?.candidateType === 'relay' || rm?.candidateType === 'relay') relay = true;
      }
    });
    return relay;
  } catch {
    return false;
  }
}

export async function myCaps(pc: RTCPeerConnection): Promise<Caps> {
  const sctpMax = (pc as any).sctp?.maxMessageSize;
  const maxMsg = Number.isFinite(sctpMax) && sctpMax > 0 ? Math.min(sctpMax, MAX_CHUNK) : SAFE_CHUNK;
  return {
    os: detectOS(),
    browser: detectBrowser(),
    maxMsg,
    memGB: (navigator as any).deviceMemory ?? 4,
    opfs: typeof navigator.storage?.getDirectory === 'function',
    relay: await isRelayed(pc),
    native: !!(window as any).Capacitor?.isNativePlatform?.(),
  };
}

/** Validate caps received from the other peer (never trust remote input blindly). */
export function parseCaps(x: any): Caps | null {
  if (!x || typeof x !== 'object') return null;
  const n = (v: any, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
  return {
    os: ['ios', 'android', 'windows', 'mac', 'linux'].includes(x.os) ? x.os : 'other',
    browser: ['safari', 'chrome', 'firefox', 'edge'].includes(x.browser) ? x.browser : 'other',
    maxMsg: Math.min(n(x.maxMsg, SAFE_CHUNK), MAX_CHUNK),
    memGB: n(x.memGB, 4),
    opfs: !!x.opfs,
    relay: !!x.relay,
    native: !!x.native,
  };
}

/** Deterministic: both peers get the same plan from the same two caps. */
export function negotiate(a: Caps, b: Caps): Plan {
  const relay = a.relay || b.relay;
  const constrained = [a, b].some((c) => c.os === 'ios' || c.browser === 'safari' || c.memGB <= 2 || !c.opfs);

  let chunk = Math.min(a.maxMsg, b.maxMsg, MAX_CHUNK);
  if (constrained) chunk = Math.min(chunk, SAFE_CHUNK);
  if (relay) chunk = Math.min(chunk, 32 * KB);
  chunk = Math.max(MIN_CHUNK, chunk);

  const maxWindow = relay ? 1 * MB : constrained ? 4 * MB : 16 * MB;
  const label = `${a.os}→${b.os} · ${relay ? 'relay' : 'direct'} · ${Math.round(chunk / KB)} KB chunks`;
  return { chunk, window: Math.min(maxWindow, chunk * 16), maxWindow, label };
}

export type Sender = {
  readonly chunk: number;
  readonly window: number;
  onReceiverLag(): void;
  /** Wait until there is room in the send buffer before sending more. */
  ready(): Promise<void>;
  sendFile(
    file: File,
    header: (offset: number, len: number) => ArrayBuffer | string | null,
    onProgress?: (sent: number) => void
  ): Promise<void>;
};

export function createSender(dc: RTCDataChannel, plan: Plan): Sender {
  let chunk = plan.chunk;
  let window = plan.window;
  dc.bufferedAmountLowThreshold = Math.floor(window / 2);

  const drained = () =>
    new Promise<void>((res, rej) => {
      if (dc.bufferedAmount <= dc.bufferedAmountLowThreshold) return res();
      const cleanup = () => {
        dc.removeEventListener('bufferedamountlow', ok);
        dc.removeEventListener('close', bad);
      };
      const ok = () => { cleanup(); res(); };
      const bad = () => { cleanup(); rej(new Error('channel closed')); };
      dc.addEventListener('bufferedamountlow', ok);
      dc.addEventListener('close', bad);
    });

  const ready = async () => {
    if (dc.bufferedAmount > window) {
      await drained();
      window = Math.min(plan.maxWindow, window + chunk); // additive increase
      dc.bufferedAmountLowThreshold = Math.floor(window / 2);
    }
  };

  return {
    get chunk() { return chunk; },
    get window() { return window; },
    onReceiverLag() {
      window = Math.max(chunk * 4, Math.floor(window / 2)); // multiplicative decrease
      dc.bufferedAmountLowThreshold = Math.floor(window / 2);
    },
    ready,
    async sendFile(file, header, onProgress) {
      let offset = 0;
      while (offset < file.size) {
        if (dc.readyState !== 'open') throw new Error('channel closed');
        await ready();
        const len = Math.min(chunk, file.size - offset);
        const h = header(offset, len);
        if (h !== null) dc.send(h as any);
        dc.send(await file.slice(offset, offset + len).arrayBuffer());
        offset += len;
        onProgress?.(offset);
      }
      await drained();
    },
  };
}

/**
 * Receiver side: call received(bytes) when data arrives and written(bytes) after it hits storage.
 * Sends {type:'slow'} (max once per second) if writes fall too far behind.
 */
export function createLagMonitor(sendControl: (msg: object) => void, limit = 8 * MB) {
  let rx = 0;
  let wr = 0;
  let last = 0;
  const check = () => {
    const now = Date.now();
    if (rx - wr > limit && now - last > 1000) {
      last = now;
      sendControl({ type: 'slow' });
    }
  };
  return {
    received(n: number) { rx += n; check(); },
    written(n: number) { wr += n; },
  };
}
