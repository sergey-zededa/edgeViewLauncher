// Does the tunnel behind the VNC window still exist?
//
// The VNC window only reconnects to the tunnel it was opened on
// (ws://127.0.0.1:<port>); it never opens a new one. Once the backend has
// dropped that tunnel (closed from the launcher or tray, auto-closed, or
// failed), retrying is pointless and the user has to reopen VNC.

export const TUNNEL_GONE_MESSAGE =
    'The tunnel for this session was closed. Reopen VNC from the launcher.';

/**
 * Classify the tunnel in a ListTunnels result.
 * Matches on `tunnelId` when known, otherwise on the local port.
 * Returns 'present', 'gone' (missing, or in the backend's 'failed' state)
 * or 'unknown' (no usable list, or nothing to match on).
 */
export function tunnelStatus(tunnels, { tunnelId, port } = {}) {
    if (!Array.isArray(tunnels)) return 'unknown';
    const localPort = Number(port);
    let match;
    if (tunnelId) {
        match = tunnels.find((t) => t && t.ID === tunnelId);
    } else if (localPort) {
        match = tunnels.find((t) => t && Number(t.LocalPort) === localPort);
    } else {
        return 'unknown';
    }
    if (!match) return 'gone';
    return match.Status === 'failed' ? 'gone' : 'present';
}

/**
 * Ask the backend about the tunnel. `listTunnels` is the ListTunnels API
 * wrapper; it is called with '' so every node's tunnels are listed. A failed
 * call counts as 'unknown', never 'gone', so a flaky backend can't make the
 * window claim the tunnel is closed.
 */
export async function checkTunnel(listTunnels, opts) {
    if (typeof listTunnels !== 'function') return 'unknown';
    try {
        return tunnelStatus(await listTunnels(''), opts);
    } catch {
        return 'unknown';
    }
}
