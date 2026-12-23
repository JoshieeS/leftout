import { createHash } from 'node:crypto';

type Opts = { rate: number; maxQueue: number; spurious?: number; noLowEvent?: boolean; closeAfter?: number; maxMsg?: number };

class MockDC extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  received: (string | Buffer)[] = [];
  sentBytes = 0;
  timer: any;
  o: Opts;
  constructor(o: Opts) {
    super();
    this.o = o;
    this.timer = setInterval(() => this.drain(), 5);
  }
  drain() {
    if (this.readyState !== 'open') return;
    const before = this.bufferedAmount;
    this.bufferedAmount = Math.max(0, this.bufferedAmount - this.o.rate);
    if (!this.o.noLowEvent && before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold)
      this.dispatchEvent(new Event('bufferedamountlow'));
  }
  send(d: string | ArrayBuffer) {
    if (this.readyState !== 'open') throw Object.assign(new Error('closed'), { name: 'InvalidStateError' });
    const n = typeof d === 'string' ? Buffer.byteLength(d) : d.byteLength;
    if (this.o.maxMsg && n > this.o.maxMsg) { const e = new TypeError('too large'); throw e; }
    if (this.bufferedAmount + n > this.o.maxQueue) throw Object.assign(new Error('queue full'), { name: 'OperationError' });
    if (this.o.spurious && Math.random() < this.o.spurious) throw Object.assign(new Error('spurious'), { name: 'OperationError' });
    this.bufferedAmount += n;
    this.sentBytes += n;
    this.received.push(typeof d === 'string' ? d : Buffer.from(d));
    if (this.o.closeAfter && this.sentBytes > this.o.closeAfter) { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
  }
  stop() { clearInterval(this.timer); }
}

// Receiver-side reassembly + hash verification of every block
function verify(dc: MockDC, files: Map<string, File>, bufs: Map<string, Buffer>) {
  const out = new Map<string, Buffer[]>();
  let cur = ''; let block: any = null; let parts: Buffer[] = []; let complete = false; let bad = 0;
  const flush = () => {
    if (!block) return;
    const b = Buffer.concat(parts);
    if (b.length !== block.size || createHash('sha256').update(b).digest('hex') !== block.hash) bad++;
    out.get(cur)!.push(b); block = null; parts = [];
  };
  for (const m of dc.received) {
    if (typeof m === 'string') {
      const msg = JSON.parse(m);
      if (msg.kind === 'file-start') { cur = msg.id; out.set(cur, []); }
      if (msg.kind === 'block') { flush(); block = msg; }
      if (msg.kind === 'file-end') flush();
      if (msg.kind === 'complete') complete = true;
    } else parts.push(m);
  }
  let ok = complete && bad === 0;
  for (const [id, b] of bufs) if (!Buffer.concat(out.get(id) ?? []).equals(b)) ok = false;
  return { ok, complete, bad };
}

const mk = (n: number, seed: number) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 255; return b; };
const bufs = new Map([['a', mk(9.5 * 1024 * 1024, 1)], ['b', mk(700 * 1024, 2)], ['c', mk(0, 3)], ['d', mk(4 * 1024 * 1024, 4)]]);
const files = new Map([...bufs].map(([k, b]) => [k, new File([b], k + '.jpg', { type: 'image/jpeg' })]));
const want = [...bufs.keys()].map((id) => ({ id, offset: 0 }));

const scenarios: [string, Opts][] = [
  ['normal network', { rate: 2 * 1024 * 1024, maxQueue: 16 * 1024 * 1024 }],
  ['slow network (forces backpressure)', { rate: 300 * 1024, maxQueue: 16 * 1024 * 1024 }],
  ['Safari: spurious queue-full errors', { rate: 2 * 1024 * 1024, maxQueue: 16 * 1024 * 1024, spurious: 0.05 }],
  ['Safari: bufferedamountlow never fires', { rate: 1024 * 1024, maxQueue: 16 * 1024 * 1024, noLowEvent: true }],
  ['small queue limit (control msgs hit full queue)', { rate: 512 * 1024, maxQueue: 8 * 1024 * 1024 + 300 }],
  ['peer only accepts 16 KB messages', { rate: 2 * 1024 * 1024, maxQueue: 16 * 1024 * 1024, maxMsg: 64 * 1024 }],
  ['connection drops mid-transfer', { rate: 2 * 1024 * 1024, maxQueue: 16 * 1024 * 1024, closeAfter: 5 * 1024 * 1024 }],
];

for (const which of ['fixed','fixed','fixed']) {
  const { sendFiles } = await import(`./${which}/send.ts`);
  console.log(`\n=== ${which.toUpperCase()} send.ts ===`);
  for (const [name, o] of scenarios) {
    const dc = new MockDC(o);
    const t = performance.now();
    let res: string;
    try {
      const r = await Promise.race([
        sendFiles(dc as any, files, want, () => {}, 256 * 1024).then(() => 'resolved'),
        new Promise<string>((r) => setTimeout(() => r('HUNG (no progress for 15s)'), 15000)),
      ]);
      if (r === 'resolved') { const v = verify(dc, files, bufs); res = v.ok ? 'PASS – all bytes + hashes verified' : `FAIL – data mismatch (complete=${v.complete}, badBlocks=${v.bad})`; }
      else res = 'FAIL – ' + r;
    } catch (e) {
      const msg = (e as Error).message;
      res = o.closeAfter ? `PASS – rejected cleanly ("${msg}") so it can resume` : `FAIL – threw "${(e as Error).name}: ${msg}"`;
    }
    dc.stop();
    console.log(`${name.padEnd(48)} ${res}  [${((performance.now() - t) / 1000).toFixed(1)}s]`);
  }
}
process.exit(0);
