// STUN only finds your public address. It is NOT enough when either phone is on mobile data
// or a strict/corporate Wi-Fi (symmetric NAT): those connections need a TURN relay.
export const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

let cache: { servers: RTCIceServer[]; until: number } | null = null;

/** STUN + short-lived TURN credentials from /api/ice. Falls back to STUN-only if TURN isn't set up. */
export async function getIceServers(): Promise<RTCIceServer[]> {
  if (cache && Date.now() < cache.until) return cache.servers;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('/api/ice', { cache: 'no-store', signal: ctrl.signal });
    clearTimeout(t);
    if (res.ok) {
      const data = (await res.json()) as { iceServers?: RTCIceServer[] };
      const turn = (data.iceServers ?? []).filter((s) => s && s.urls);
      if (turn.length) {
        const servers = [...ICE_SERVERS, ...turn];
        cache = { servers, until: Date.now() + 60 * 60 * 1000 }; // credentials live 24h; refresh hourly
        return servers;
      }
    }
  } catch {
    // network hiccup: carry on with STUN
  }
  return ICE_SERVERS;
}

export const hasRelay = (servers: RTCIceServer[]) =>
  servers.some((s) => [s.urls].flat().some((u) => /^turns?:/.test(u)));
