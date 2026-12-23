'use client';
import { useEffect, useState } from 'react';
import { localNetworkStatus, requestLocalNetwork, type LnaState } from '@/lib/localNetwork';

/**
 * Checks on load whether this browser needs "local network access" for same-Wi-Fi transfers.
 * - granted / unsupported (e.g. iPhone Safari): renders nothing
 * - prompt: shows a banner; one tap triggers the browser's permission prompt
 * - denied: explains how to re-enable it in site settings
 */
export function LocalNetworkGate() {
  const [state, setState] = useState<LnaState | 'checking'>('checking');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let status: PermissionStatus | null = null;
    const sync = () => setState((status?.state as LnaState | undefined) ?? 'unsupported');
    localNetworkStatus().then((s) => {
      status = s;
      sync();
      status?.addEventListener('change', sync); // hides the banner as soon as it's granted
    });
    return () => status?.removeEventListener('change', sync);
  }, []);

  if (state === 'checking' || state === 'granted' || state === 'unsupported') return null;

  async function allow() {
    setBusy(true);
    setState(await requestLocalNetwork());
    setBusy(false);
  }

  return (
    <div role="alert" className="mb-4 space-y-2 rounded border border-warn/50 bg-panel p-3 text-xs leading-relaxed">
      {state === 'prompt' ? (
        <>
          <div className="text-warn">this browser needs permission to connect to the other phone on your Wi-Fi.</div>
          <button
            type="button"
            onClick={allow}
            disabled={busy}
            className="w-full bg-accent px-4 py-3 text-sm text-bg transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {busy ? 'waiting for your answer…' : 'allow local network access'}
          </button>
          <div className="text-dim">then tap “Allow” in the browser’s pop-up.</div>
        </>
      ) : (
        <>
          <div className="text-err">local network access is blocked for this site, so phones on the same Wi-Fi can’t connect.</div>
          <div className="text-dim">
            tap the lock icon next to the address → permissions → local network access → allow, then reload this page.
          </div>
        </>
      )}
    </div>
  );
}