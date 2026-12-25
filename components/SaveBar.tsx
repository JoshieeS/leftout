'use client';
import { useEffect, useMemo, useState } from 'react';
import { formatBytes } from '@/lib/format';
import { loadSaved, markSaved } from '@/lib/dropstore';
import {
  bestSaveMode,
  downloadAll,
  isAndroid,
  isMedia,
  makeShareBatches,
  saveAllNative,
  saveToFolder,
  withMediaType,
  type SaveMode,
} from '@/lib/saveToDevice';

type Item = { id: string; file: File; url: string };

const BIG_FILE = 400 * 1024 * 1024;

export function SaveBar({ items, slug, ready }: { items: Item[]; slug: string; ready: boolean }) {
  const [saved, setSaved] = useState<Set<string>>(() => loadSaved(slug));
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [early, setEarly] = useState(false); // user chose to save before the transfer finished
  const [error, setError] = useState('');
  const [savedRounds, setSavedRounds] = useState(0);
  const [mode, setMode] = useState<SaveMode>('download');

  // Detect on the client only (avoids hydration mismatch).
  useEffect(() => setMode(bestSaveMode()), []);

  const pending = useMemo(
    () => items.filter((i) => !saved.has(i.id)).map((i) => ({ ...i, file: withMediaType(i.file) })),
    [items, saved]
  );

  // iOS web: photos/videos first (→ Photos), documents separately (→ Files), in small rounds.
  const batches = useMemo(() => {
    if (mode !== 'share') return [];
    const media = pending.filter((i) => isMedia(i.file));
    const docs = pending.filter((i) => !isMedia(i.file));
    return [...makeShareBatches(media), ...makeShareBatches(docs)];
  }, [mode, pending]);
  const next = batches[0] ?? [];

  const mark = (ids: string[]) => {
    if (!ids.length) return;
    setSaved((prev) => {
      const n = new Set(prev);
      ids.forEach((id) => n.add(id));
      markSaved(slug, n);
      return n;
    });
  };

  async function share() {
    setError('');
    try {
      // Must be the first await: iOS only allows the share sheet straight after a tap.
      await navigator.share({ files: next.map((i) => i.file) });
      mark(next.map((i) => i.id));
      setSavedRounds((n) => n + 1);
    } catch (e) {
      const name = (e as Error).name;
      if (name === 'AbortError') return; // user closed the sheet
      if (name === 'NotAllowedError') setError('iPhone blocked the save screen. Tap the button again.');
      else setError(`Saving failed (${name}). Tap again, or tap a single file below to save it alone.`);
    }
  }

  function downloadBig() {
    const it = next[0];
    const a = document.createElement('a');
    a.href = it.url;
    a.download = it.file.name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    mark([it.id]);
    setSavedRounds((n) => n + 1);
  }

  async function run() {
    setError('');
    setBusy(true);
    setProgress(0);
    try {
      if (mode === 'native') {
        const { saved: ok, failed } = await saveAllNative(pending, setProgress);
        mark(ok);
        if (failed.length) setError(`${failed.length} item(s) could not be saved. Tap Save again to retry.`);
      } else if (mode === 'folder') {
        const ok = await saveToFolder(pending, setProgress);
        mark(ok);
      } else {
        await downloadAll(pending, setProgress);
        mark(pending.map((i) => i.id));
      }
    } catch (e) {
      const name = (e as Error).name;
      if (name === 'AbortError') return; // closed the folder picker
      if (mode === 'folder') {
        // Fall back to normal downloads if folder access was refused.
        setError('Could not use that folder. Downloading instead…');
        await downloadAll(pending, setProgress);
        mark(pending.map((i) => i.id));
      } else setError(`Saving failed (${name}). Please try again.`);
    } finally {
      setBusy(false);
    }
  }

  if (items.length === 0) return null;
  if (pending.length === 0) {
    const where = mode === 'native' || mode === 'share' ? ' to Photos' : '';
    return (
      <div role="status" className="text-sm text-accent">
        ✓ All {items.length} saved{where}
      </div>
    );
  }

  if (!ready && !early) {
    return (
      <div className="flex items-center justify-between gap-3 text-sm text-dim">
        <span>Saving unlocks when everything has arrived</span>
        <button type="button" onClick={() => setEarly(true)} className="shrink-0 py-2 text-accent hover:underline">
          Save {pending.length} now
        </button>
      </div>
    );
  }

  const nextMedia = next.length > 0 && next.every((i) => isMedia(i.file));
  const size = next.reduce((s, i) => s + i.file.size, 0);
  const totalRounds = savedRounds + batches.length;
  const bigOne = mode === 'share' && next.length === 1 && next[0].file.size > BIG_FILE;
  const btn = 'w-full bg-accent px-4 py-4 text-base font-medium text-bg transition-opacity hover:opacity-90 disabled:opacity-40';

  const label =
    mode === 'native'
      ? 'Save all to Photos'
      : mode === 'folder'
        ? 'Save all to a folder'
        : isAndroid()
          ? 'Save all to Gallery'
          : 'Download all';

  return (
    <div className="space-y-2 rounded border border-line bg-panel p-3">
      {bigOne ? (
        <div className="space-y-2">
          <button type="button" onClick={downloadBig} className={btn}>
            Download big video ({formatBytes(size)})
            {totalRounds > 1 && ` · round ${savedRounds + 1} of ${totalRounds}`}
          </button>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-dim">
            <li>Tap <b>Download</b> if Safari asks.</li>
            <li>Open the <b>Files</b> app → <b>Downloads</b>.</li>
            <li>Tap the video → <b>Share</b> → <b>Save Video</b>. It's now in Photos.</li>
          </ol>
          <button type="button" onClick={share} className="w-full py-2 text-sm text-accent hover:underline">
            Try saving straight to Photos instead
          </button>
        </div>
      ) : mode === 'share' && next.length > 0 ? (
      <div className="text-sm text-dim" aria-live="polite">
        {mode === 'share'
          ? nextMedia
            ? `In the next screen, tap “Save ${next.length === 1 ? (next[0].file.type.startsWith('video/') ? 'Video' : 'Image') : `${next.length} Items`}”.${batches.length > 1 ? ' Then tap this button again for the next round.' : ''}`
            : 'These aren’t photos or videos, so they go to the Files app.'
          : mode === 'native'
            ? 'Everything goes straight into your photo library.'
            : mode === 'folder'
              ? 'Pick a folder once – every file is saved there.'
              : isAndroid()
                ? 'If Chrome asks, tap “Allow” for multiple downloads. They appear in Gallery → Download.'
                : 'Files go to your Downloads folder.'}
      </div>
      {error && <div role="alert" className="text-sm text-err">{error}</div>}
    </div>
  );
}
