import { describe, it, expect } from 'vitest';
import { clientsText, ourSlotCount, sessionsCounterText, slotLine, sessionsTooltipText, tunnelSlotText } from './edgeViewSlots';

const vnc = { tunnelId: 't1', type: 'VNC', targetIP: '10.1.2.3', targetPort: 5900, activeClients: 1 };
const ssh = { tunnelId: 't2', type: 'SSH', targetIP: '10.1.2.4', targetPort: 22, activeClients: 0 };

describe('sessionsCounterText', () => {
  it('adds "· N yours" only when this launcher holds slots', () => {
    expect(sessionsCounterText({ inUse: 1, maxSessions: 3, ours: 0, slots: [] })).toBe('1 / 3 in use');
    expect(sessionsCounterText({ inUse: 2, maxSessions: 3, ours: 1, slots: [] })).toBe('2 / 3 in use · 1 yours');
  });

  it('counts ours from the slots when the summary lacks it', () => {
    const s = { inUse: 2, maxSessions: 3, slots: [{ inst: 1, ours: true }, { inst: 2, ours: true }, { inst: 3, ours: false }] };
    expect(ourSlotCount(s)).toBe(2);
    expect(sessionsCounterText(s)).toBe('2 / 3 in use · 2 yours');
  });
});

describe('slotLine', () => {
  it('describes what holds our slots', () => {
    expect(slotLine({ inst: 2, state: 'busy', ours: true, holders: [vnc] })).toBe('Slot 2: yours — VNC 10.1.2.3:5900, 1 client');
    expect(slotLine({ inst: 2, state: 'busy', ours: true, holders: [ssh] })).toBe('Slot 2: yours — SSH 10.1.2.4:22, no client connected');
    expect(slotLine({ inst: 1, state: 'busy', ours: true, holders: [ssh, vnc] }))
      .toBe('Slot 1: yours — SSH 10.1.2.4:22, no client connected; VNC 10.1.2.3:5900, 1 client');
  });

  it('describes slots that are not ours', () => {
    expect(slotLine({ inst: 1, state: 'busy', ours: false, holders: [] }))
      .toBe('Slot 1: in use by another client (web console, another launcher or user)');
    expect(slotLine({ inst: 2, state: 'free', ours: false })).toBe('Slot 2: free');
    expect(slotLine({ inst: 3, state: 'offline', ours: false })).toBe('Slot 3: device not connected');
    expect(slotLine({ inst: 3, state: 'unknown', ours: false })).toBe('Slot 3: unknown');
  });

  it('does not number the single slot of single-instance mode', () => {
    expect(slotLine({ inst: 0, state: 'free', ours: false })).toBe('Session: free');
  });
});

describe('sessionsTooltipText', () => {
  it('lists every slot and explains the limit', () => {
    const tip = sessionsTooltipText({
      maxSessions: 2,
      slots: [{ inst: 1, state: 'busy', ours: true, holders: [vnc] }, { inst: 2, state: 'free', ours: false, holders: [] }],
    });
    const lines = tip.split('\n');
    expect(lines).toContain('Slot 1: yours — VNC 10.1.2.3:5900, 1 client');
    expect(lines).toContain('Slot 2: free');
    expect(tip).toMatch(/holds one of the device's 2 EdgeView slots, even when nothing is connected to it/);
    expect(tip).toMatch(/Close tunnels you don't need/);
  });
});

describe('tunnelSlotText', () => {
  it('shows the slot and client count', () => {
    expect(tunnelSlotText({ instId: 2, activeClients: 1 })).toBe('Slot 2 · 1 client');
    expect(tunnelSlotText({ instId: 2, activeClients: 0 })).toBe('Slot 2 · no client');
    expect(tunnelSlotText({ instId: 1, activeClients: 3 })).toBe('Slot 1 · 3 clients');
  });

  it('omits the slot in single-instance mode', () => {
    expect(tunnelSlotText({ instId: 0, activeClients: 0 })).toBe('no client');
    expect(tunnelSlotText({ instId: 0, activeClients: 2 })).toBe('2 clients');
  });

  it('shows nothing until the backend reported the clients', () => {
    expect(tunnelSlotText({ instId: null, activeClients: null })).toBeNull();
    expect(tunnelSlotText({})).toBeNull();
  });
});

describe('clientsText', () => {
  it('pluralizes', () => {
    expect(clientsText(0)).toBe('no client connected');
    expect(clientsText(1)).toBe('1 client');
    expect(clientsText(4)).toBe('4 clients');
  });
});
