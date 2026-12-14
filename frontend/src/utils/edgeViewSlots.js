// Text for the EdgeView slot visibility the launcher already has: the
// SESSIONS counter and its per-slot tooltip (from POST /api/edgeview-sessions)
// and the slot/client note on tunnel rows (from GET /api/tunnels).
//
// A device allows N concurrent EdgeView sessions ("instance slots"). Every
// open launcher tunnel holds one of them for its whole life, even when no
// viewer or terminal is attached. Slot 0 means single-instance mode, where
// slot numbers mean nothing to the user and are left out.

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// "no client connected", "1 client", "2 clients".
export function clientsText(n) {
  if (typeof n !== 'number' || n <= 0) return 'no client connected';
  return plural(n, 'client', 'clients');
}

// Number of slots this launcher's tunnels hold.
export function ourSlotCount(sessions) {
  if (!sessions) return 0;
  if (typeof sessions.ours === 'number') return sessions.ours;
  return (sessions.slots || []).filter(sl => sl.ours).length;
}

// "1 / 3 in use", or "2 / 3 in use · 1 yours" when this launcher holds any.
export function sessionsCounterText(sessions) {
  const base = `${sessions.inUse} / ${sessions.maxSessions} in use`;
  const ours = ourSlotCount(sessions);
  return ours > 0 ? `${base} · ${ours} yours` : base;
}

// "VNC 10.1.2.3:5900, 1 client" for one of this launcher's tunnels.
function holderText(h) {
  const target = h.targetPort ? `${h.targetIP}:${h.targetPort}` : h.targetIP;
  return `${h.type || 'TCP'} ${target}, ${clientsText(h.activeClients)}`;
}

// One tooltip line per slot.
export function slotLine(sl) {
  const label = sl.inst > 0 ? `Slot ${sl.inst}` : 'Session';
  const holders = Array.isArray(sl.holders) ? sl.holders : [];
  if (sl.ours && holders.length > 0) {
    return `${label}: yours — ${holders.map(holderText).join('; ')}`;
  }
  if (sl.ours) return `${label}: yours`;
  switch (sl.state) {
    case 'busy': return `${label}: in use by another client (web console, another launcher or user)`;
    case 'free': return `${label}: free`;
    case 'offline': return `${label}: device not connected`;
    default: return `${label}: unknown`;
  }
}

// Tooltip for the SESSIONS counter when slot states are known.
export function sessionsTooltipText(sessions) {
  const max = sessions.maxSessions;
  return [
    `EdgeView sessions in use on this device by any client (this launcher, the ZEDEDA web console, the edgeview CLI, other users), out of the policy maximum of ${max}.`,
    '',
    ...(sessions.slots || []).map(slotLine),
    '',
    `Each open launcher tunnel holds one of the device's ${max} EdgeView ${max === 1 ? 'slot' : 'slots'}, even when nothing is connected to it. Close tunnels you don't need so others can connect.`,
  ].join('\n');
}

// Muted note for a tunnel row: "Slot 2 · 1 client", "Slot 2 · no client", or
// just "1 client" in single-instance mode. Null until the backend reported
// the tunnel's clients (a tunnel added locally before the first poll).
export function tunnelSlotText(tunnel) {
  if (!tunnel || typeof tunnel.activeClients !== 'number') return null;
  const clients = tunnel.activeClients > 0 ? plural(tunnel.activeClients, 'client', 'clients') : 'no client';
  return tunnel.instId > 0 ? `Slot ${tunnel.instId} · ${clients}` : clients;
}
