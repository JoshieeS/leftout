// Chrome/Edge (146+) only allow same-Wi-Fi WebRTC after the user grants "local network access".
export type LnaState = 'granted' | 'denied' | 'prompt' | 'unsupported';

export async function localNetworkStatus(): Promise<PermissionStatus | null> {
  try {
    return await navigator.permissions.query({ name: 'local-network' as PermissionName });
  } catch {
    return null; // Safari, Firefox, older Chrome: no such permission, nothing to ask for
  }
}

/**
 * Makes one tiny request to a private address. That request is what makes the browser
 * show its "allow access to devices on your local network?" prompt.
 * Must run from a tap (user gesture), as Chrome's guidance requires.
 */
export async function requestLocalNetwork(): Promise<LnaState> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000); // leave time to read and tap the prompt
  try {
    await fetch('http://192.168.0.1/', {
      mode: 'no-cors',
      cache: 'no-store',
      signal: ctrl.signal,
      targetAddressSpace: 'local', // declares the local request so the browser asks instead of blocking
    } as RequestInit & { targetAddressSpace: 'local' });
  } catch {
    // Expected: there may be no device at that address. Only the prompt matters.
  } finally {
    clearTimeout(timer);
  }
  return ((await localNetworkStatus())?.state as LnaState | undefined) ?? 'unsupported';
}