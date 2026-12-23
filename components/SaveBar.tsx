'use client';
import { useMemo, useState } from 'react';
import { formatBytes } from '@/lib/format';
import { loadSaved, markSaved } from '@/lib/dropstore';
import { downloadAll, isAndroid, isIOS, isMedia, makeShareBatches, withMediaType } from '@/lib/saveToDevice';

type Item = { id: string; file: File; url: string };

export function SaveBar({ items, slug, ready }: { items: Item[]; slug: string; ready: boolean }) {
  const [saved, setSaved] = useState<Set<string>>(() => loadSaved(slug));
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [early, setEarly] = useState(false); // user chose to save before the transfer finished
  const [error, setError] = useState('');

  const ios = isIOS();
  const pending = useMemo(
    () => items.filter((i) => !saved.has(i.id)).map((i) => ({ ...i, file: withMediaType(i.file) })),
    [items, saved]
  );

  // Photos/videos first (→ "Save N Items" to Photos), documents separately (→ Files).
  const batches = useMemo(() => {
    if (!ios) return [];
    const media = pending.filter((i) => isMedia(i.file));
    const docs = pending.filter((i) => !isMedia(i.file));
    return [...makeShareBatches(media), ...makeShareBatches(docs)];
  }, [ios, pending]);
  const next = batches[0] ?? [];

  const mark = (ids: string[]) => {
    const n = new Set(saved);
    ids.forEach((id) => n.add(id));
    setSaved(n);
    markSaved(slug, n);
  };

  async function share() {
    setError('');
    try {
      // Must be the first await: iOS only allows the share sheet straight after a tap.
      await navigator.share({ files: next.map((i) => i.file) });
      mark(next.map((i) => i.id));
    } catch (e) {
      const name = (e as Error).name;
      if (name === 'AbortError') return; // user closed the sheet
      if (name === 'NotAllowedError') setError('iOS blocked the sheet · tap the button again');
      else setError(`share sheet failed (${name}) · tap again, or tap a file below to save it alone`);
    }
  }

  async function downloadEverything() {
    setBusy(true);
    setProgress(0);
    await downloadAll(pending, setProgress);
    mark(pending.map((i) => i.id));
    setBusy(false);
  }

  if (items.length === 0) return null;
  if (pending.length === 0) {
    return <div className="text-xs text-accent">✓ all {items.length} saved{ios ? ' to Photos' : ''}</div>;
  }

  if (!ready && !early) {
    return (
      <div className="flex items-center justify-between gap-3 text-xs text-dim">
        <span>save unlocks when everything has arrived</span>
        <button type="button" onClick={() => setEarly(true)} className="shrink-0 text-accent hover:underline">
          save {pending.length} now
        </button>
      </div>
    );
  }

  const nextMedia = next.length > 0 && next.every((i) => isMedia(i.file));
  const size = next.reduce((s, i) => s + i.file.size, 0);
  const useShare = ios && next.length > 0;

  return (
    <div className="space-y-2 rounded border border-line bg-panel p-3">
      {useShare ? (
        <button type="button" onClick={share} className="w-full bg-accent px-4 py-3 text-bg transition-opacity hover:opacity-90">
          {nextMedia ? 'save to photos' : 'save files'} · {next.length} item{next.length === 1 ? '' : 's'} ({formatBytes(size)})
          {batches.length > 1 && ` · batch 1 of ${batches.length}`}
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={downloadEverything}
          className="w-full bg-accent px-4 py-3 text-bg transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {busy ? `saving ${progress}/${pending.length}…` : `save all to gallery (${pending.length})`}
        </button>
      )}
      <div className="text-xs text-dim">
        {useShare
          ? nextMedia
            ? `in the sheet, tap “Save ${next.length === 1 ? (next[0].file.type.startsWith('video/') ? 'Video' : 'Image') : `${next.length} Items`}” – they go straight into Photos`
            : 'these aren’t photos or videos, so they go to the Files app'
          : isAndroid()
            ? 'if Chrome asks, tap “Allow” for multiple downloads · they appear in Gallery / Google Photos → Download'
            : 'files go to your downloads folder'}
      </div>
      {error && <div className="text-xs text-err">{error}</div>}
    </div>
  );
}
