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

/** True when running inside the Capacitor native app (iOS/Android). */
export function isNativeApp(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as any).Capacitor;
  return !!cap?.isNativePlatform?.();
}

/** Chrome / Edge on desktop: can write straight into a user-chosen folder. */
export function canPickFolder(): boolean {
  return typeof window !== 'undefined' && typeof (window as any).showDirectoryPicker === 'function' && !isAndroid();
}

export type SaveMode = 'native' | 'share' | 'folder' | 'download';

/** Best save method for this device. */
export function bestSaveMode(): SaveMode {
  if (isNativeApp()) return 'native';
  if (isIOS()) return 'share';
  if (canPickFolder()) return 'folder';
  return 'download';
}

/**
 * iOS only shows "Save Image / Save Video / Save N Items" (→ Photos) when every file has a real
 * image/* or video/* MIME type. Re-tag files whose type is empty/generic by extension.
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

/**
 * Count/size batches, then split any batch the browser refuses until canShare() accepts it.
 * iOS Safari loads every shared file into memory for the share sheet; big batches (e.g. 640 MB)
 * crash the tab ("A problem repeatedly occurred"). Keep rounds small; a file larger than
 * maxBytes gets a round of its own.
 */
export function makeShareBatches<T extends { file: File }>(
  items: T[],
  maxCount = 8,
  maxBytes = 150 * 1024 * 1024
): T[][] {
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
 * Android / desktop fallback: browser downloads. On Android these land in /Download, which
 * Gallery and Google Photos index automatically. Chrome asks once to "allow multiple downloads".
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

/** Avoid overwriting: "IMG_1.jpg" → "IMG_1 (2).jpg" if it already exists in the folder. */
async function uniqueName(dir: any, name: string): Promise<string> {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? name : `${base} (${n})${ext}`;
    try {
      await dir.getFileHandle(candidate); // exists → try next
    } catch {
      return candidate;
    }
  }
  return `${base}-${Date.now()}${ext}`;
}

/**
 * Desktop Chrome / Edge: ask for a folder once, then stream every file straight to disk.
 * Must be called directly from a click (showDirectoryPicker needs a user gesture).
 * Returns the ids that were written.
 */
export async function saveToFolder<T extends { id: string; file: File }>(
  items: T[],
  onEach?: (done: number) => void
): Promise<string[]> {
  const dir = await (window as any).showDirectoryPicker({ mode: 'readwrite', startIn: 'pictures' });
  const done: string[] = [];
  for (const it of items) {
    const handle = await dir.getFileHandle(await uniqueName(dir, it.file.name), { create: true });
    const writable = await handle.createWritable();
    try {
      await it.file.stream().pipeTo(writable); // closes the writable when finished
    } catch (e) {
      try { await writable.abort(); } catch { /* already closed */ }
      throw e;
    }
    done.push(it.id);
    onEach?.(done.length);
  }
  return done;
}

/* ------------------------------------------------------------------------------------------ */
/* Native app (Capacitor): save directly into Photos (iOS) / Gallery (Android).                */
/* Packages are imported lazily so the normal web build never loads them.                      */
/* ------------------------------------------------------------------------------------------ */

async function blobToBase64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Write in 3 MB chunks (keeps memory low for big videos), then hand the file to Photos/Gallery. */
export async function saveNative(file: File): Promise<void> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const { Media } = await import('@capacitor-community/media');

  const safe = file.name.replace(/[^\w.\- ]+/g, '_');
  const path = `incoming/${Date.now()}-${safe}`;
  const CHUNK = 3 * 1024 * 1024; // multiple of 3 → base64 chunks concatenate cleanly
  try {
    if (file.size === 0) {
      await Filesystem.writeFile({ path, data: '', directory: Directory.Cache, recursive: true });
    }
    for (let off = 0; off < file.size; off += CHUNK) {
      const data = await blobToBase64(file.slice(off, off + CHUNK));
      if (off === 0) await Filesystem.writeFile({ path, data, directory: Directory.Cache, recursive: true });
      else await Filesystem.appendFile({ path, data, directory: Directory.Cache });
    }
    const { uri } = await Filesystem.getUri({ path, directory: Directory.Cache });
    if (file.type.startsWith('video/')) await Media.saveVideo({ path: uri } as any);
    else await Media.savePhoto({ path: uri } as any);
  } finally {
    try { await Filesystem.deleteFile({ path, directory: Directory.Cache }); } catch { /* not created */ }
  }
}

export async function saveAllNative<T extends { id: string; file: File }>(
  items: T[],
  onEach?: (done: number) => void
): Promise<{ saved: string[]; failed: string[] }> {
  const saved: string[] = [];
  const failed: string[] = [];
  for (const it of items) {
    try {
      await saveNative(it.file);
      saved.push(it.id);
    } catch {
      failed.push(it.id);
    }
    onEach?.(saved.length + failed.length);
  }
  return { saved, failed };
}
