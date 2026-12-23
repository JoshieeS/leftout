import { BLOCK, type Msg, type Want } from './protocol';
import { sha256Hex } from './hash';

const HIGH_WATER = 8 * 1024 * 1024; // stay well under Chrome's ~16 MB queue limit
const LOW_WATER = 2 * 1024 * 1024;
const SAFE_CHUNK = 16 * 1024;
const POLL_MS = 100; // Safari sometimes never fires 'bufferedamountlow', so we also poll
const STALL_MS = 30_000; // nothing drained for this long = the link is dead

export type SendStats = { waitMs: number; totalMs: number; chunk: number; bytes: number };
type Log = (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void;

/**
 * Resolves once the send queue is at or below `target` bytes.
 * - Resolves immediately if there is already room (the old version waited for an event
 *   that never comes in that case, which hung the transfer forever).
 * - Listens for 'bufferedamountlow' AND polls, because iOS Safari can miss the event.
 * - Rejects if the channel closes/errors, or if nothing drains for STALL_MS.
 */
export function waitForBuffer(dc: RTCDataChannel, target = dc.bufferedAmountLowThreshold): Promise<void> {
  if (dc.readyState !== 'open') return Promise.reject(new Error('channel closed'));
  if (dc.bufferedAmount <= target) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    let last = dc.bufferedAmount;
    let lastMove = Date.now();

    const finish = (err?: Error) => {
      clearInterval(timer);
      dc.removeEventListener('bufferedamountlow', check);
      dc.removeEventListener('close', onClose);
      dc.removeEventListener('error', onClose);
      if (err) reject(err);
      else resolve();
    };
    const onClose = () => finish(new Error('channel closed'));
    function check() {
      if (dc.readyState !== 'open') return finish(new Error('channel closed'));
      const now = dc.bufferedAmount;
      if (now <= target) return finish();
      if (now !== last) {
        last = now;
        lastMove = Date.now();
      } else if (Date.now() - lastMove > STALL_MS) {
        finish(new Error('connection stalled'));
      }
    }

    dc.addEventListener('bufferedamountlow', check);
    dc.addEventListener('close', onClose);
    dc.addEventListener('error', onClose);
    const timer = setInterval(check, POLL_MS);
  });
}

/**
 * Send one message (JSON control message or binary piece) with backpressure.
 * Control messages used to bypass flow control and could throw "queue full" mid-transfer.
 */
async function sendWithRoom(
  dc: RTCDataChannel,
  data: string | ArrayBuffer,
  onWait?: (ms: number) => void,
  signal?: AbortSignal
) {
  const size = typeof data === 'string' ? data.length * 3 : data.byteLength; // worst-case UTF-8
  for (let attempt = 0; attempt < 20; attempt++) {
    if (signal?.aborted) throw new DOMException('replaced by a newer request', 'AbortError');
    if (dc.readyState !== 'open') throw new Error('channel closed');
    if (dc.bufferedAmount + size > HIGH_WATER) {
      const t = performance.now();
      await waitForBuffer(dc, LOW_WATER);
      onWait?.(performance.now() - t);
    }
    try {
      dc.send(data as ArrayBuffer);
      return;
    } catch (err) {
      const e = err as DOMException;
      if (e?.name !== 'OperationError') throw err;
      // Queue full (or Safari's spurious error): wait until it's genuinely empty-ish, then retry.
      const t = performance.now();
      await waitForBuffer(dc, attempt < 3 ? LOW_WATER : 0);
      if (dc.bufferedAmount === 0) await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
      onWait?.(performance.now() - t);
    }
  }
  throw new Error('send queue stayed full');
}

export function sendCtl(dc: RTCDataChannel, msg: Msg) {
  return sendWithRoom(dc, JSON.stringify(msg));
}

// Read and fingerprint the next block while the current one is being sent.
function prepare(file: File, offset: number) {
  const p = file
    .slice(offset, offset + BLOCK)
    .arrayBuffer()
    .then(async (buf) => ({ buf, hash: await sha256Hex(buf) }));
  p.catch(() => {});
  return p;
}

export async function sendFiles(
  dc: RTCDataChannel,
  files: Map<string, File>,
  want: Want[],
  onProgress: (doneBytes: number) => void,
  initialChunk: number,
  log?: Log,
  signal?: AbortSignal
): Promise<SendStats> {
  dc.bufferedAmountLowThreshold = LOW_WATER;
  const t0 = performance.now();
  let chunk = initialChunk;
  let waitMs = 0;
  let bytes = 0;
  let done = want.reduce((s, w) => s + w.offset, 0); // what the receiver already had
  const onWait = (ms: number) => (waitMs += ms);
  const send = (data: string | ArrayBuffer) => sendWithRoom(dc, data, onWait, signal);

  for (const w of want) {
    const file = files.get(w.id);
    if (!file) {
      log?.(`receiver asked for an unknown file (${w.id})`, 'warn');
      continue;
    }
    // Offsets must sit on a block boundary, otherwise block hashes never match on the receiver.
    const start = Math.min(Math.max(0, Math.floor(w.offset / BLOCK) * BLOCK), file.size);
    if (start !== w.offset) done -= w.offset - start;
    await send(JSON.stringify({ kind: 'file-start', id: w.id, offset: start } satisfies Msg));

    let next = start < file.size ? prepare(file, start) : null;
    for (let offset = start; offset < file.size; offset += BLOCK) {
      let block: { buf: ArrayBuffer; hash: string };
      try {
        block = await next!;
      } catch (err) {
        // iOS can invalidate a File picked long ago (e.g. after backgrounding)
        throw new Error(`could not read ${file.name}: ${(err as Error).message} · re-select the files`);
      }
      const { buf, hash } = block;
      next = offset + BLOCK < file.size ? prepare(file, offset + BLOCK) : null;

      await send(JSON.stringify({ kind: 'block', id: w.id, offset, size: buf.byteLength, hash } satisfies Msg));

      let p = 0;
      while (p < buf.byteLength) {
        const piece = buf.slice(p, p + chunk);
        try {
          await send(piece);
        } catch (err) {
          if ((err as Error).name === 'TypeError' && chunk > SAFE_CHUNK) {
            chunk = SAFE_CHUNK;
            log?.(`chunk rejected as too large · falling back to ${SAFE_CHUNK / 1024} KB`, 'warn');
            continue; // re-slice at the smaller size
          }
          throw err;
        }
        p += piece.byteLength;
        bytes += piece.byteLength;
        done += piece.byteLength;
        onProgress(done);
      }
    }
    await send(JSON.stringify({ kind: 'file-end', id: w.id } satisfies Msg));
  }

  await send(JSON.stringify({ kind: 'complete' } satisfies Msg));

  // Don't report success until everything has actually left the queue.
  const tw = performance.now();
  await waitForBuffer(dc, 0);
  waitMs += performance.now() - tw;

  return { waitMs, totalMs: performance.now() - t0, chunk, bytes };
}
