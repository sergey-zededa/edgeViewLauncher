import { describe, it, expect, vi } from 'vitest';
import { tunnelStatus, checkTunnel, TUNNEL_GONE_MESSAGE } from './tunnelState';

const list = [
    { ID: 'tun-a', LocalPort: 50001, Status: 'active' },
    { ID: 'tun-b', LocalPort: 50002, Status: 'failed' },
];

describe('tunnelStatus', () => {
    it('finds the tunnel by id', () => {
        expect(tunnelStatus(list, { tunnelId: 'tun-a', port: '1' })).toBe('present');
        expect(tunnelStatus(list, { tunnelId: 'tun-x', port: '50001' })).toBe('gone');
    });

    it('falls back to the local port when there is no id', () => {
        expect(tunnelStatus(list, { port: '50001' })).toBe('present');
        expect(tunnelStatus(list, { port: 50009 })).toBe('gone');
    });

    it('treats a failed tunnel as gone', () => {
        expect(tunnelStatus(list, { tunnelId: 'tun-b' })).toBe('gone');
    });

    it('treats a missing status as present', () => {
        expect(tunnelStatus([{ ID: 'x', LocalPort: 1 }], { tunnelId: 'x' })).toBe('present');
    });

    it('is unknown without a list or anything to match on', () => {
        expect(tunnelStatus(null, { tunnelId: 'tun-a' })).toBe('unknown');
        expect(tunnelStatus(undefined, { tunnelId: 'tun-a' })).toBe('unknown');
        expect(tunnelStatus(list, {})).toBe('unknown');
    });

    it('an empty list means gone', () => {
        expect(tunnelStatus([], { tunnelId: 'tun-a' })).toBe('gone');
    });
});

describe('checkTunnel', () => {
    it('lists every tunnel (empty nodeId) and classifies the result', async () => {
        const listTunnels = vi.fn().mockResolvedValue(list);
        expect(await checkTunnel(listTunnels, { tunnelId: 'tun-a' })).toBe('present');
        expect(listTunnels).toHaveBeenCalledWith('');
    });

    it('API errors are unknown, not gone', async () => {
        const listTunnels = vi.fn().mockRejectedValue(new Error('backend down'));
        expect(await checkTunnel(listTunnels, { tunnelId: 'tun-a' })).toBe('unknown');
    });

    it('a null (empty-body) response is unknown', async () => {
        expect(await checkTunnel(vi.fn().mockResolvedValue(null), { tunnelId: 'tun-a' })).toBe('unknown');
    });

    it('is unknown without a list function', async () => {
        expect(await checkTunnel(undefined, { tunnelId: 'tun-a' })).toBe('unknown');
    });

    it('has the user-facing message', () => {
        expect(TUNNEL_GONE_MESSAGE).toBe('The tunnel for this session was closed. Reopen VNC from the launcher.');
    });
});
