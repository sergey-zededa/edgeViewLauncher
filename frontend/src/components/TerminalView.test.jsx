import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, beforeEach, afterEach, expect } from 'vitest';

vi.mock('@xterm/xterm', () => ({ Terminal: vi.fn() }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: vi.fn() }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: vi.fn() }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

vi.mock('../tauriAPI', () => ({
    getBackendPort: vi.fn().mockResolvedValue(8080),
    closeCurrentWindow: vi.fn().mockResolvedValue(),
    CloseTunnel: vi.fn().mockResolvedValue(),
    EmitTunnelClosing: vi.fn(),
    SetTunnelAutoClose: vi.fn().mockResolvedValue({ tunnelId: 'tunnel-7', autoClose: false }),
}));

import * as api from '../tauriAPI';
import TerminalView from './TerminalView';

// port 0 skips the xterm/websocket setup; the header (and its buttons)
// renders from the URL parameters alone.
const renderWindow = (tunnelId = 'tunnel-7') => {
    window.history.pushState({}, '', `/?mode=terminal&nodeName=dev&tunnelId=${tunnelId}`);
    return render(<TerminalView port={0} />);
};

describe('TerminalView window buttons', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api.SetTunnelAutoClose.mockResolvedValue({ tunnelId: 'tunnel-7', autoClose: false });
        api.closeCurrentWindow.mockResolvedValue();
    });

    afterEach(() => {
        window.history.pushState({}, '', '/');
    });

    it('Close Window (Leave Tunnel Open) switches auto-close off, then closes the window', async () => {
        renderWindow();
        fireEvent.click(screen.getByTitle('Close Window (Leave Tunnel Open)'));

        await waitFor(() => expect(api.closeCurrentWindow).toHaveBeenCalledTimes(1));
        expect(api.SetTunnelAutoClose).toHaveBeenCalledTimes(1);
        expect(api.SetTunnelAutoClose).toHaveBeenCalledWith('tunnel-7', false);
        expect(api.SetTunnelAutoClose.mock.invocationCallOrder[0])
            .toBeLessThan(api.closeCurrentWindow.mock.invocationCallOrder[0]);
        expect(api.CloseTunnel).not.toHaveBeenCalled();
    });

    it('Close Window (Leave Tunnel Open) still closes the window when keeping the tunnel fails', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => { });
        api.SetTunnelAutoClose.mockRejectedValue(new Error('tunnel not found'));
        renderWindow();
        fireEvent.click(screen.getByTitle('Close Window (Leave Tunnel Open)'));

        await waitFor(() => expect(api.closeCurrentWindow).toHaveBeenCalledTimes(1));
        expect(api.SetTunnelAutoClose).toHaveBeenCalledWith('tunnel-7', false);
        expect(consoleError).toHaveBeenCalled();
        consoleError.mockRestore();
    });

    it('Stop Tunnel & Close Window closes the tunnel without touching auto-close', async () => {
        renderWindow();
        fireEvent.click(screen.getByTitle('Stop Tunnel & Close Window'));

        await waitFor(() => expect(api.closeCurrentWindow).toHaveBeenCalledTimes(1));
        expect(api.EmitTunnelClosing).toHaveBeenCalledWith('tunnel-7');
        expect(api.CloseTunnel).toHaveBeenCalledWith('tunnel-7');
        expect(api.SetTunnelAutoClose).not.toHaveBeenCalled();
    });
});
