// Which VNC viewer can use a given tunnel.
//
// A `vnc` tunnel is a WebSocket server for the built-in noVNC viewer; a
// `vnc-tcp` tunnel (and a plain TCP tunnel to a VNC port) is raw TCP for an
// external viewer. Each works with one viewer only.
//
// The backend's tunnel Type is "VNC" for both vnc and vnc-tcp, so the
// protocol comes from the tunnel's `Protocol` field (what it was started
// with). A backend Type of "TCP" is always raw TCP. If neither tells (a
// backend that doesn't report Protocol), both viewers are offered, as before.

/** Protocol of a backend tunnel entry, or undefined if it can't be told. */
export function protocolOf(t) {
    const p = String((t && t.Protocol) || '').toLowerCase();
    if (p) return p;
    return String((t && t.Type) || '').toUpperCase() === 'TCP' ? 'tcp' : undefined;
}

/** `{ builtIn, external }`: which viewer buttons to show for a VNC tunnel. */
export function vncViewersFor(tunnel) {
    const protocol = tunnel && tunnel.protocol;
    if (protocol === 'vnc') return { builtIn: true, external: false };
    if (protocol === 'vnc-tcp' || protocol === 'tcp') return { builtIn: false, external: true };
    return { builtIn: true, external: true };
}
