import { typeOf } from './protocol';

export function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) // iPad in desktop mode
  );
}

export const isAndroid = () => typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);

export const isMedia = (f: File) => f.type.startsWith('image/') || f.type.startsWith('video/');

/**
 * iOS only shows "Save Image / Save Video / Save N Items" (→ Photos) when every file has a real
 * image/* or video/* MIME type. Files from OPFS or with HEIC/MOV extensions often arrive with an
 * empty or generic type, which turns the button into "Save to Files". Re-tag them by extension.
 */
export function withMediaType(file: File): File {
  const type = file.type && file.type !== 'application/octet-stream' ? file.type : typeOf(file.name, '');
  return type === file.type ? file : new File([file], file.name, { type, lastModified: file.lastModified });
}

export function canShareFiles(files: File[]): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.canShare !== 'function' || !files.length) return false;
  try {
    return navigator.canShare({ files });
  } catch {
    return false;
  }
}

/** Count/size batches, then split any batch the browser refuses until canShare() accepts it. */
export function makeShareBatches<T extends { file: File }>(items: T[], maxCount = 30, maxBytes = 1024 ** 3): T[][] {
  const out: T[][] = [];
  const split = (batch: T[]) => {
    if (batch.length <= 1 || canShareFiles(batch.map((i) => i.file))) out.push(batch);
    else {
      const mid = Math.ceil(batch.length / 2);
      split(batch.slice(0, mid));
      split(batch.slice(mid));
    }
  };
  makeBatches(items, maxCount, maxBytes).forEach(split);
  return out;
}

export function makeBatches<T extends { file: File }>(items: T[], maxCount = 10, maxBytes = 250 * 1024 * 1024): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const it of items) {
    if (cur.length && (cur.length >= maxCount || bytes + it.file.size > maxBytes)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(it);
    bytes += it.file.size;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Android / desktop: browser downloads. On Android these land in /Download, which the
 * Gallery and Google Photos index automatically (Photos → Library → Download).
 * Chrome asks once to "allow multiple downloads" – the user must accept that prompt.
 */
export async function downloadAll(items: { file: File; url: string }[], onEach?: (done: number) => void) {
  let n = 0;
  for (const i of items) {
    const a = document.createElement('a');
    a.href = i.url;
    a.download = i.file.name;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    onEach?.(++n);
    await new Promise((r) => setTimeout(r, 700)); // shorter gaps get dropped by Chrome on Android
  }
}
