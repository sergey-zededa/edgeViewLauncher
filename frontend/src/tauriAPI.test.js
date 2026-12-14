import { vi, describe, it, beforeEach, expect } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(), emit: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }));

import { invoke } from '@tauri-apps/api/core';
import { StartTunnel, SetTunnelAutoClose, startContainerShell } from './tauriAPI';

const apiCalls = () => invoke.mock.calls.filter(([cmd]) => cmd === 'api_call').map(([, args]) => args);

describe('tunnel API wrappers', () => {
    beforeEach(() => {
        invoke.mockReset();
        invoke.mockImplementation((cmd) => Promise.resolve(cmd === 'api_call'
            ? { success: true, data: { port: 6000, tunnelId: 't1', reused: false, autoClose: true, execCommand: 'sh' } }
            : undefined));
    });

    it('StartTunnel sends autoClose only when asked', async () => {
        await StartTunnel('n1', '10.0.0.1', 5900, 'vnc', { autoClose: true });
        await StartTunnel('n1', '10.0.0.1', 8080);
        const [withWindow, plain] = apiCalls();
        expect(withWindow).toEqual({
            endpoint: '/api/start-tunnel', method: 'POST',
            body: { nodeId: 'n1', targetIP: '10.0.0.1', targetPort: 5900, protocol: 'vnc', autoClose: true },
        });
        expect(plain.body).not.toHaveProperty('autoClose');
    });

    it('SetTunnelAutoClose posts to the tunnel auto-close endpoint', async () => {
        await SetTunnelAutoClose('t1', false);
        expect(apiCalls()).toEqual([{ endpoint: '/api/tunnel/t1/auto-close', method: 'POST', body: { autoClose: false } }]);
    });

    it('startContainerShell asks for an auto-close tunnel (it opens a terminal window)', async () => {
        await startContainerShell('n1', 'app', 'ctr');
        expect(apiCalls()[0].body).toMatchObject({ nodeId: 'n1', containerName: 'ctr', autoClose: true });
        expect(invoke).toHaveBeenCalledWith('open_terminal_window', expect.anything());
    });
});
