// Returns short-lived TURN credentials so phones on mobile data / strict NATs can still connect.
// Set TURN_KEY_ID and TURN_KEY_API_TOKEN in Vercel (Cloudflare Realtime > TURN keys). Free tier covers 1 TB/month.
export const dynamic = 'force-dynamic';

export async function GET() {
  const id = process.env.TURN_KEY_ID;
  const token = process.env.TURN_KEY_API_TOKEN;
  if (!id || !token) return Response.json({ iceServers: [] }, { headers: { 'Cache-Control': 'no-store' } });

  try {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${id}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 }),
      cache: 'no-store',
    });
    if (!res.ok) return Response.json({ iceServers: [] }, { status: 502 });

    const data = (await res.json()) as { iceServers?: RTCIceServer | RTCIceServer[] };
    const list = [data.iceServers ?? []].flat();
    // Browsers block port 53, and a URL that can never work only slows ICE down.
    const iceServers = list
      .map((s) => ({ ...s, urls: [s.urls].flat().filter((u) => !/:53(\?|$)/.test(u)) }))
      .filter((s) => s.urls.length);

    return Response.json({ iceServers }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json({ iceServers: [] }, { status: 502 });
  }
}
