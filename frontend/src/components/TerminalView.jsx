import { useRef, useState, useEffect } from 'react';
import { getBackendPort, closeCurrentWindow, CloseTunnel, EmitTunnelClosing, SetTunnelAutoClose } from '../tauriAPI';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { X, Unplug } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';

const TerminalView = ({ port }) => {
    const terminalRef = useRef(null);
    const wsRef = useRef(null);
    const xtermRef = useRef(null);
    const fitAddonRef = useRef(null);
    // Tracks whether we've already attempted an auto-reconnect for the
    // current dropped session. Reset to false after a successful recovery
    // so a subsequent (later) tunnel reconnect can also be recovered.
    const recoveryAttemptedRef = useRef(false);
    // True after the component unmounts (window closed or React cleanup).
    // Prevents auto-recovery from racing the teardown.
    const unmountedRef = useRef(false);
    const [isConnected, setIsConnected] = useState(false);
    const [status, setStatus] = useState('Connecting...');
    const [connectionInfo, setConnectionInfo] = useState({
        nodeName: 'Unknown Device',
        targetInfo: 'EVE-OS SSH',
        tunnelId: ''
    });

    const [theme, setTheme] = useState(() => {
        const params = new URLSearchParams(window.location.search);
        return params.get('theme') || localStorage.getItem('theme') || 'dark';
    });

    useEffect(() => {
        // Read connection info from URL parameters
        const params = new URLSearchParams(window.location.search);
        setConnectionInfo({
            nodeName: params.get('nodeName') || 'Unknown Device',
            targetInfo: params.get('targetInfo') || 'EVE-OS SSH',
            tunnelId: params.get('tunnelId') || ''
        });

        // Listen for theme changes in other windows
        const handleStorageChange = (e) => {
            if (e.key === 'theme' && e.newValue) {
                setTheme(e.newValue);
            }
        };
        window.addEventListener('storage', handleStorageChange);

        return () => window.removeEventListener('storage', handleStorageChange);
    }, []);

    useEffect(() => {
        // Apply theme to document
        document.documentElement.setAttribute('data-theme', theme);

        // Update xterm theme if it exists
        if (xtermRef.current) {
            xtermRef.current.options.theme = theme === 'light' ? {
                background: '#ffffff',
                foreground: '#1d1d1f',
                cursor: '#007aff',
                selectionBackground: 'rgba(0, 122, 255, 0.3)',
                black: '#1d1d1f',
                red: '#ff3b30',
                green: '#34c759',
                yellow: '#ff9500',
                blue: '#007aff',
                magenta: '#af52de',
                cyan: '#5ac8fa',
                white: '#8e8e93',
            } : {
                background: '#1e1e1e',
                foreground: '#ffffff',
                cursor: '#58a6ff',
                selectionBackground: 'rgba(88, 166, 255, 0.3)',
            };
        }
    }, [theme]);

    useEffect(() => {
        if (!port) return;

        // Initialize xterm.js
        const term = new Terminal({
            cursorBlink: true,
            fontSize: 14,
            fontFamily: 'Menlo, Monaco, "Courier New", monospace',
            theme: theme === 'light' ? {
                background: '#ffffff',
                foreground: '#1d1d1f',
                cursor: '#007aff',
                selectionBackground: 'rgba(0, 122, 255, 0.3)',
                black: '#1d1d1f',
                red: '#ff3b30',
                green: '#34c759',
                yellow: '#ff9500',
                blue: '#007aff',
                magenta: '#af52de',
                cyan: '#5ac8fa',
                white: '#8e8e93',
            } : {
                background: '#1e1e1e',
                foreground: '#ffffff',
                cursor: '#58a6ff',
                selectionBackground: 'rgba(88, 166, 255, 0.3)',
            },
        });

        const fitAddon = new FitAddon();
        term.loadAddon(fitAddon);
        term.loadAddon(new WebLinksAddon());

        // Handle Copy only — paste is handled natively by xterm via the
        // browser's paste event on its hidden textarea, which fires
        // `term.onData(text)` exactly once. We previously also read the
        // clipboard here on Ctrl/Cmd-V and sent it manually, which
        // duplicated (sometimes tripled) the pasted text. Right-click paste
        // works because it only fires the native paste event.
        const handleKeyDown = (e) => {
            const ctrlOrCmd = e.ctrlKey || e.metaKey;
            const key = e.key.toLowerCase();

            if (ctrlOrCmd && key === 'c') {
                // Copy
                const selection = term.getSelection();
                if (selection) {
                    navigator.clipboard.writeText(selection);
                    return false; // Prevent default (SIGINT) if copying
                }
                return true; // Allow default (SIGINT) if no selection
            }

            return true;
        };

        term.attachCustomKeyEventHandler(handleKeyDown);

        term.open(terminalRef.current);
        term.focus(); // Ensure focus

        xtermRef.current = term;
        fitAddonRef.current = fitAddon;

        // Connect to WebSocket
        const connectWebSocket = async (initialCols, initialRows) => {
            try {
                let backendPort = 8080; // Default fallback
                try {
                    const serverPort = await getBackendPort();
                    if (serverPort) {
                        backendPort = serverPort;
                    } else {
                        term.writeln('\r\n\x1b[1;33mWarning: Backend port not detected, defaulting to 8080\x1b[0m');
                    }
                } catch (e) {
                    console.error('Failed to get backend port', e);
                    term.writeln(`\r\n\x1b[1;31mError getting backend port: ${e}\x1b[0m`);
                }

                // Get username from URL params
                const params = new URLSearchParams(window.location.search);
                const username = params.get('username') || '';
                const password = params.get('password') || '';
                const initialCommand = params.get('initialCommand') || '';

                // Pass initial keys to backend to avoid race condition
                // Use 127.0.0.1 to avoid localhost IPv6 resolution issues on macOS
                const wsUrl = `ws://127.0.0.1:${backendPort}/api/ssh/term?port=${port}&user=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}&cols=${initialCols}&rows=${initialRows}&command=${encodeURIComponent(initialCommand)}`;
                
                const ws = new WebSocket(wsUrl);
                ws.binaryType = 'arraybuffer'; // Ensure we receive raw bytes
                wsRef.current = ws;

                // DIAGNOSTIC STATE
                let totalRxBytes = 0;
                let escCount = 0;
                let fixedSequences = 0;

                const updateDiagnostic = () => {
                    setStatus(`Connected | B:${totalRxBytes} E:${escCount} F:${fixedSequences}`);
                };

                ws.onopen = () => {
                    setStatus('Connected');
                    setIsConnected(true);
                    if (recoveryAttemptedRef.current) {
                        // We're recovering from a tunnel-WS-reconnect-induced
                        // session kill. The previous shell state is gone; the
                        // device opened a fresh local TCP and we got a new
                        // sshd handshake. Surface this clearly to the user.
                        term.writeln(`\r\n\x1b[1;32m[Auto-Recovery] Reconnected — note: previous shell state was lost (the cloud relay reconnected mid-session).\x1b[0m`);
                        recoveryAttemptedRef.current = false; // allow a future recovery if it happens again
                    } else {
                        term.writeln(`\x1b[1;32mConnected to EdgeView SSH Proxy (User: ${username || 'root'})...\x1b[0m`);
                    }
                    term.focus();

                    // Check for initial command (used for container shell access)
                    const initialCommand = params.get('initialCommand');
                    if (initialCommand) {
                        term.writeln(`\x1b[1;36mAuto-Executing: ${initialCommand}\x1b[0m`);
                    }
                };

                ws.onmessage = (event) => {
                    if (event.data instanceof ArrayBuffer) {
                        const u8 = new Uint8Array(event.data);
                        totalRxBytes += u8.length;
                        // Pass raw PTY data directly to xterm.js
                        // Previous "ANSI Repair Logic" was causing corruption by injecting ESCs
                        // at chunk boundaries and possibly interfering with ISO-2022 sequences.
                        term.write(u8);
                    } else {
                        // Should not happen with binaryType=arraybuffer, but just in case
                        term.write(event.data);
                    }
                };

                ws.onclose = () => {
                    setStatus('Disconnected');
                    setIsConnected(false);

                    // Auto-recovery: if the close was unexpected (component
                    // still mounted, no prior recovery attempt in flight),
                    // try once. The most common cause of an unexpected close
                    // is the backend's banner-mid-session detection severing
                    // our local TCP after a tunnel WS reconnect — see
                    // internal/session/manager.go handleSharedTunnelConnection.
                    // The tunnel listener itself is still healthy, so a fresh
                    // connect-WebSocket call gets a new ChanNum and works.
                    if (unmountedRef.current) {
                        term.writeln('\r\n\x1b[1;31mConnection closed.\x1b[0m');
                        return;
                    }
                    if (recoveryAttemptedRef.current) {
                        term.writeln('\r\n\x1b[1;31mConnection closed (auto-recovery already attempted).\x1b[0m');
                        return;
                    }
                    recoveryAttemptedRef.current = true;
                    term.writeln('\r\n\x1b[1;33m[Auto-Recovery] Connection lost — attempting to re-establish SSH session in 1s...\x1b[0m');
                    setTimeout(() => {
                        if (unmountedRef.current) return;
                        let dims;
                        try {
                            dims = fitAddonRef.current?.proposeDimensions();
                        } catch (e) {
                            dims = null;
                        }
                        const cols = (dims && dims.cols) || initialCols || 80;
                        const rows = (dims && dims.rows) || initialRows || 24;
                        connectWebSocket(cols, rows);
                    }, 1000);
                };

                ws.onerror = (error) => {
                    setStatus('Error');
                    setIsConnected(false);
                    term.writeln(`\r\n\x1b[1;31mWebSocket Error: ${error}\x1b[0m`);
                };
            } catch (err) {
                console.error('Failed to connect to backend:', err);
                term.writeln(`\r\n\x1b[1;31mFailed to connect to backend: ${err}\x1b[0m`);
            }
        };

        // Dynamic Resizing Logic
        // Use FitAddon to calculate available cols/rows based on container size
        const calculateAndResize = () => {
            try {
                // Check if container has size
                if (terminalRef.current && (terminalRef.current.clientWidth === 0 || terminalRef.current.clientHeight === 0)) {
                    console.warn("Terminal container has 0 size, skipping fit");
                    return null;
                }

                fitAddon.fit();
                const dims = fitAddon.proposeDimensions();
                if (dims && dims.cols && dims.rows) {
                    return { cols: dims.cols, rows: dims.rows };
                }
            } catch (e) {
                console.error("FitAddon failed to propose dimensions:", e);
            }
            return null; // Not ready
        };

        // Wait for renderer to be ready
        const initConnection = () => {
            // Give the renderer a moment to layout
            setTimeout(() => {
                let dims = calculateAndResize();
                
                // If fit fails or returns invalid dimensions, force a reasonable default
                if (!dims || dims.cols < 10 || dims.rows < 5) {
                    console.warn('FitAddon failed to propose valid dimensions, falling back to 80x24');
                    dims = { cols: 80, rows: 24 };
                    term.resize(80, 24); // Explicitly resize xterm instance
                }

                const { cols, rows } = dims;
                console.log(`Initializing PTY with dimensions: ${cols}x${rows}`);
                connectWebSocket(cols, rows);
                
                // Retry fit after a longer delay to handle window animation/layout settling
                setTimeout(() => {
                    fitAddon.fit();
                    const newDims = fitAddon.proposeDimensions();
                    if (newDims && (newDims.cols !== cols || newDims.rows !== rows)) {
                         console.log(`Refining PTY dimensions to: ${newDims.cols}x${newDims.rows}`);
                         if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
                             wsRef.current.send(JSON.stringify({ type: 'resize', cols: newDims.cols, rows: newDims.rows }));
                         }
                    }
                }, 500);
            }, 300);
        };

        // Wire keyboard input → current WebSocket once. This binding lives
        // for the life of the component; auto-recovery swaps wsRef.current
        // under it, so we always send to the latest WS without
        // accumulating duplicate term.onData listeners across recoveries.
        term.onData((data) => {
            const w = wsRef.current;
            if (w && w.readyState === WebSocket.OPEN) {
                w.send(JSON.stringify({ type: 'input', data }));
            }
        });

        initConnection();

        // Handle Resize events
        const handleResize = () => {
            fitAddon.fit();
            if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
                const dims = fitAddon.proposeDimensions();
                if (dims) {
                    console.log(`Resizing PTY to ${dims.cols}x${dims.rows}`);
                    wsRef.current.send(JSON.stringify({ type: 'resize', cols: dims.cols, rows: dims.rows }));
                }
            }
        };

        window.addEventListener('resize', handleResize);

        return () => {
            unmountedRef.current = true;
            window.removeEventListener('resize', handleResize);
            if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
                wsRef.current.close();
            }
            term.dispose();
        };
    }, [port]);

    const closeWindow = () => {
        closeCurrentWindow().catch(err => {
            console.error('Failed to close window', err);
            window.close();
        });
    };

    // Close Window (Leave Tunnel Open): switch the tunnel's auto-close off
    // first so it outlives this window. Best effort: the window closes even
    // if that fails.
    const handleClose = async () => {
        if (connectionInfo.tunnelId) {
            try {
                await SetTunnelAutoClose(connectionInfo.tunnelId, false);
            } catch (err) {
                console.error('Failed to keep tunnel open:', err);
            }
        }
        closeWindow();
    };

    const handleStopTunnelAndClose = async () => {
        if (connectionInfo.tunnelId) {
            // Notify the main window's tunnel list immediately so it can render
            // a "Terminating..." state rather than appearing stale for 5s until
            // the next poll catches the removal.
            EmitTunnelClosing(connectionInfo.tunnelId);
            try {
                await CloseTunnel(connectionInfo.tunnelId);
            } catch (err) {
                console.error('Failed to close tunnel:', err);
            }
        }
        closeWindow();
    };

    return (
        <div
            style={{
                height: '100vh',
                width: '100vw',
                backgroundColor: 'var(--bg-app)',
                padding: '0',
                margin: '0',
                boxSizing: 'border-box',
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column'
            }}
        >
            {/* Toolbar */}
            <div className="terminal-toolbar" data-tauri-drag-region style={{
                padding: '10px',
                paddingLeft: navigator.userAgent.includes('Mac') ? '80px' : '10px',
                backgroundColor: 'var(--bg-panel)',
                borderBottom: '1px solid var(--border-subtle)',
                WebkitAppRegion: 'drag',
                position: 'relative',
                boxSizing: 'border-box',
                flexShrink: 0,
                height: '44px',
                display: 'block'
            }}>
                <div style={{
                    position: 'absolute',
                    left: '50%',
                    top: '50%',
                    transform: 'translate(-50%, -50%)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '12px',
                    fontSize: '13px',
                    whiteSpace: 'nowrap',
                    pointerEvents: 'none'
                }}>
                    <span style={{ color: 'var(--text-secondary)' }}>
                        <span style={{ color: 'var(--text-primary)', fontWeight: 500, letterSpacing: 'var(--tracking-name)' }}>{connectionInfo.nodeName}</span> • {connectionInfo.targetInfo}
                    </span>
                    <span style={{
                        color: status === 'Connected' ? 'var(--color-success)' :
                            status === 'Connecting...' ? 'var(--color-warning)' : 'var(--color-danger)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px'
                    }}>
                        <span>●</span>
                        {status}
                    </span>
                </div>
                <div className="terminal-controls" style={{
                    position: 'absolute',
                    right: '10px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    display: 'flex',
                    gap: '10px',
                    WebkitAppRegion: 'no-drag'
                }}>
                    <button
                        onClick={handleClose}
                        className="icon-btn"
                        title="Close Window (Leave Tunnel Open)"
                        style={{ color: 'var(--text-primary)' }}
                    >
                        <Unplug size={18} />
                    </button>
                    {connectionInfo.tunnelId && (
                        <button
                            onClick={handleStopTunnelAndClose}
                            className="icon-btn danger"
                            title="Stop Tunnel & Close Window"
                            style={{ color: '#ef4444' }}
                        >
                            <X size={20} />
                        </button>
                    )}
                </div>
            </div>

            {/* Terminal Container */}
            <div
                ref={terminalRef}
                className="terminal-content"
                style={{
                    flex: 1,
                    width: '100%',
                    textAlign: 'left',
                    display: 'block',
                    boxSizing: 'border-box',
                    minHeight: 0,
                    backgroundColor: theme === 'light' ? '#ffffff' : '#1e1e1e'
                }}
            />
        </div >
    );
};

export default TerminalView;
