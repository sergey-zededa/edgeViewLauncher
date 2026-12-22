import React, { useState, useEffect, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { ConnectToNode, CancelConnection, GetSettings, SaveSettings, GetDeviceServices, SetupSSH, GetSSHStatus, GetEdgeViewSessions, DisableSSH, RemoveSSHKey, SetVGAEnabled, SetUSBEnabled, SetConsoleEnabled, EnableExternalPolicy, ResetEdgeView, DisconnectEdgeView, StartEdgeViewSession, VerifyTunnel, GetUserInfo, GetEnterprise, GetProjects, GetSessionStatus, GetConnectionProgress, GetAppInfo, StartTunnel, CloseTunnel, ListTunnels, AddRecentDevice, VerifyToken, ProbeBaseUrl, OnUpdateAvailable, OnUpdateNotAvailable, OnUpdateDownloadProgress, OnUpdateDownloaded, OnUpdateError, DownloadUpdate, InstallUpdate, SecureStorageStatus, SecureStorageMigrate, SecureStorageGetSettings, SecureStorageSaveSettings, StartCollectInfo, GetCollectInfoStatus, SaveCollectInfo, StartComposeDiagnostics, GetComposeDiagnosticsStatus, SaveComposeDiagnostics, CheckForUpdates, openTerminalWindow, openVncWindow, openExternalTerminal, getElectronAppInfo, startContainerShell, getSystemTimeFormat, openExternal, InjectSecureConfig, GetDeviceCache, RefreshDeviceCache, OnTunnelClosing, EmitTunnelsChanged } from './tauriAPI';
import { Search, Settings, Server, Activity, Save, Monitor, ArrowLeft, Terminal, Globe, Lock, Unlock, AlertTriangle, ChevronDown, ChevronRight, X, Plus, Check, AlertCircle, Cpu, Wifi, HardDrive, Clock, Hash, ExternalLink, Copy, Play, RefreshCw, Trash2, ArrowRight, Info, Download, Box, Layers, Shield, Moon, Sun, HelpCircle, Key, Plug, Unplug } from 'lucide-react';
import eveOsIcon from './assets/eve-os.png';
import Tooltip from './components/Tooltip';
import DeviceInfoPanel, { AppUsage, formatWorkloadUsage, formatDuration } from './components/DeviceInfoPanel';
import useDeviceInfo from './useDeviceInfo';
import About from './components/About';
import SshSetupPrompt from './components/SshSetupPrompt';
import UpdateBanner from './components/UpdateBanner';
import GlobalStatusBanner from './components/GlobalStatusBanner';
import Modal from './components/Modal';
import Button from './components/Button';
import Badge from './components/Badge';
import './components/Tooltip.css';
import TokenGuide from './components/TokenGuide';
import TokenField from './components/TokenField';
import { DeviceListSkeleton, ServicesListSkeleton, SshDetailsSkeleton } from './components/Skeleton';
import { formatStatus, statusClass, isInteractive } from './utils/status';
import { sessionsCounterText, sessionsTooltipText, tunnelSlotText, ourSlotCount } from './utils/edgeViewSlots';
import { vncViewersFor, protocolOf } from './vnc/tunnelViewers';
import './App.css';

// Simple component to display version info
function VersionDisplay() {
  const [versionInfo, setVersionInfo] = React.useState(null);

  React.useEffect(() => {
    getElectronAppInfo().then(info => {
      setVersionInfo(info);
    }).catch(err => {
      console.error('Failed to get version info:', err);
    });
  }, []);

  if (!versionInfo) return 'Loading...';

  return (
    <span>
      {versionInfo.version}
      {versionInfo.buildNumber !== 'dev' && ` (Build ${versionInfo.buildNumber})`}
    </span>
  );
}

// Custom Select Component for Port Selection
const WELL_KNOWN_PORTS = [
  { port: 21, label: 'FTP', description: 'File Transfer Protocol' },
  { port: 22, label: 'SSH', description: 'Secure Shell' },
  { port: 23, label: 'Telnet', description: 'Unencrypted Text Communications' },
  { port: 25, label: 'SMTP', description: 'Simple Mail Transfer Protocol' },
  { port: 53, label: 'DNS', description: 'Domain Name System' },
  { port: 80, label: 'HTTP', description: 'Web Server' },
  { port: 110, label: 'POP3', description: 'Post Office Protocol v3' },
  { port: 143, label: 'IMAP', description: 'Internet Message Access Protocol' },
  { port: 443, label: 'HTTPS', description: 'Secure Web Server' },
  { port: 3306, label: 'MySQL', description: 'MySQL Database' },
  { port: 3389, label: 'RDP', description: 'Remote Desktop' },
  { port: 5432, label: 'PostgreSQL', description: 'PostgreSQL Database' },
  { port: 5900, label: 'VNC', description: 'Virtual Network Computing' },
  { port: 6379, label: 'Redis', description: 'Redis Key-Value Store' },
  { port: 8000, label: 'HTTP-Alt', description: 'Alternative Web Port' },
  { port: 8080, label: 'HTTP-Alt', description: 'Alternative Web Port' },
  { port: 27017, label: 'MongoDB', description: 'MongoDB Database' },
];

const PortComboBox = ({ value, onChange, exposedPorts = [], showCommonPorts = true, placeholder = 'Port' }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [coords, setCoords] = useState({ top: 0, left: 0, width: 0 });
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const containerRef = useRef(null);
  const inputRef = useRef(null);
  const blurTimeoutRef = useRef(null);
  const itemRefs = useRef([]);

  useEffect(() => {
    const handleResize = () => setIsOpen(false);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Filter ports based on the input value as search term
  const searchTerm = value || '';
  const filteredExposed = exposedPorts.filter(p => {
    if (!searchTerm) return true;
    const term = searchTerm.toLowerCase();
    return (
      p.publicPort.toString().includes(term) ||
      p.privatePort.toString().includes(term) ||
      (p.containerName && p.containerName.toLowerCase().includes(term))
    );
  });

  const filteredCommon = showCommonPorts ? WELL_KNOWN_PORTS.filter(p => {
    if (!searchTerm) return true;
    const term = searchTerm.toLowerCase();
    return (
      p.port.toString().includes(term) ||
      p.label.toLowerCase().includes(term) ||
      p.description.toLowerCase().includes(term)
    );
  }) : [];

  // Flat list for keyboard navigation
  const flatItems = useMemo(() => [
    ...filteredExposed.map(p => ({ type: 'exposed', port: p.publicPort, data: p })),
    ...filteredCommon.map(p => ({ type: 'common', port: p.port, data: p }))
  ], [filteredExposed, filteredCommon]);

  const hasResults = flatItems.length > 0;

  // Reset highlight when filter changes
  useEffect(() => {
    setHighlightIndex(-1);
  }, [searchTerm]);

  // Scroll highlighted item into view
  useEffect(() => {
    if (highlightIndex >= 0 && itemRefs.current[highlightIndex]) {
      itemRefs.current[highlightIndex].scrollIntoView({ block: 'nearest' });
    }
  }, [highlightIndex]);

  const updateCoords = () => {
    if (containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      setCoords({
        top: rect.bottom + window.scrollY,
        left: rect.left + window.scrollX,
        width: rect.width
      });
    }
  };

  const openDropdown = () => {
    if (!isOpen) {
      updateCoords();
      setIsOpen(true);
      setHighlightIndex(-1);
    }
  };

  const selectItem = (port) => {
    clearTimeout(blurTimeoutRef.current);
    onChange(port.toString());
    setIsOpen(false);
    inputRef.current?.focus();
  };

  const handleBlur = () => {
    blurTimeoutRef.current = setTimeout(() => {
      setIsOpen(false);
    }, 150);
  };

  const handleFocus = () => {
    clearTimeout(blurTimeoutRef.current);
    openDropdown();
  };

  const handleKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      openDropdown();
      setHighlightIndex(prev => (prev + 1) % Math.max(flatItems.length, 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      openDropdown();
      setHighlightIndex(prev => prev <= 0 ? flatItems.length - 1 : prev - 1);
    } else if (e.key === 'Enter') {
      if (isOpen && highlightIndex >= 0 && highlightIndex < flatItems.length) {
        e.preventDefault();
        selectItem(flatItems[highlightIndex].port);
      } else if (isOpen) {
        // If exactly one result, auto-select it
        if (flatItems.length === 1) {
          e.preventDefault();
          selectItem(flatItems[0].port);
        }
      }
    } else if (e.key === 'Escape') {
      setIsOpen(false);
    } else if (e.key === 'Tab') {
      setIsOpen(false);
    }
  };

  // Determine if the current value matches a known port for the hint label
  const matchedPort = useMemo(() => {
    const num = value;
    if (!num) return null;
    const exposed = exposedPorts.find(p => p.publicPort.toString() === num);
    if (exposed) return exposed.containerName;
    const common = WELL_KNOWN_PORTS.find(p => p.port.toString() === num);
    if (common) return common.label;
    return null;
  }, [value, exposedPorts]);

  return (
    <div ref={containerRef} style={{ position: 'relative', width: '100%' }}>
      <input
        ref={inputRef}
        type="text"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          openDropdown();
        }}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        style={{
          width: '100%',
          padding: '8px',
          paddingRight: matchedPort ? '80px' : '28px',
          fontSize: '13px',
          backgroundColor: 'var(--bg-secondary)',
          border: `1px solid ${isOpen ? 'var(--color-accent)' : 'var(--border-color)'}`,
          borderRadius: '4px',
          color: 'var(--text-primary)',
          height: '34px',
          boxSizing: 'border-box',
          outline: 'none',
          fontVariantNumeric: 'tabular-nums'
        }}
      />
      {matchedPort && (
        <span style={{
          position: 'absolute',
          right: '28px',
          top: '50%',
          transform: 'translateY(-50%)',
          fontSize: '11px',
          color: 'var(--color-accent)',
          fontWeight: '600',
          pointerEvents: 'none',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          maxWidth: '50px'
        }}>
          {matchedPort}
        </span>
      )}
      <ChevronDown
        size={14}
        style={{
          position: 'absolute',
          right: '8px',
          top: '50%',
          transform: `translateY(-50%) ${isOpen ? 'rotate(180deg)' : ''}`,
          transition: 'transform 0.2s',
          color: 'var(--text-secondary)',
          pointerEvents: 'none'
        }}
      />

      {isOpen && createPortal(
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 9998, cursor: 'default' }}
            onMouseDown={(e) => {
              // Prevent blur so we can close cleanly
              if (!containerRef.current?.contains(e.target)) {
                setIsOpen(false);
              }
            }}
          />
          <div className="custom-select-options" style={{
            position: 'fixed',
            top: coords.top + 4,
            right: window.innerWidth - (coords.left + coords.width),
            minWidth: '220px',
            backgroundColor: 'var(--bg-panel)',
            border: '1px solid var(--border-subtle)',
            borderRadius: '4px',
            boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
            zIndex: 9999,
            maxHeight: '300px',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column'
          }}>
            {!hasResults && (
              <div style={{ padding: '12px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '12px' }}>
                No matching ports found
              </div>
            )}

            {filteredExposed.length > 0 && (
              <>
                <div style={{ padding: '6px 12px', fontSize: '11px', fontWeight: '600', color: 'var(--text-secondary)', backgroundColor: 'var(--bg-hover)', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                  Exposed Ports
                </div>
                {filteredExposed.map((pm, idx) => {
                  const flatIdx = idx;
                  return (
                    <div
                      key={`exposed-${idx}`}
                      ref={el => itemRefs.current[flatIdx] = el}
                      className="custom-option"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        selectItem(pm.publicPort);
                      }}
                      style={{
                        padding: '8px 12px',
                        cursor: 'pointer',
                        fontSize: '13px',
                        color: 'var(--text-primary)',
                        borderBottom: '1px solid var(--border-subtle)',
                        transition: 'background 0.1s',
                        backgroundColor: highlightIndex === flatIdx ? 'var(--bg-hover)' : 'transparent'
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'var(--bg-hover)'; setHighlightIndex(flatIdx); }}
                      onMouseLeave={(e) => { if (highlightIndex !== flatIdx) e.currentTarget.style.backgroundColor = 'transparent'; }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', pointerEvents: 'none' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <span style={{ color: 'var(--text-primary)', fontWeight: '500' }}>{pm.publicPort}</span>
                          <span style={{ color: 'var(--text-secondary)' }}>→</span>
                          <span style={{ color: 'var(--text-secondary)' }}>{pm.privatePort}</span>
                        </div>
                        <div style={{ fontSize: '11px', color: 'var(--color-accent)', marginLeft: '12px' }}>{pm.containerName}</div>
                      </div>
                    </div>
                  );
                })}
              </>
            )}

            {filteredCommon.length > 0 && (
              <>
                <div style={{ padding: '6px 12px', fontSize: '11px', fontWeight: '600', color: 'var(--text-secondary)', backgroundColor: 'var(--bg-hover)', textTransform: 'uppercase', letterSpacing: '0.5px', borderTop: filteredExposed.length > 0 ? '1px solid var(--border-subtle)' : 'none' }}>
                  Common Ports
                </div>
                {filteredCommon.map((p, idx) => {
                  const flatIdx = filteredExposed.length + idx;
                  return (
                    <div
                      key={`common-${idx}`}
                      ref={el => itemRefs.current[flatIdx] = el}
                      className="custom-option"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        selectItem(p.port);
                      }}
                      style={{
                        padding: '8px 12px',
                        cursor: 'pointer',
                        fontSize: '13px',
                        color: 'var(--text-primary)',
                        borderBottom: idx < filteredCommon.length - 1 ? '1px solid var(--border-subtle)' : 'none',
                        transition: 'background 0.1s',
                        backgroundColor: highlightIndex === flatIdx ? 'var(--bg-hover)' : 'transparent'
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'var(--bg-hover)'; setHighlightIndex(flatIdx); }}
                      onMouseLeave={(e) => { if (highlightIndex !== flatIdx) e.currentTarget.style.backgroundColor = 'transparent'; }}
                    >
                      <div
                        style={{ display: 'flex', alignItems: 'center', width: '100%' }}
                        title={`${p.label} - ${p.description}`}
                      >
                        <div style={{ width: '45px', textAlign: 'right', marginRight: '12px', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                          <span style={{ color: 'var(--text-primary)', fontWeight: '500' }}>{p.port}</span>
                        </div>
                        <div style={{ width: '65px', textAlign: 'left', marginRight: '8px', flexShrink: 0 }}>
                          <span style={{ color: 'var(--color-accent)', fontSize: '12px', fontWeight: 'bold' }}>{p.label}</span>
                        </div>
                        <div style={{ flex: 1, minWidth: 0, textAlign: 'left', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          <span style={{ color: 'var(--text-secondary)', fontSize: '12px' }}>{p.description}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </div>
        </>,
        document.body
      )}
    </div>
  );
};

// Copyable Text Component
const Copyable = ({ text, children, style = {} }) => {
  const [showCopy, setShowCopy] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopy = (e) => {
    e.stopPropagation();
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <span
      onMouseEnter={() => setShowCopy(true)}
      onMouseLeave={() => setShowCopy(false)}
      style={{
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        userSelect: 'text',
        cursor: 'text',
        ...style
      }}
      onClick={(e) => e.stopPropagation()} // Prevent row click
    >
      {children || text}
      <span
        onClick={handleCopy}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: 'pointer',
          opacity: showCopy || copied ? 1 : 0,
          transition: 'opacity 0.2s',
          color: copied ? '#238636' : 'var(--text-secondary)',
          padding: '2px',
          borderRadius: '4px',
          backgroundColor: showCopy ? 'rgba(255,255,255,0.1)' : 'transparent'
        }}
        title="Copy to clipboard"
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
      </span>
    </span>
  );
};

// Preset cluster URLs offered as a dropdown in the edit-cluster dialog.
// Users can still type any URL (the input accepts free-form values).
const CLUSTER_URL_PRESETS = [
  'https://zedcontrol.zededa.net',
  'https://zedcontrol.gmwtus.zededa.net',
  'https://zedcontrol.pmwtus.zededa.net',
  'https://zedcontrol.pacteu.zededa.net',
];

// Small uppercase caption above a group of config chips (EdgeView / Configuration).
const configLabelStyle = { fontSize: '12px', color: '#888', marginBottom: '10px', textTransform: 'uppercase', letterSpacing: '0.5px' };

function App() {
  const [config, setConfig] = useState({ baseUrl: '', apiToken: '', clusters: [], activeCluster: '' });
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [authError, setAuthError] = useState(false); // Track authentication failures
  // Lets the user temporarily hide the persistent auth banner. This is NOT the same as
  // clearing authError (which still gates stale device data) — it only hides the banner.
  // It auto-resets when the auth episode ends (authError → false, see effect below) and
  // on any fresh user-initiated 401 (handleAuthError), so the banner reappears on the
  // next real failure rather than being dismissed forever.
  const [authErrorDismissed, setAuthErrorDismissed] = useState(false);
  const authErrorAtRef = useRef(0); // when authError was raised; 0 while clear
  useEffect(() => {
    authErrorAtRef.current = authError ? Date.now() : 0;
    if (!authError) setAuthErrorDismissed(false);
  }, [authError]);
  const [deviceCache, setDeviceCache] = useState(null); // { devices, projects, updatedAt, isRefreshing }
  const [cacheLoaded, setCacheLoaded] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  // When set to a cluster name, that cluster's token field opens in edit mode
  // focused — used to deep-link from the "expired token" prompt.
  const [focusTokenCluster, setFocusTokenCluster] = useState('');
  const [showAbout, setShowAbout] = useState(false);
  const [showClusterDropdown, setShowClusterDropdown] = useState(null); // null | 'header' | 'icon'
  const clusterDropdownRef = useRef(null);
  const clusterHeaderRef = useRef(null);
  // Type-to-filter state for the Switch Cluster popover. The highlight indexes
  // into the *filtered* list and is shared by keyboard (arrows) and mouse
  // (hover) so the two never show competing highlights.
  const [clusterSwitchQuery, setClusterSwitchQuery] = useState('');
  const [clusterSwitchHighlight, setClusterSwitchHighlight] = useState(0);
  const clusterSwitchListRef = useRef(null);
  const clusterSwitchKeyNavRef = useRef(false);
  const deviceSearchInputRef = useRef(null);
  const [selectedNode, setSelectedNode] = useState(null);
  // Current device id for async handlers: after an await, compare against it
  // so a slow response can't write one device's status while another is shown.
  const selectedNodeIdRef = useRef(null);
  useEffect(() => { selectedNodeIdRef.current = selectedNode?.id ?? null; }, [selectedNode]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [enterprise, setEnterprise] = useState(null);
  const [userInfo, setUserInfo] = useState(null);
  const [projects, setProjects] = useState({});
  const projectsLoadedRef = useRef(false);

  // Tracks the cluster the user is currently on. Updated synchronously at the
  // start of a cluster switch so any in-flight async work from the old cluster
  // (polling fetchCache, loadUserInfo, the delayed inline fetch in
  // activateCluster) can short-circuit before writing stale data into React
  // state. This is what prevents the "old cluster's list flashes for 20–30s
  // after switching" symptom.
  const activeClusterRef = useRef('');

  // Theme State
  // Default to 'auto' if no theme is set
  const [theme, setTheme] = useState(() => localStorage.getItem('theme') || 'auto');

  useEffect(() => {
    const applyTheme = (targetTheme) => {
      let activeTheme = targetTheme;
      if (targetTheme === 'auto') {
        activeTheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
      document.documentElement.setAttribute('data-theme', activeTheme);
    };

    applyTheme(theme);
    localStorage.setItem('theme', theme);

    // Listener for system theme changes when in auto mode
    if (theme === 'auto') {
      const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      const handleChange = () => applyTheme('auto');
      mediaQuery.addEventListener('change', handleChange);
      return () => mediaQuery.removeEventListener('change', handleChange);
    }
  }, [theme]);

  // Click-outside handler for cluster dropdown
  useEffect(() => {
    if (!showClusterDropdown) return;
    const handleClickOutside = (e) => {
      const inIcon = clusterDropdownRef.current && clusterDropdownRef.current.contains(e.target);
      const inHeader = clusterHeaderRef.current && clusterHeaderRef.current.contains(e.target);
      if (!inIcon && !inHeader) {
        setShowClusterDropdown(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showClusterDropdown]);

  // Every way of closing the cluster popover (Escape, outside click, picking a
  // cluster, toggling the trigger) funnels through showClusterDropdown → null,
  // so reset the filter here rather than at each call site.
  const clusterDropdownWasOpenRef = useRef(false);
  useEffect(() => {
    if (showClusterDropdown) {
      clusterDropdownWasOpenRef.current = true;
      // Start on the active cluster so Enter right after opening is a no-op
      // rather than a switch to whichever cluster happens to be listed first.
      const activeIdx = config.clusters
        .filter(c => c.baseUrl && c.apiToken)
        .findIndex(c => c.name === config.activeCluster);
      setClusterSwitchHighlight(Math.max(activeIdx, 0));
      return;
    }
    setClusterSwitchQuery('');
    setClusterSwitchHighlight(0);
    // The filter input had focus and just unmounted; hand focus back to the
    // device search box so keyboard navigation keeps working after closing.
    if (clusterDropdownWasOpenRef.current) {
      clusterDropdownWasOpenRef.current = false;
      if (!document.activeElement || document.activeElement === document.body) {
        deviceSearchInputRef.current?.focus();
      }
    }
  }, [showClusterDropdown]);

  // Keep the keyboard-highlighted cluster visible in the scrolling list. Only
  // for arrow-key moves: scrolling on hover would nudge a half-visible row out
  // from under the pointer.
  useEffect(() => {
    if (!showClusterDropdown || !clusterSwitchKeyNavRef.current) return;
    clusterSwitchKeyNavRef.current = false;
    const el = clusterSwitchListRef.current?.querySelector(`[data-cluster-index="${clusterSwitchHighlight}"]`);
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [clusterSwitchHighlight, showClusterDropdown]);


  const toggleTheme = () => {
    // Cycle: dark -> light -> auto -> dark
    setTheme(prev => {
      if (prev === 'dark') return 'light';
      if (prev === 'light') return 'auto';
      return 'dark';
    });
  };

  // Device Details State
  const [services, setServices] = useState(null);
  const [loadingServices, setLoadingServices] = useState(false);
  const [sshStatus, setSshStatus] = useState(null);
  // Latest sshStatus for async handlers (e.g. a toast action created by a
  // tunnel flow that started several renders ago) — avoids stale closures.
  const sshStatusRef = useRef(null);
  useEffect(() => { sshStatusRef.current = sshStatus; }, [sshStatus]);
  // Ext. Policy chip attention after a tunnel was denied because the device's
  // External Connection Policy is off. 0 = none; each denial bumps it, which
  // remounts the chip (via key) so the finite pulse replays. Cleared when the
  // chip is clicked, the policy becomes enabled, or the selected node changes.
  const [extPolicyAttention, setExtPolicyAttention] = useState(0);
  const extPolicyChipRef = useRef(null);
  useEffect(() => { if (sshStatus?.externalPolicy) setExtPolicyAttention(0); }, [sshStatus?.externalPolicy]);
  useEffect(() => { setExtPolicyAttention(0); }, [selectedNode?.id]);
  useEffect(() => {
    if (!extPolicyAttention) return;
    const el = extPolicyChipRef.current;
    if (!el || typeof el.scrollIntoView !== 'function') return; // jsdom lacks it
    const reduceMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
  }, [extPolicyAttention]);
  const [sessionStatus, setSessionStatus] = useState(null);
  const [loadingSSH, setLoadingSSH] = useState(false);
  const [expandedServiceId, setExpandedServiceId] = useState(null);
  const [expandedServiceContainers, setExpandedServiceContainers] = useState({});
  const [highlightTunnels, setHighlightTunnels] = useState(false);
  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  // A Connect or Disconnect request is in flight: the toggle is disabled so a
  // second click can't fire a duplicate controller call.
  const [edgeViewToggleBusy, setEdgeViewToggleBusy] = useState(false);
  const [activeTunnels, setActiveTunnels] = useState([]); // Track active tunnels across all devices
  const [showGlobalTunnels, setShowGlobalTunnels] = useState(false);
  const [tunnelConnected, setTunnelConnected] = useState(false);
  const [tunnelLoading, setTunnelLoading] = useState(null);
  // Removed loadingMessage and tunnelLoadingMessage in favor of globalStatus
  const [sshUser, setSshUser] = useState('root');
  const [sshPassword, setSshPassword] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [sshTunnelConfig, setSshTunnelConfig] = useState(null);
  const [logs, setLogs] = useState([]);
  const [showTerminal, setShowTerminal] = useState(false);
  const [localPort, setLocalPort] = useState(null);
  const [tcpTunnelConfig, setTcpTunnelConfig] = useState(null); // { ip, appName }
  const [tcpPortInput, setTcpPortInput] = useState('');
  const [tcpIpInput, setTcpIpInput] = useState('');
  const [tcpError, setTcpError] = useState('');

  // Update state
  const [updateState, setUpdateState] = useState({
    status: 'not-available', // 'not-available', 'available', 'downloading', 'downloaded', 'error', 'dismissed'
    version: null,
    downloadProgress: 0,
    error: null
  });

  // Secure storage migration state
  const [migrationState, setMigrationState] = useState({
    needed: false,
    inProgress: false,
    completed: false,
    error: null,
    encryptionAvailable: true,
    requiresReauth: false
  });

  // Lock state - removed as we are reverting to auto-unlock
  // const [isLocked, setIsLocked] = useState(false);
  // const [unlocking, setUnlocking] = useState(false);

  // Dropdown state
  const [showTerminalMenu, setShowTerminalMenu] = useState(false);
  const [showVncMenu, setShowVncMenu] = useState(false);
  const [vncMenuAppId, setVncMenuAppId] = useState(null);
  const dropdownRef = useRef(null);

  // SSH quick-connect popover state
  const [sshPopover, setSshPopover] = useState(null);
  // SSH setup popover ('terminal' or a management IP), and the node whose SSH
  // key was just pushed and is still being applied by the device.
  const [sshSetupPrompt, setSshSetupPrompt] = useState(null);
  const [sshApplyingFor, setSshApplyingFor] = useState(null);
  const [shellPrompt, setShellPrompt] = useState(null); // { containerName: string, username: string }

  // Helper for starting container shell
  const handleContainerShell = async (app, c, username = 'root', password = '') => {
    // Determine App IP:
    // For Docker Compose, we need the runtime IP (VM IP).
    // 1. Try to find it in the port mappings first.

    console.log('[DEBUG-SHELL] Analyzing App:', {
      id: app.id,
      name: app.name,
      type: app.appType,
      ips: app.ips,
      internalIps: app.internalIps
    });

    // Derive servicesList from state
    const servicesList = Array.isArray(services) ? services : (services?.services || []);

    let targetAppIp = null;

    // STRATEGY CHANGE: For Docker Compose, PREFER correlation over PortMaps to find the Internal (Airgapped) IP.
    // PortMaps often contain the External IP (e.g. 192.168.x.x) which is not reachable via SSH tunnel.
    if (app.appType === 'APP_TYPE_DOCKER_COMPOSE') {
      console.log('[DEBUG-SHELL] Accessing correlation logic for Docker Compose app (PRIORITY)');

      // First, check if this Docker Compose app itself has internal IPs (airgapped network)
      if (app.internalIps && app.internalIps.length > 0) {
        targetAppIp = app.internalIps[0];
        console.log('[DEBUG-SHELL] Found Internal IP directly on Docker Compose app:', targetAppIp);
        addLog(`Using Docker Compose app's own Internal IP: ${targetAppIp}`, 'info');
      }

      const appExternalIps = app.ips || [];
      console.log('[DEBUG-SHELL] App External IPs:', appExternalIps);

      // If no self-internal IP, find sibling app that:
      // - Shares at least one External IP with this app
      // - Has an Internal IP (identified by backend via airgapped network)
      if (!targetAppIp) {
        const runtimeApp = servicesList.find(otherApp => {
          if (otherApp.id === app.id) return false;

          const otherIps = otherApp.ips || [];
          const hasSharedIp = otherIps.some(ip => appExternalIps.includes(ip));
          const hasInternalIps = otherApp.internalIps && otherApp.internalIps.length > 0;

          // Log candidates for debugging
          if (hasSharedIp) {
            console.log('[DEBUG-SHELL] Candidate Sibling:', {
              name: otherApp.name,
              sharedIp: true,
              hasInternalIps: hasInternalIps,
              internalIps: otherApp.internalIps
            });
          }

          return hasSharedIp && hasInternalIps;
        });

        if (runtimeApp) {
          targetAppIp = runtimeApp.internalIps[0];
          console.log('[DEBUG-SHELL] Found deterministic Runtime IP via correlation:', targetAppIp, 'from app:', runtimeApp.name);
          addLog(`Found deterministic Runtime IP via correlation: ${targetAppIp}`, 'info');
        } else {
          console.log('[DEBUG-SHELL] Correlation failed: No matching sibling app found with Internal IPs. Trying heuristic fallback...');

          // Fallback: Find sibling that shares IP, and pick its OTHER ip (heuristic)
          const fallbackApp = servicesList.find(otherApp => {
            if (otherApp.id === app.id) return false;
            const otherIps = otherApp.ips || [];
            return otherIps.some(ip => appExternalIps.includes(ip));
          });

          if (fallbackApp) {
            // Check if fallback app has internalIps from backend
            if (fallbackApp.internalIps && fallbackApp.internalIps.length > 0) {
              targetAppIp = fallbackApp.internalIps[0];
              console.log('[DEBUG-SHELL] Found Runtime IP via fallback app internalIps:', targetAppIp, 'from app:', fallbackApp.name);
              addLog(`Found Runtime IP via fallback: ${targetAppIp}`, 'info');
            } else {
              const otherIps = fallbackApp.ips || [];
              // Find IP that is NOT in appExternalIps
              const uniqueIps = otherIps.filter(ip => !appExternalIps.includes(ip));
              if (uniqueIps.length > 0) {
                targetAppIp = uniqueIps[0];
                console.log('[DEBUG-SHELL] Found Runtime IP via Heuristic (Non-Shared IP):', targetAppIp, 'from app:', fallbackApp.name, 'candidates:', uniqueIps);
                addLog(`Found Runtime IP via Heuristic: ${targetAppIp}`, 'info');
              }
            }
          }

          if (!targetAppIp) {
            console.log('[DEBUG-SHELL] Heuristic fallback failed.');
            // Log all services for deep debugging
            console.log('[DEBUG-SHELL] All Available Services:', servicesList.map(s => ({
              name: s.name,
              ips: s.ips,
              internalIps: s.internalIps
            })));
          }
        }
      }

    }

    // Fallback: Check PortMaps (for non-Compose or if correlation failed)
    if (!targetAppIp && c.portMaps && c.portMaps.length > 0) {
      const pmWithRuntime = c.portMaps.find(pm => pm.runtimeIp);
      if (pmWithRuntime) {
        targetAppIp = pmWithRuntime.runtimeIp;
        console.log('[DEBUG-SHELL] Found Runtime IP in PortMap:', targetAppIp);
      }
    }

    // Final Fallback: Use first available app IP
    if (!targetAppIp && app.ips && app.ips.length > 0) {
      targetAppIp = app.ips[0];
      console.log('[DEBUG-SHELL] Fallback to App IP:', targetAppIp);
    }

    console.log('[DEBUG-SHELL] Final StartContainerShell Params:', {
      nodeId: selectedNode.id,
      appName: app.name,
      containerName: c.containerName,
      appType: app.appType,
      targetAppIp,
      username
    });

    setTunnelLoading(`shell-${c.containerName}`);
    setGlobalStatus({ type: 'loading', message: `Opening shell in ${c.containerName}...` });
    addLog(`Opening shell in container: ${c.containerName}`, 'info');

    let pollInterval = null;
    try {
      // Poll progress for shell connection
      pollInterval = setInterval(async () => {
        try {
          const progress = await GetConnectionProgress(selectedNode.id);
          if (progress && progress.status) {
            setGlobalStatus({ type: 'loading', message: progress.status });
          }
        } catch (e) { /* ignore */ }
      }, 500);

      const result = await startContainerShell(
        selectedNode.id,
        app.name,
        c.containerName,
        '/bin/sh', // default shell
        app.appType,
        targetAppIp,
        username,
        password,
        app.id // Pass App ID (UUID) for container name resolution
      );
      clearInterval(pollInterval);
      pollInterval = null;

      if (result.success) {
        addLog(`Container shell opened for ${c.containerName}`, 'success');
      } else {
        addLog(`Failed to open shell: ${result.error}`, 'error');
      }
    } catch (err) {
      if (pollInterval) clearInterval(pollInterval);
      addLog(`Failed to open shell: ${err.message}`, 'error');
    } finally {
      if (pollInterval) clearInterval(pollInterval);
      setTunnelLoading(null);
      setGlobalStatus(null);
    }
  }; // { ip, appName, username }
  const sshPopoverRef = useRef(null);

  // Settings editing state
  const [editingCluster, setEditingCluster] = useState({ name: '', baseUrl: '', apiToken: '', environment: '' });
  const [clusterFilter, setClusterFilter] = useState('');
  const [refreshSpinHold, setRefreshSpinHold] = useState(false);
  const [viewingClusterName, setViewingClusterName] = useState('');
  const [viewingUserInfo, setViewingUserInfo] = useState(null);
  const [loadingTokenInfo, setLoadingTokenInfo] = useState(false);
  const [showTokenStatus, setShowTokenStatus] = useState(false);
  const [showTokenGuide, setShowTokenGuide] = useState(false);
  const [saveStatus, setSaveStatus] = useState('');
  const [tokenStatus, setTokenStatus] = useState(null);
  // { state: 'idle' | 'checking' | 'ok' | 'warn' | 'error', message: string }
  const [baseUrlProbe, setBaseUrlProbe] = useState({ state: 'idle' });
  // Whether the Base URL preset dropdown is open in the edit dialog.
  // We render our own dropdown instead of a native <datalist> because
  // datalist filters options based on the current input value — so as
  // soon as one URL is typed, the other presets disappear.
  const [showBaseUrlPresets, setShowBaseUrlPresets] = useState(false);
  const baseUrlPresetsRef = useRef(null);
  // Collapsible "Authorized SSH Keys" audit panel on the device-details view.
  const [showAuthorizedKeys, setShowAuthorizedKeys] = useState(false);
  const [settingsError, setSettingsError] = useState(null); // Track settings save errors
  const [globalStatus, setGlobalStatus] = useState(null);
  // When set to a nodeID, the global status banner shows a "Cancel" action
  // wired to CancelConnection(nodeID). Set while a connection attempt
  // (EVE-OS SSH session, SSH tunnel, VNC tunnel, TCP tunnel) is in flight.
  const [cancellableConnection, setCancellableConnection] = useState(null);
  // Authoritative signal that the user clicked the connection-toast Cancel
  // button. The onCancel handler sets this (and already logs "Connection
  // attempts cancelled"), so per-flow catch blocks can suppress their own
  // duplicate log. We can't rely on the error text: a genuine "all probe
  // rounds failed" error embeds "...cancelled: context deadline exceeded",
  // which previously matched the cancel filter and was silently swallowed.
  const userCancelledConnectionRef = useRef(false);
  const [sshError, setSshError] = useState(null);
  // Last SSH update timestamp
  const [lastSSHUpdate, setLastSSHUpdate] = useState(0);

  // Collect Info State (removed modal state, kept only for tracking job if needed, but logic is moved to global status)
  // Actually we need to track jobId to poll status.
  const collectInfoJobRef = useRef(null);

  // Compose Diagnostics State
  const composeDiagJobRef = useRef(null);
  const [diagPrompt, setDiagPrompt] = useState(null); // { app, idx }

  const handleTokenPaste = (token) => {
    setEditingCluster({ ...editingCluster, apiToken: token });
    // Token verification disabled - will be re-enabled in future
    setTokenStatus(null);
  };

  // Clear the cluster URL probe state whenever the user switches to a
  // different cluster in the edit dialog — otherwise the warning/ok badge
  // from the previous cluster would briefly appear next to the new URL.
  useEffect(() => {
    setBaseUrlProbe({ state: 'idle' });
    setShowBaseUrlPresets(false);
  }, [viewingClusterName]);

  // Close the Base URL preset dropdown on outside click.
  useEffect(() => {
    if (!showBaseUrlPresets) return;
    const onDocClick = (e) => {
      if (baseUrlPresetsRef.current && !baseUrlPresetsRef.current.contains(e.target)) {
        setShowBaseUrlPresets(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [showBaseUrlPresets]);

  // Sync tunnels on node selection (polling + diff-based logging)
  useEffect(() => {
    if (!selectedNode) {
      // Keep activeTunnels as a global list across navigation.
      return;
    }

    let cancelled = false;

    const fetchTunnels = async () => {
      if (!selectedNode || cancelled) return;
      try {
        const tunnels = await ListTunnels(selectedNode.id);

        if (tunnels === null) {
          // Special case: transport-level oddity (empty body). We keep the
          // current activeTunnels state and avoid treating this as a closure.
          return;
        }

        if (!Array.isArray(tunnels)) {
          return;
        }

        const mapped = tunnels.map(t => {
          const rawTarget = t.TargetIP || '';
          const [ipPart, portPart] = rawTarget.split(':');
          const targetPort = parseInt(portPart || '0', 10);

          // Derive a more user-friendly tunnel type for well-known ports.
          let type = t.Type || 'TCP';
          if (type === 'TCP') {
            if (targetPort === 22) {
              type = 'SSH';
            } else if (targetPort === 5900) {
              type = 'VNC';
            }
          }

          return {
            id: t.ID,
            nodeId: t.NodeID,
            nodeName: t.NodeName || selectedNode.name,
            projectId: t.ProjectID || selectedNode.project,
            type,
            protocol: protocolOf(t),
            targetIP: ipPart || '',
            targetPort,
            localPort: t.LocalPort,
            createdAt: t.CreatedAt,
            status: t.Status || 'active',
            error: t.Error || '',
            isEncrypted: t.IsEncrypted,
            bytesSent: t.BytesSent || 0,
            bytesReceived: t.BytesReceived || 0,
            lastActivity: t.LastActivity ? new Date(t.LastActivity).getTime() : 0,
            lastRecoveryAt: t.LastRecovery?.At ? new Date(t.LastRecovery.At).getTime() : 0,
            lastRecoveryReason: t.LastRecovery?.Reason || '',
            lastRecoveryDetail: t.LastRecovery?.Detail || '',
            instId: typeof t.InstID === 'number' ? t.InstID : null,
            activeClients: typeof t.ActiveClients === 'number' ? t.ActiveClients : null,
          };
        });

        setActiveTunnels(prev => {
          // Compute diffs for activity logging (per-node)
          const prevForNode = prev.filter(t => t.nodeId === selectedNode.id);
          const prevIds = new Set(prevForNode.map(t => t.id));
          const newIds = new Set(mapped.map(t => t.id));
          const prevById = new Map(prevForNode.map(t => [t.id, t]));

          // New tunnels detected by polling
          mapped.forEach(t => {
            if (!prevIds.has(t.id)) {
              addLog(`Tunnel active: ${t.type} localhost:${t.localPort} -> ${t.targetIP}:${t.targetPort}`, 'info');
            }
          });

          // Recovery events: an in-flight SSH session was severed by a tunnel
          // WS reconnect. Surface a clear activity-log message; built-in
          // TerminalView windows handle their own auto-recovery.
          mapped.forEach(t => {
            if (!t.lastRecoveryAt) return;
            const prevT = prevById.get(t.id);
            const prevAt = prevT?.lastRecoveryAt || 0;
            if (t.lastRecoveryAt > prevAt) {
              const detail = t.lastRecoveryDetail || `SSH session on localhost:${t.localPort} was severed.`;
              addLog(
                `${detail} ` +
                `External terminal: reconnect with \`ssh -p ${t.localPort} root@localhost\`. ` +
                `Built-in terminal: will auto-reconnect.`,
                'error'
              );
            }
          });

          // Tunnels that transitioned to failed state
          mapped
            .filter(t => t.status === 'failed')
            .forEach(t => {
              const prevT = prevById.get(t.id);
              if (!prevT || prevT.status !== 'failed') {
                const reason = t.error || 'device is not connected to EdgeView (no device online)';
                addLog(
                  `Tunnel failed: ${t.type} localhost:${t.localPort} -> ${t.targetIP}:${t.targetPort} — ${reason}`,
                  'error'
                );
              }
            });

          // Closed tunnels detected by polling (IDs no longer present).
          // Skip tunnels we already announced — the OnTunnelClosing listener
          // (child-window close, tray close) and removeTunnel (in-app Stop
          // button) both log synchronously and mark status='terminating', so
          // logging again here would duplicate the line.
          prevForNode.forEach(t => {
            if (!newIds.has(t.id) && t.status !== 'terminating') {
              addLog(`Tunnel closed: ${t.type} localhost:${t.localPort} -> ${t.targetIP}:${t.targetPort}`, 'closed');
            }
          });

          // Merge: keep tunnels for other nodes + updated list for this node
          // Preserve username from previous tunnel state (not returned by backend)
          // Preserve a 'terminating' status across polls until the backend
          // actually drops the tunnel — otherwise the in-progress "Terminating..."
          // chip would flicker back to active for one poll cycle.
          const others = prev.filter(t => t.nodeId !== selectedNode.id);
          const prevByIdMap = new Map(prev.map(t => [t.id, t]));
          const mergedMapped = mapped.map(t => {
            const prevT = prevByIdMap.get(t.id);
            return {
              ...t,
              username: prevT?.username || '',
              status: prevT?.status === 'terminating' ? 'terminating' : t.status,
            };
          });
          return [...others, ...mergedMapped];
        });
      } catch (err) {
        console.error('Failed to list tunnels:', err);
      }
    };

    // Initial fetch
    fetchTunnels();
    // Poll every 5 seconds while this node is selected
    const intervalId = setInterval(fetchTunnels, 5000);

    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, [selectedNode]);

  // Poll all tunnels globally when the "All Tunnels" panel is open.
  // This catches tunnels closed from child windows (VNC viewer, terminal)
  // that bypass the per-node polling above.
  useEffect(() => {
    if (!showGlobalTunnels) return;

    let cancelled = false;

    const fetchAllTunnels = async () => {
      if (cancelled) return;
      try {
        const tunnels = await ListTunnels('');
        if (cancelled || tunnels === null || !Array.isArray(tunnels)) return;

        const mapped = tunnels.map(t => {
          const rawTarget = t.TargetIP || '';
          const [ipPart, portPart] = rawTarget.split(':');
          const targetPort = parseInt(portPart || '0', 10);

          let type = t.Type || 'TCP';
          if (type === 'TCP') {
            if (targetPort === 22) type = 'SSH';
            else if (targetPort === 5900) type = 'VNC';
          }

          return {
            id: t.ID,
            nodeId: t.NodeID,
            nodeName: t.NodeName || '',
            projectId: t.ProjectID || '',
            type,
            protocol: protocolOf(t),
            targetIP: ipPart || '',
            targetPort,
            localPort: t.LocalPort,
            createdAt: t.CreatedAt,
            status: t.Status || 'active',
            error: t.Error || '',
            isEncrypted: t.IsEncrypted,
            bytesSent: t.BytesSent || 0,
            bytesReceived: t.BytesReceived || 0,
            lastActivity: t.LastActivity ? new Date(t.LastActivity).getTime() : 0,
            lastRecoveryAt: t.LastRecovery?.At ? new Date(t.LastRecovery.At).getTime() : 0,
            lastRecoveryReason: t.LastRecovery?.Reason || '',
            lastRecoveryDetail: t.LastRecovery?.Detail || '',
            instId: typeof t.InstID === 'number' ? t.InstID : null,
            activeClients: typeof t.ActiveClients === 'number' ? t.ActiveClients : null,
          };
        });

        setActiveTunnels(prev => {
          const prevById = new Map(prev.map(t => [t.id, t]));

          // Recovery events from the global poll path too (covers tunnels
          // for nodes the user isn't currently focused on).
          mapped.forEach(t => {
            if (!t.lastRecoveryAt) return;
            const prevT = prevById.get(t.id);
            const prevAt = prevT?.lastRecoveryAt || 0;
            if (t.lastRecoveryAt > prevAt) {
              const detail = t.lastRecoveryDetail || `SSH session on localhost:${t.localPort} was severed.`;
              addLog(
                `${detail} ` +
                `External terminal: reconnect with \`ssh -p ${t.localPort} root@localhost\`. ` +
                `Built-in terminal: will auto-reconnect.`,
                'error'
              );
            }
          });

          // Preserve username from previous state (not returned by backend)
          // and preserve 'terminating' across polls (see per-node fetch).
          return mapped.map(t => {
            const prevT = prevById.get(t.id);
            return {
              ...t,
              username: prevT?.username || '',
              status: prevT?.status === 'terminating' ? 'terminating' : t.status,
            };
          });
        });
      } catch (err) {
        console.error('Failed to list all tunnels:', err);
      }
    };

    fetchAllTunnels();
    const intervalId = setInterval(fetchAllTunnels, 5000);

    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, [showGlobalTunnels]);

  // Cross-window tunnel teardown signal: child windows (TerminalView,
  // VncViewer) and the tray menu emit `tunnel-closing` right before they call
  // the DELETE endpoint. Mark the tunnel as 'terminating' so the active
  // tunnels list shows visible feedback ("Terminating...") and synchronously
  // log "Tunnel closed" — without this, the close message would only appear
  // up to 5 seconds later when the next poll reconciled the removal.
  useEffect(() => {
    const unlisten = OnTunnelClosing((payload) => {
      const tid = payload?.tunnelId;
      if (!tid) return;
      setActiveTunnels(prev => {
        const target = prev.find(t => t.id === tid);
        if (target && target.status !== 'terminating') {
          addLog(
            `Tunnel closed: ${target.type} localhost:${target.localPort} -> ${target.targetIP}:${target.targetPort}`,
            'closed'
          );
        }
        return prev.map(t => t.id === tid ? { ...t, status: 'terminating' } : t);
      });
    });
    return () => unlisten();
  }, []);

  // Notify the native tray whenever the set of active tunnels meaningfully
  // changes (a tunnel is added, removed, or fails), so it rebuilds its menu
  // immediately instead of lagging behind its own backstop poll. We diff a
  // signature of only the fields the tray renders, so routine 5s poll updates
  // (byte counters, and the frontend-only "terminating" status) don't emit.
  const traySigRef = useRef('');
  useEffect(() => {
    const sig = activeTunnels
      .filter(t => t.status !== 'failed')
      .map(t => `${t.id}|${t.type}|${t.localPort}|${t.nodeName || ''}`)
      .sort()
      .join(';');
    if (sig !== traySigRef.current) {
      traySigRef.current = sig;
      EmitTunnelsChanged();
    }
  }, [activeTunnels]);

  // Polling for device services (every 15-60 seconds while a node is selected)
  // This ensures VNC details and real-time status are updated as background enrichment finishes.
  useEffect(() => {
    if (!selectedNode || showSettings) {
      return;
    }

    let cancelled = false;
    let intervalId = null;
    let currentInterval = 15000;

    const pollServices = async () => {
      try {
        const result = await GetDeviceServices(selectedNode.id, selectedNode.name);
        if (!result || cancelled) return;

        try {
          const parsed = JSON.parse(result);
          const servicesList = parsed.services || [];

          if (cancelled) return;
          setServices(prev => {
            if (!prev) return parsed;
            const currentStr = JSON.stringify(prev);
            const newStr = JSON.stringify(parsed);
            if (currentStr !== newStr) return parsed;
            return prev;
          });

          // SMART POLLING: Check if we have "complete" data for all running services
          const isComplete = servicesList.length > 0 && servicesList.every(s => {
            if (s.status?.toUpperCase() !== 'RUNNING') return true;
            const hasIPs = s.ips && s.ips.length > 0;
            const isVM = s.appType === 'APP_TYPE_VM';
            const hasVNC = s.vncPort > 0;
            return hasIPs && (!isVM || hasVNC);
          });

          if (isComplete && currentInterval !== 60000) {
            console.log('Enrichment complete, slowing down poll to 60s');
            currentInterval = 60000;
            if (intervalId) clearInterval(intervalId);
            intervalId = setInterval(pollServices, currentInterval);
          }
        } catch (e) {
          console.error('Failed to parse polled services:', e);
        }
      } catch (err) {
        console.error('Service polling failed:', err);
      }
    };

    // Start polling immediately
    pollServices();
    intervalId = setInterval(pollServices, currentInterval);

    return () => {
      cancelled = true;
      if (intervalId) clearInterval(intervalId);
    };
  }, [selectedNode, showSettings]);

  // Keep selectedNode.status in sync with the latest device cache.
  // This ensures the device details view reflects status changes (e.g. offline→online)
  // that occur after the user opened the device details panel.
  useEffect(() => {
    if (!selectedNode || !deviceCache?.devices) return;
    const fresh = deviceCache.devices.find(d => d.id === selectedNode.id);
    if (fresh && fresh.status !== selectedNode.status) {
      setSelectedNode(prev => ({ ...prev, status: fresh.status }));
    }
  }, [deviceCache?.devices]);

  // Cache polling effect — fetches device cache from backend periodically.
  // Runs independently of showSettings so cluster switches populate data
  // immediately while the settings panel is still closing.
  // Uses fast polling (2s) while a refresh is in progress, then slows to 15s.
  useEffect(() => {
    if (!config.activeCluster) return;
    const myCluster = config.activeCluster;
    activeClusterRef.current = myCluster;
    let cancelled = false;
    let intervalId = null;
    let currentInterval = 2000; // Start fast to catch initial load / refresh completion

    const scheduleNext = (ms) => {
      if (intervalId) clearInterval(intervalId);
      currentInterval = ms;
      intervalId = setInterval(fetchCache, ms);
    };

    const fetchCache = async () => {
      try {
        const data = await GetDeviceCache();
        // Drop results if the effect has torn down OR the user switched
        // clusters mid-request. Both guards are needed: activateCluster flips
        // activeClusterRef before cancelled becomes true.
        if (cancelled || activeClusterRef.current !== myCluster || !data) return;
        setDeviceCache(data);
        // The backend's own refresh was rejected (after its cold-start
        // retries): the list is the disk copy and the token is dead.
        if (data.authFailed) setAuthError(true);
        // A list refreshed after the error was raised proves the token works
        // again (a cached list alone would not: its timestamp is older).
        else if (!data.refreshFailed && authErrorAtRef.current
          && Date.parse(data.updatedAt) > authErrorAtRef.current) setAuthError(false);
        if (!cacheLoaded && (data.devices?.length > 0 || !data.isRefreshing)) {
          setCacheLoaded(true);
        }
        // Derive projects map
        const map = {};
        (data.projects || []).forEach(p => { map[p.id] = p.name; });
        setProjects(map);
        projectsLoadedRef.current = true;

        // Adaptive polling: fast while refreshing, slow when idle
        if (data.isRefreshing && currentInterval !== 2000) {
          scheduleNext(2000);
        } else if (!data.isRefreshing && currentInterval !== 15000) {
          scheduleNext(15000);
        }
      } catch (err) {
        // Raise the persistent auth banner on a 401 from the background poll.
        // We intentionally do NOT clear it on a *successful* poll: GetDeviceCache
        // serves the locally-cached list while the token is dead (authFailed
        // above is how a dead token shows up), so a 200 proves nothing. Clearing
        // happens only on authoritative signals (VerifyToken valid /
        // GetDeviceServices success / cluster switch).
        if (isAuthError(err) || err.message?.includes('401')) setAuthError(true);
      } finally {
        if (!cancelled && activeClusterRef.current === myCluster) setLoading(false);
      }
    };

    // Only show skeleton on first load, not on every poll cycle
    if (!cacheLoaded) setLoading(true);
    fetchCache();
    intervalId = setInterval(fetchCache, currentInterval);
    return () => { cancelled = true; if (intervalId) clearInterval(intervalId); };
  }, [config.activeCluster]);


  const fetchViewingUserInfo = async (cluster) => {
    if (!cluster || !cluster.apiToken || !cluster.baseUrl) {
      setViewingUserInfo(null);
      setTokenStatus(null);
      return;
    }

    setLoadingTokenInfo(true);

    // Use VerifyToken directly to check the specific cluster credentials
    try {
      // Don't set loading state here to avoid flickering, just update when done
      const info = await VerifyToken(cluster.apiToken, cluster.baseUrl);

      if (info.valid) {
        setViewingUserInfo({
          tokenOwner: info.subject,
          tokenExpiry: info.expiresAt,
          tokenRole: info.role,
          lastLogin: info.lastLogin
        });
        setTokenStatus({ valid: true, message: 'Token valid' });
        // Authoritative "token works" signal (e.g. user pasted a fresh token and it
        // verified) — clear the persistent auth banner so it self-heals.
        setAuthError(false);
      } else {
        setViewingUserInfo(null);
        setTokenStatus({ valid: false, message: info.error || 'Invalid token' });
      }
    } catch (err) {
      console.error('Failed to verify token:', err);
      setViewingUserInfo(null);
      setTokenStatus({ valid: false, message: 'Verification failed' });
    } finally {
      setLoadingTokenInfo(false);
    }
  };

  // Sync editingCluster with activeCluster when settings open and load user info
  useEffect(() => {
    // Don't carry an open preset dropdown across a close/reopen of Settings.
    setShowBaseUrlPresets(false);
    if (showSettings) {
      // If we are opening settings, default to viewing the active cluster
      // Note: We avoid including config in dependencies to prevent overriding user selection
      // when adding/removing clusters.
      setViewingClusterName(config.activeCluster);
      const active = config.clusters.find(c => c.name === config.activeCluster);
      if (active) {
        setEditingCluster({ ...active });
        fetchViewingUserInfo(active);
      }
    }
  }, [showSettings]);

  // Helper to format relative time
  const getRelativeTime = (timestamp) => {
    const now = Date.now();
    const diff = timestamp - now;
    if (diff <= 0) return 'Expired';
    const hours = Math.floor(diff / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    if (hours > 24) {
      const days = Math.floor(hours / 24);
      return `${days}d ${hours % 24}h`;
    }
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
  };

  // SSH username persistence helpers (per-app)
  const getSavedSshUsername = (appName) => {
    try {
      const saved = localStorage.getItem(`ssh-username-${appName}`);
      return saved || 'root';
    } catch {
      return 'root';
    }
  };

  const saveSshUsername = (appName, username) => {
    try {
      localStorage.setItem(`ssh-username-${appName}`, username);
    } catch (err) {
      console.warn('Failed to save SSH username:', err);
    }
  };

  // Helper to format bytes
  const formatBytes = (bytes, decimals = 1) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  };

  // Derive a unified EdgeView expiry timestamp (ms since epoch) from
  // either sessionStatus or sshStatus, and whether it is already expired.
  const getExpiryInfo = () => {
    let ts = null;
    if (sessionStatus && sessionStatus.expiresAt) {
      ts = new Date(sessionStatus.expiresAt).getTime();
    } else if (sshStatus && sshStatus.expiry) {
      const parsed = parseInt(sshStatus.expiry, 10);
      if (!Number.isNaN(parsed)) {
        ts = parsed * 1000;
      }
    }
    if (!ts) {
      return { timestamp: null, expired: false, label: '-', colorClass: '' };
    }
    const now = Date.now();
    const diff = ts - now;
    const expired = diff <= 0;

    // Color coding: Green (>30min), Yellow (0-30min), Red (expired)
    let colorClass = '';
    if (expired) {
      colorClass = 'error'; // Red
    } else if (diff < 30 * 60 * 1000) {
      colorClass = 'mismatch'; // Yellow
    } else {
      colorClass = 'success'; // Green
    }

    return {
      timestamp: ts,
      expired,
      label: expired ? 'Expired' : getRelativeTime(ts),
      colorClass,
    };
  };

  const expiryInfo = getExpiryInfo();
  const sessionExpired = expiryInfo.expired;
  // Session is connected if we have a valid active session (non-expired with timestamp)
  // tunnelConnected is just a bonus verification, not required
  const isSessionConnected = !sessionExpired && expiryInfo.timestamp !== null;
  // GetSSHStatus reports 'unknown' only when the controller could not be
  // reached. The cached session still drives button gating (so a network blip
  // doesn't block an open tunnel), but the UI must not claim it as verified.
  const sessionUnverified = sshStatus?.status === 'unknown';
  // Whether the controller itself reports a session. Drives the
  // Connect/Disconnect toggle, which must follow the controller rather than
  // the local cache. The backend classifies it as cloudSession: "live",
  // "ended", or "indeterminate" (a token exists but its expiry is unreadable).
  // Indeterminate still offers Disconnect: there is a session, and offering
  // Connect would re-enable EdgeView on top of it.
  const cloudSessionLive = !sessionUnverified && (sshStatus?.cloudSession
    ? sshStatus.cloudSession !== 'ended'
    : parseInt(sshStatus?.expiry, 10) * 1000 > Date.now());
  const isDeviceOnline = isInteractive(selectedNode?.status);
  // SSH is usable except that this launcher's key isn't installed yet ("disabled":
  // no keys on the device, "mismatch": only other keys). Only then do the
  // terminal button and management-IP badges offer to fix it in place; with the
  // device offline or no session the other blocker comes first.
  const sshNeedsSetup = !!sshStatus && (sshStatus.status === 'disabled' || sshStatus.status === 'mismatch')
    && isDeviceOnline && isSessionConnected;
  const sshApplying = !!selectedNode && sshApplyingFor === selectedNode.id;
  const sshSetupTitle = sshStatus?.status === 'mismatch'
    ? "This launcher's SSH key isn't on the device. Click to add it."
    : "SSH isn't enabled on this device. Click to enable it.";

  // Device info (EVE version, uptime, resources, per-app CPU/memory): one
  // fetch + 60s poll per open device, shared by the Device section and the
  // Running Applications rows. Paused while the token is known dead (the
  // app-wide banner owns that); clearing authError resumes it.
  const deviceInfo = useDeviceInfo(
    selectedNode && !authError ? selectedNode.id : null,
    selectedNode?.name,
    isDeviceOnline,
    () => setAuthError(true),
  );
  // Per-app usage for the Running Applications rows, matched on app id.
  // Name is only a fallback when either side has no id.
  const workloadUsage = useMemo(() => {
    const byId = new Map();
    const byName = new Map();
    const list = Array.isArray(deviceInfo.info?.workloads) ? deviceInfo.info.workloads : [];
    list.forEach((w) => {
      if (w.id) byId.set(w.id, w);
      else if (w.name) byName.set(w.name, w);
    });
    return (app) => {
      const w = app.id ? (byId.get(app.id) || byName.get(app.name)) : list.find((x) => x.name === app.name);
      return w ? { text: formatWorkloadUsage(w, isDeviceOnline), workload: w } : null;
    };
  }, [deviceInfo.info, isDeviceOnline]);

  // Per-slot EdgeView session usage from the controller (informational).
  // Fetched while the device details are open and the cloud session is live,
  // refreshed every 15s and whenever this device's tunnel set changes. Any
  // failure leaves it null so the SESSIONS item falls back to the max alone.
  const [sessionsState, setSessionsState] = useState({ nodeId: null, data: null });
  const selectedNodeId = selectedNode?.id ?? null;
  const tunnelSig = activeTunnels
    .filter(t => t.nodeId === selectedNodeId)
    .map(t => t.id)
    .sort()
    .join(',');
  useEffect(() => {
    if (!selectedNodeId || !cloudSessionLive) {
      // A later reconnect must not show the previous session's counts.
      setSessionsState({ nodeId: null, data: null });
      return undefined;
    }
    let cancelled = false;
    let latestRequest = 0;
    const fetchSessions = async () => {
      const request = ++latestRequest;
      try {
        const data = await GetEdgeViewSessions(selectedNodeId);
        // Ignore a response that lands after navigating to another device,
        // or after a newer poll already answered.
        if (cancelled || request !== latestRequest || selectedNodeIdRef.current !== selectedNodeId) return;
        setSessionsState({ nodeId: selectedNodeId, data: data || null });
      } catch (err) {
        console.error('Failed to load EdgeView sessions:', err);
        if (!cancelled && request === latestRequest && selectedNodeIdRef.current === selectedNodeId) setSessionsState({ nodeId: selectedNodeId, data: null });
      }
    };
    fetchSessions();
    const intervalId = setInterval(fetchSessions, 15000);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, [selectedNodeId, cloudSessionLive, tunnelSig]);

  // Only trust data fetched for the device on screen while its session is live.
  const edgeViewSessions = (cloudSessionLive && sessionsState.nodeId === selectedNodeId) ? sessionsState.data : null;
  const isE2eActive = !!(sessionStatus?.isEncrypted || sshStatus?.isEncrypted);
  // Slot counts are only meaningful when the controller has a live session and
  // at least one slot's state is known.
  const sessionsKnown = !!(edgeViewSessions?.available && edgeViewSessions.maxSessions > 0 &&
    (Array.isArray(edgeViewSessions.slots) && edgeViewSessions.slots.length > 0
      ? edgeViewSessions.slots.some(sl => sl.state !== 'unknown')
      : edgeViewSessions.unknown < edgeViewSessions.maxSessions));
  const sessionsLabel = sessionsKnown
    ? sessionsCounterText(edgeViewSessions)
    : (sshStatus?.maxSessions > 0 ? String(sshStatus.maxSessions) : null);
  const sessionsTooltip = sessionsKnown
    ? sessionsTooltipText(edgeViewSessions)
    : 'Maximum concurrent EdgeView sessions, set by the project or edge-node EdgeView policy.';

  // State for time format preference
  const [use24HourTime, setUse24HourTime] = useState(false);

  useEffect(() => {
    // Fetch system time format preference on mount
    const checkTimeFormat = async () => {
      try {
        const is24h = await getSystemTimeFormat();

        if (is24h !== null) {
          setUse24HourTime(is24h);
        } else {
          // Fallback to browser detection if native check returns null (e.g. non-macOS)
          const opts = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions();

          if (opts.hourCycle) {
            setUse24HourTime(opts.hourCycle.startsWith('h2')); // h23 or h24 means 24-hour
          } else if (opts.hour12 !== undefined) {
            setUse24HourTime(!opts.hour12);
          }
        }
      } catch (err) {
        console.error('Failed to check time format:', err);
      }
    };
    checkTimeFormat();
  }, []);

  // Auto-update event listeners
  useEffect(() => {
    const cleanupUpdateAvailable = OnUpdateAvailable((info) => {
      console.log('Update available:', info.version);
      setUpdateState({
        status: 'available',
        version: info.version,
        downloadProgress: 0,
        error: null
      });
    });

    const cleanupUpdateNotAvailable = OnUpdateNotAvailable((info) => {
      console.log('Update not available');
      setUpdateState(prev => ({ ...prev, status: 'not-available' }));
    });

    const cleanupDownloadProgress = OnUpdateDownloadProgress((progress) => {
      setUpdateState(prev => ({
        ...prev,
        status: 'downloading',
        downloadProgress: Math.round(progress.percent)
      }));
    });

    const cleanupUpdateDownloaded = OnUpdateDownloaded((info) => {
      console.log('Update downloaded:', info.version);
      setUpdateState(prev => ({
        ...prev,
        status: 'downloaded',
        downloadProgress: 100
      }));
    });

    const cleanupUpdateError = OnUpdateError((error) => {
      console.error('Update error:', error);
      setUpdateState(prev => ({
        ...prev,
        status: 'error',
        error: error || 'Unknown error occurred'
      }));
    });

    return () => {
      cleanupUpdateAvailable();
      cleanupUpdateNotAvailable();
      cleanupDownloadProgress();
      cleanupUpdateDownloaded();
      cleanupUpdateError();
    };
  }, []);

  // Helper to detect user's time format preference (12h vs 24h)
  const getTimeFormatOptions = () => {
    return { hour12: !use24HourTime };
  };

  const addLog = (message, type = 'info') => {
    const timestamp = new Date().toLocaleTimeString(undefined, getTimeFormatOptions());
    setLogs(prev => [...prev, { timestamp, message, type }]);
  };

  // --- Expired/invalid API token handling --------------------------------
  // The Go backend tags ZEDEDA 401s with code "UNAUTHORIZED" (see sendError +
  // tauriAPI apiCall, which copies it onto the thrown error). We branch on that
  // code to show one clear, actionable message and a path to re-paste the
  // token, instead of dumping the raw ZEDEDA error envelope into the UI.
  const isAuthError = (err) => err?.code === 'UNAUTHORIZED';

  // Deep-link: open Settings focused on the active cluster's token field, ready
  // to paste a fresh token.
  const openTokenSettings = () => {
    const target = config.activeCluster;
    setGlobalStatus(null);
    setShowSettings(true);
    if (target) {
      handleClusterSelect(target);
      setFocusTokenCluster(target);
    }
  };

  const handleAuthError = () => {
    // The ref, not config: activateCluster flips it before config updates.
    const cluster = activeClusterRef.current || config.activeCluster || 'this cluster';
    addLog(`API token for "${cluster}" is invalid or expired — click Update Token to re-paste it.`, 'error');
    // Token expiry is a persistent, app-global condition — not a transient operation.
    // It must NOT live in globalStatus (the ephemeral toast channel), because the next
    // operation's setGlobalStatus(null)/timeout would silently clobber it. Instead we
    // raise the dedicated, persistent auth banner (authError) and clear any in-flight
    // operational spinner so it doesn't hang behind the banner. The banner self-clears
    // once an authenticated call succeeds (GetDeviceServices / VerifyToken) or the
    // active cluster switches.
    setGlobalStatus(null);
    setAuthError(true);
    // A fresh user-initiated failure re-surfaces the banner even if it was dismissed.
    setAuthErrorDismissed(false);
  };

  // --- Missing ZEDEDA permission (HTTP 403) -------------------------------
  // The backend tags these with code "FORBIDDEN" and a readable message naming
  // the missing permission. Unlike an expired token this is per-action (the
  // role may allow reads but not changes), so it gets an error toast for the
  // action that failed rather than the app-global auth banner.
  const isPermissionError = (err) => err?.code === 'FORBIDDEN';

  // action completes "Couldn't …", e.g. 'start EdgeView'.
  const handlePermissionError = (err, action) => {
    const reason = err?.message || 'Your ZEDEDA account does not have permission for this action.';
    addLog(`Couldn't ${action}: ${reason}`, 'error');
    setGlobalStatus({ type: 'error', title: 'Permission denied', message: `Couldn't ${action}. ${reason}` });
  };

  // Whether an error came from the user clicking Cancel on a connection toast.
  // Those paths get a single "Connection attempts cancelled" log entry from
  // the onCancel handler — the per-flow catch blocks should suppress their
  // own "Failed to start ..." log to avoid duplication.
  const isCancelError = (err) => {
    // The connection-toast Cancel button is the authoritative signal that the
    // user aborted (it already logged the cancellation). Consume the flag so a
    // *later* genuine failure isn't also suppressed.
    if (userCancelledConnectionRef.current) {
      userCancelledConnectionRef.current = false;
      return true;
    }
    if (!err) return false;
    const msg = (err.message || String(err)).toLowerCase();
    // Go's context.Canceled stringifies to "context canceled" (single 'l') —
    // that's what the backend returns on an explicit cancel. Do NOT match the
    // bare substring "cancel": a real "all probe rounds failed" error embeds
    // "...cancelled: context deadline exceeded" (double 'l', a per-round
    // deadline) and MUST be surfaced to the activity log, not swallowed.
    return msg.includes('context canceled');
  };

  // Extract user-friendly error message from API errors
  const extractErrorMessage = (err) => {
    const fullMessage = err.message || String(err);
    // Remove "Error invoking remote method 'api-call': Error: " prefix
    let cleaned = fullMessage
      .replace(/^Error invoking remote method '[^']+': Error: /, '')
      .replace(/^Error: /, '');

    // Map common low-level errors to user-friendly messages
    if (cleaned.includes('websocket: close 1006')) {
      cleaned = 'Connection closed unexpectedly (device might be offline or busy)';
    } else if (cleaned.includes('i/o timeout')) {
      cleaned = 'Connection timed out (network might be slow or unstable)';
    } else if (cleaned.includes('404 Not Found')) {
      cleaned = 'Resource not found on server';
    } else if (cleaned.includes('500 Internal Server Error')) {
      cleaned = 'Server encountered an internal error';
    }

    return cleaned;
  };

  // Tunnel management functions
  // `protocol` is what StartTunnel was asked for ('vnc' = WebSocket for the
  // built-in viewer, 'vnc-tcp' = raw TCP for an external one). The next
  // ListTunnels poll reports the same value as `Protocol`.
  const addTunnel = (type, targetIP, targetPort, localPort, tunnelId, username = '', protocol = undefined) => {
    const tunnel = {
      id: tunnelId,
      nodeId: selectedNode?.id,
      nodeName: selectedNode?.name,
      projectId: selectedNode?.project,
      type,
      protocol,
      targetIP,
      targetPort,
      localPort,
      username,
      createdAt: new Date().toISOString(),
      bytesSent: 0,
      bytesReceived: 0,
      lastActivity: 0
    };
    // A reused tunnel is already listed (or arrives with the next poll):
    // never add a second row for the same id.
    setActiveTunnels(prev => (tunnelId && prev.some(t => t.id === tunnelId)) ? prev : [...prev, tunnel]);
    return tunnel;
  };

  // Log line for a tunnel StartTunnel resolved. The backend reuses an open
  // tunnel to the same target (`reused: true`) instead of opening another.
  const logTunnelReady = (result, activeMsg, localPort, target) => {
    if (result?.reused) {
      addLog(`Reusing open tunnel: localhost:${localPort} -> ${target}`, 'success');
    } else {
      addLog(activeMsg, 'success');
    }
  };

  const startCustomTunnel = async () => {
    if (!tcpTunnelConfig || !selectedNode) return;

    const port = parseInt(tcpPortInput, 10);
    if (Number.isNaN(port) || port <= 0 || port > 65535) {
      setTcpError('Enter a valid port between 1 and 65535');
      return;
    }

    const ip = tcpIpInput.trim();
    if (!ip) {
      setTcpError('Enter a valid IP address');
      return;
    }

    let pollInterval = null;
    try {
      setTcpError('');
      setTunnelLoading('tcp');
      setCancellableConnection(selectedNode.id);
      setGlobalStatus({ type: 'loading', message: `Starting TCP tunnel to ${ip}:${port}...` });
      addLog(`Starting TCP tunnel to ${ip}:${port}...`, 'info');

      // Poll progress
      pollInterval = setInterval(async () => {
        try {
          const progress = await GetConnectionProgress(selectedNode.id);
          if (progress && progress.status) {
            setGlobalStatus({ type: 'loading', message: progress.status });
          }
        } catch (e) { /* ignore */ }
      }, 500);

      const result = await StartTunnel(selectedNode.id, ip, port);
      clearInterval(pollInterval);
      pollInterval = null;

      const localPort = result.port || result;
      const tunnelId = result.tunnelId;

      logTunnelReady(result, `TCP tunnel active: localhost:${localPort} -> ${ip}:${port}`, localPort, `${ip}:${port}`);
      addTunnel('TCP', ip, port, localPort, tunnelId);
      setHighlightTunnels(true);
      setTimeout(() => setHighlightTunnels(false), 2000);

      setTcpTunnelConfig(null);
      setTcpPortInput('');
      setTcpIpInput('');

      // Refresh session status to reflect potential encryption updates
      await loadSSHStatus(selectedNode.id, false);
    } catch (err) {
      if (pollInterval) clearInterval(pollInterval);
      console.error(err);
      handleTunnelError(err, selectedNode.id);
      const msg = err.message || String(err);
      setTcpError(msg);
      if (!isCancelError(err)) {
        addLog(`Failed to start TCP tunnel: ${msg}`, 'error');
      }
    } finally {
      if (pollInterval) clearInterval(pollInterval);
      setTunnelLoading(null);
      setCancellableConnection(null);
      setGlobalStatus(prev => prev?.type === 'error' ? prev : null);
    }
  };

  // Quick tunnel start - bypasses modal, used for clickable port shortcuts
  const startQuickTunnel = async (ip, port) => {
    if (!selectedNode) return;

    const tunnelKey = `tcp-${ip}-${port}`;
    let pollInterval = null;
    try {
      setTunnelLoading(tunnelKey);
      setCancellableConnection(selectedNode.id);
      setGlobalStatus({ type: 'loading', message: `Starting TCP tunnel to ${ip}:${port}...` });
      addLog(`Starting TCP tunnel to ${ip}:${port}...`, 'info');

      // Poll progress
      pollInterval = setInterval(async () => {
        try {
          const progress = await GetConnectionProgress(selectedNode.id);
          if (progress && progress.status) {
            setGlobalStatus({ type: 'loading', message: progress.status });
          }
        } catch (e) { /* ignore */ }
      }, 500);

      const result = await StartTunnel(selectedNode.id, ip, port);
      clearInterval(pollInterval);
      pollInterval = null;

      const localPort = result.port || result;
      const tunnelId = result.tunnelId;

      logTunnelReady(result, `TCP tunnel active: localhost:${localPort} -> ${ip}:${port}`, localPort, `${ip}:${port}`);
      addTunnel('TCP', ip, port, localPort, tunnelId);
      setHighlightTunnels(true);
      setTimeout(() => setHighlightTunnels(false), 2000);

      setGlobalStatus({ type: 'success', message: `Tunnel ready: localhost:${localPort}`, duration: 3000 });
    } catch (err) {
      if (pollInterval) clearInterval(pollInterval);
      console.error(err);
      handleTunnelError(err, selectedNode.id);
      if (!isCancelError(err)) {
        addLog(`Failed to start TCP tunnel: ${err.message || err}`, 'error');
      }
    } finally {
      if (pollInterval) clearInterval(pollInterval);
      setTunnelLoading(null);
      setCancellableConnection(null);
      setGlobalStatus(prev => prev?.type === 'error' ? prev : null);
    }
  };

  // Quick VNC start - bypasses menu, used for clickable VNC port shortcuts
  const startQuickVnc = async (ip, port, appName) => {
    if (!selectedNode) return;

    let pollInterval = null;
    try {
      setTunnelLoading('vnc');
      setCancellableConnection(selectedNode.id);
      setGlobalStatus({ type: 'loading', message: `Starting VNC connection to ${ip}:${port}...` });
      addLog(`Starting VNC tunnel to ${ip}:${port}...`, 'info');

      // Poll progress
      pollInterval = setInterval(async () => {
        try {
          const progress = await GetConnectionProgress(selectedNode.id);
          if (progress && progress.status) {
            setGlobalStatus({ type: 'loading', message: progress.status });
          }
        } catch (e) { /* ignore */ }
      }, 500);

      // Feeds a launcher VNC window: the tunnel closes with the window.
      const result = await StartTunnel(selectedNode.id, ip, port, 'vnc', { autoClose: true });
      clearInterval(pollInterval);
      pollInterval = null;

      const localPort = result.port || result;
      const tunnelId = result.tunnelId;

      logTunnelReady(result, `VNC tunnel active: localhost:${localPort} -> ${ip}:${port}`, localPort, `${ip}:${port}`);
      addTunnel('VNC', ip, port, localPort, tunnelId, '', 'vnc');

      // Open VNC viewer window
      await openVncWindow({
        port: localPort,
        nodeName: selectedNode.name,
        appName: appName,
        tunnelId,
        theme
      });

      setGlobalStatus({ type: 'success', message: `VNC connected on localhost:${localPort}`, duration: 3000 });
    } catch (err) {
      if (pollInterval) clearInterval(pollInterval);
      console.error(err);
      handleTunnelError(err, selectedNode.id);
      if (!isCancelError(err)) {
        addLog(`Failed to start VNC: ${err.message || err}`, 'error');
      }
    } finally {
      if (pollInterval) clearInterval(pollInterval);
      setTunnelLoading(null);
      setCancellableConnection(null);
      setGlobalStatus(prev => prev?.type === 'error' ? prev : null);
    }
  };

  // Quick SSH start - bypasses modal, opens built-in terminal with specified/saved username
  const startQuickSsh = async (ip, appName, username = 'root') => {
    if (!selectedNode) return;

    // Save username for this app
    if (appName) {
      saveSshUsername(appName, username);
    }

    let pollInterval = null;
    try {
      setTunnelLoading('ssh');
      setCancellableConnection(selectedNode.id);
      setGlobalStatus({ type: 'loading', message: `Starting SSH connection to ${username}@${ip}...` });
      addLog(`Starting SSH tunnel to ${username}@${ip}:22...`, 'info');

      // Poll progress
      pollInterval = setInterval(async () => {
        try {
          const progress = await GetConnectionProgress(selectedNode.id);
          if (progress && progress.status) {
            setGlobalStatus({ type: 'loading', message: progress.status });
          }
        } catch (e) { /* ignore */ }
      }, 500);

      // Feeds the built-in terminal window: the tunnel closes with the window.
      const result = await StartTunnel(selectedNode.id, ip, 22, undefined, { autoClose: true });
      clearInterval(pollInterval);
      pollInterval = null;

      const localPort = result.port || result;
      const tunnelId = result.tunnelId;

      logTunnelReady(result, `SSH tunnel active: localhost:${localPort} -> ${ip}:22`, localPort, `${ip}:22`);
      addTunnel('SSH', ip, 22, localPort, tunnelId, username);

      // Open built-in terminal
      await openTerminalWindow({
        port: localPort,
        nodeName: selectedNode.name,
        targetInfo: `${username}@${ip}:22`,
        tunnelId,
        username,
        theme
      });

      setGlobalStatus({ type: 'success', message: `SSH connected on localhost:${localPort}`, duration: 3000 });
    } catch (err) {
      if (pollInterval) clearInterval(pollInterval);
      console.error(err);
      handleTunnelError(err, selectedNode.id);
      if (!isCancelError(err)) {
        addLog(`Failed to start SSH: ${err.message || err}`, 'error');
      }
    } finally {
      if (pollInterval) clearInterval(pollInterval);
      setTunnelLoading(null);
      setCancellableConnection(null);
      setGlobalStatus(prev => prev?.type === 'error' ? prev : null);
    }
  };

  const startSshModalTunnel = async (mode = 'builtin') => {
    if (!sshTunnelConfig || !selectedNode) return;
    setSshError(null);
    const { ip } = sshTunnelConfig;
    if (!ip) {
      addLog('No SSH target IP configured', 'error');
      return;
    }

    const targetPort = parseInt(sshPort, 10);
    if (Number.isNaN(targetPort) || targetPort <= 0 || targetPort > 65535) {
      setSshError('Enter a valid port between 1 and 65535');
      return;
    }

    let pollInterval = null;
    try {
      if (sshTunnelConfig.appName) {
        saveSshUsername(sshTunnelConfig.appName, sshUser);
      }
      setTunnelLoading('ssh');
      setCancellableConnection(selectedNode.id);
      const sshTarget = ip;
      setGlobalStatus({ type: 'loading', message: `Starting SSH tunnel to ${sshTarget}:${targetPort}...` });
      addLog(`Starting SSH tunnel to ${sshTarget}:${targetPort}...`, 'info');

      // Poll progress
      pollInterval = setInterval(async () => {
        try {
          const progress = await GetConnectionProgress(selectedNode.id);
          if (progress && progress.status) {
            setGlobalStatus({ type: 'loading', message: progress.status });
          }
        } catch (e) { /* ignore */ }
      }, 500);

      // Only the built-in terminal is a launcher window on the tunnel; the
      // native-terminal and tunnel-only modes outlive any window.
      const result = await StartTunnel(selectedNode.id, sshTarget, targetPort, undefined,
        mode === 'builtin' ? { autoClose: true } : {});
      clearInterval(pollInterval);
      pollInterval = null;

      const localPort = result.port || result;
      const tunnelId = result.tunnelId;

      logTunnelReady(result, `SSH tunnel active on localhost:${localPort}`, localPort, `${sshTarget}:${targetPort}`);
      addTunnel('SSH', sshTarget, targetPort, localPort, tunnelId, sshUser);
      setHighlightTunnels(true);
      setTimeout(() => setHighlightTunnels(false), 2000);

      const sshCommand = `ssh -p ${localPort} ${sshUser}@localhost`;
      addLog(`Command: ${sshCommand}`, 'info');

      setExpandedServiceId(null);

      if (mode === 'native') {
        await openExternalTerminal(sshCommand);
        addLog('Launched native terminal', 'success');
      } else if (mode === 'builtin') {
        await openTerminalWindow({
          port: localPort,
          nodeName: selectedNode.name,
          targetInfo: `${sshUser}@${selectedNode.name}`,
          tunnelId: tunnelId,
          username: sshUser,
          password: sshPassword,
          theme
        });
      } else {
        // Tunnel only
        addLog(`SSH Tunnel ready. Connect with: ${sshCommand}`, 'success');
      }

      setSshTunnelConfig(null);
      setSshPassword(''); // Clear password
      setSshPort('22'); // Reset port

      // Refresh session status to reflect potential encryption updates
      await loadSSHStatus(selectedNode.id, false);
    } catch (err) {
      if (pollInterval) clearInterval(pollInterval);
      console.error(err);
      handleTunnelError(err, selectedNode.id);
      setSshError(err.message);
      if (!isCancelError(err)) {
        addLog(`Failed to start SSH tunnel: ${err.message}`, 'error');
      }
    } finally {
      if (pollInterval) clearInterval(pollInterval);
      setTunnelLoading(null);
      setCancellableConnection(null);
      setGlobalStatus(prev => prev?.type === 'error' ? prev : null);
    }
  };

  const removeTunnel = async (tunnelId) => {
    const tunnel = activeTunnels.find(t => t.id === tunnelId);
    // Optimistically flip to 'terminating' so the UI feedback is instant; the
    // poll (or the DELETE response below) then drops the entry entirely.
    setActiveTunnels(prev => prev.map(t => t.id === tunnelId ? { ...t, status: 'terminating' } : t));
    try {
      await CloseTunnel(tunnelId);
      setActiveTunnels(prev => prev.filter(t => t.id !== tunnelId));

      if (tunnel) {
        addLog(`Tunnel closed: ${tunnel.type} localhost:${tunnel.localPort} -> ${tunnel.targetIP}:${tunnel.targetPort}`, 'closed');
      } else {
        addLog(`Tunnel closed`, 'closed');
      }
    } catch (err) {
      console.error(err);
      addLog(`Failed to close tunnel: ${err.message}`, 'error');
      setActiveTunnels(prev => prev.filter(t => t.id !== tunnelId));
    }
  };

  const StopTunnel = removeTunnel; // Alias

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (!event.target.closest?.('[data-ssh-setup]')) setSshSetupPrompt(null);
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setShowTerminalMenu(false);
        setShowVncMenu(false);
        setVncMenuAppId(null);
      }
      // Close SSH popover when clicking outside
      if (sshPopoverRef.current && !sshPopoverRef.current.contains(event.target)) {
        setSshPopover(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // The device refused a tunnel to a non-internal IP because its External
  // Connection Policy is off. The backend tags this "EXT_POLICY_DENIED"; the
  // message match is a fallback for errors that arrive without the code.
  const isExtPolicyDenied = (err) =>
    err?.code === 'EXT_POLICY_DENIED' ||
    (err?.message || String(err ?? '')).includes('External Connection Policy is disabled');

  // The device runs EVE 17+ with "Encrypt Session" on, so no EdgeView client
  // can connect (EVE never shares the key). The backend tags this "E2E_UNSUPPORTED".
  const isE2eUnsupported = (err) => err?.code === 'E2E_UNSUPPORTED';
  const showE2eUnsupportedToast = (err) => {
    setGlobalStatus({
      type: 'error',
      title: 'End-to-end encryption not supported by this EVE',
      message: extractErrorMessage(err),
    });
  };

  // Helper to detect if error is session-related and update status.
  // nodeId is the device the failed tunnel was started for; callers run in
  // async flows, so compare it with selectedNodeIdRef rather than trusting
  // their (possibly stale) closure.
  const handleTunnelError = (err, nodeId = selectedNodeIdRef.current) => {
    if (isE2eUnsupported(err)) {
      // Fixed in the project's EdgeView policy on the controller, so no action
      // button, no retry, and nothing for the ext-policy chip to flag.
      showE2eUnsupportedToast(err);
      return;
    }
    if (isExtPolicyDenied(err)) {
      // Only offer the fix (and flag the chip) while that device is still the
      // one on screen — otherwise the chip and action would target another.
      if (!nodeId || selectedNodeIdRef.current !== nodeId) {
        setGlobalStatus({ type: 'error', message: err?.message || String(err) });
        return;
      }
      setGlobalStatus({
        type: 'error',
        title: 'External Connection Policy is off',
        message: "The target IP isn't on the device's local network. EdgeView must be allowed to reach external IPs.",
        action: { label: 'Enable Ext. Policy', onClick: () => enableExternalPolicyFromToast(nodeId) },
      });
      // If the controller already says enabled (device not reconciled yet),
      // the chip reads "Ext. Policy Enabled" — don't flag it.
      if (!sshStatusRef.current?.externalPolicy) {
        setExtPolicyAttention(n => n + 1);
      }
      return;
    }
    const errorMsg = err.message || String(err);
    // Detect session-related errors
    if (errorMsg.includes('no active session') ||
      errorMsg.includes('failed to create one') ||
      errorMsg.includes('failed to enable EdgeView') ||
      errorMsg.includes('session expired')) {
      setTunnelConnected(false);
      addLog('EdgeView session is not active. Click the reset button to restart the session.', 'error');
    }
  };

  const loadUserInfo = async () => {
    // Snapshot the cluster we started for so a mid-flight cluster switch
    // doesn't cause us to write stale projects/enterprise into state.
    const startCluster = activeClusterRef.current;
    try {
      const ent = await GetEnterprise();
      if (activeClusterRef.current !== startCluster) return;
      setEnterprise(ent);
      const projList = await GetProjects();
      if (activeClusterRef.current !== startCluster) return;
      const map = {};
      if (projList) {
        projList.forEach(p => { map[p.id] = p.name; });
        setProjects(map);
      }
      projectsLoadedRef.current = true;
      // Fetch user info (token owner)
      const info = await GetUserInfo();
      if (activeClusterRef.current !== startCluster) return;
      setUserInfo(info);
    } catch (err) {
      console.log('Error loading user info:', err);
      // First authenticated call after startup / a cluster switch / a save;
      // GetEnterprise has already retried the cold-start 401, so this one is
      // real. Raise the banner now rather than when a device is opened.
      if (isAuthError(err) && activeClusterRef.current === startCluster) handleAuthError();
      throw err; // Re-throw to propagate error to saveSettings
    }
  };

  // Ref to track if initialization has already run to prevent double-execution in Strict Mode
  const initRef = useRef(false);

  useEffect(() => {
    // Check secure storage status and perform migration if needed
    const initializeSettings = async () => {
      if (initRef.current) return;
      initRef.current = true;

      // Small delay to allow the window to paint and become active before
      // invoking any commands that might trigger a native modal (keychain).
      await new Promise(resolve => setTimeout(resolve, 500));

      try {
        const status = await SecureStorageStatus();

        setMigrationState(prev => ({
          ...prev,
          needed: status.needsMigration,
          encryptionAvailable: status.encryptionAvailable,
          requiresReauth: status.requiresReauth
        }));

        // Auto-migrate if needed
        if (status.needsMigration && status.encryptionAvailable) {
          console.log('[SecureStorage] Migration needed, starting auto-migration...');
          setMigrationState(prev => ({ ...prev, inProgress: true }));

          const result = await SecureStorageMigrate();

          if (result.success) {
            console.log('[SecureStorage] Migration successful:', result.message);
            setMigrationState({
              needed: false,
              inProgress: false,
              completed: true,
              error: null,
              encryptionAvailable: true
            });
          } else {
            console.error('[SecureStorage] Migration failed:', result.error);
            setMigrationState(prev => ({
              ...prev,
              inProgress: false,
              error: result.error
            }));
          }
        }

        // Load settings using secure storage
        const cfg = await SecureStorageGetSettings();

        if (cfg) {
          setConfig({
            baseUrl: cfg.baseUrl || '',
            apiToken: cfg.apiToken || '',
            clusters: cfg.clusters || [],
            activeCluster: cfg.activeCluster || '',
            recentDevices: cfg.recentDevices || []
          });
          const hasToken = cfg.apiToken || (cfg.clusters && cfg.clusters.some(c => c.name === cfg.activeCluster && c.apiToken));
          if (hasToken) {
            // Inject secure config to the backend FIRST so its ZEDEDA client
            // has the token, THEN load user/enterprise info. loadUserInfo()
            // makes authenticated calls (GetEnterprise); if it raced ahead of
            // injection the backend had no token yet, the call 401'd, and the
            // header was stuck showing the bare enterprise ID instead of name.
            await InjectSecureConfig().catch(err => console.error("Failed to inject config:", err));
            loadUserInfo();
          } else {
            setLoading(false);
            setShowSettings(true);
          }
        } else {
          setLoading(false);
          setShowSettings(true);
        }
      } catch (err) {
        console.error('Failed to initialize settings:', err);
        // Fallback to legacy GetSettings if secure storage fails
        try {
          const cfg = await GetSettings();
          if (cfg) {
            setConfig({
              baseUrl: cfg.baseUrl || '',
              apiToken: cfg.apiToken || '',
              clusters: cfg.clusters || [],
              activeCluster: cfg.activeCluster || '',
              recentDevices: cfg.recentDevices || []
            });
          }
        } catch (fallbackErr) {
          console.error('Fallback GetSettings also failed:', fallbackErr);
          setLoading(false);
          setShowSettings(true);
        }
      }
    };

    initializeSettings();
  }, []);

  // Removed loadSettingsAndUnlock as we are back to auto-init

  // Local filtering with useMemo — instant search over cached devices
  const filteredDevices = useMemo(() => {
    const devices = deviceCache?.devices || [];
    if (!query.trim()) return devices;
    const q = query.toLowerCase().trim();
    return devices.filter(d => {
      if (d.name?.toLowerCase().includes(q)) return true;
      const projName = projects[d.project] || '';
      if (projName.toLowerCase().includes(q)) return true;
      return false;
    });
  }, [deviceCache?.devices, query, projects]);

  // Use filteredDevices directly — no intermediate nodes state needed
  const nodes = filteredDevices;

  // The list is the disk copy, not current: the token was rejected, or the
  // backend's last refresh failed. Statuses in it are last known, not live.
  const listStale = !!deviceCache && (authError || !!deviceCache.refreshFailed);
  const listAge = (() => {
    const t = Date.parse(deviceCache?.updatedAt);
    if (!listStale || Number.isNaN(t)) return '';
    const sec = (Date.now() - t) / 1000;
    return sec < 60 ? 'just now' : `${formatDuration(sec)} ago`;
  })();

  const handleConnect = async (node) => {
    try {
      await AddRecentDevice(node.id);
      const newConfig = await SecureStorageGetSettings();
      setConfig(newConfig);
    } catch (err) {
      console.error("Failed to update recents:", err);
    }
    setSelectedNode(node);
    setServices(null);
    setSshStatus(null);
    setLogs([]);
    setShowTerminal(false);
    setLoadingServices(true);
    setLoadingSSH(true);
    setGlobalStatus({ type: 'loading', message: "Fetching device services..." });
    addLog(`Opening ${node.name} details...`);

    // Trigger a background cache refresh so device online/offline status is up-to-date
    RefreshDeviceCache().catch(() => {});

    GetDeviceServices(node.id, node.name).then(result => {
      try {
        const parsed = JSON.parse(result);
        setServices(parsed);
        // A live services fetch succeeding proves the token is valid — clear the
        // persistent auth banner if it was up.
        setAuthError(false);
        addLog("Services list updated", 'success');
      } catch (e) {
        console.error("Failed to parse services JSON:", e);
        addLog(`Failed to parse services: ${e.message} `, 'error');
        setServices({ error: "Failed to parse response" });
      }
    }).catch(err => {
      console.error("Failed to get services:", err);
      if (isAuthError(err)) {
        handleAuthError();
        setServices({ error: 'API token expired or invalid.', code: 'UNAUTHORIZED' });
      } else {
        addLog(`Failed to get services: ${err} `, 'error');
        setServices({ error: err.toString() });
      }
    }).finally(() => {
      setLoadingServices(false);
      // Session status is refreshed by loadSSHStatus below, after the cloud
      // check has dropped any stale cache entry. Fetching it here as well
      // raced that check and could restore a dead session as active.
    });

    loadSSHStatus(node.id, true);
  };

  const loadSSHStatus = async (nodeId, checkTunnel = true) => {
    setLoadingSSH(true);
    setGlobalStatus({ type: 'loading', message: "Checking SSH configuration..." });
    // REMOVED: addLog("Checking SSH status..."); (too verbose)
    let sessStatus = null;
    try {
      const status = await GetSSHStatus(nodeId);
      setSshStatus(status);
      const unverified = status.status === 'unknown';
      if (unverified) {
        addLog('Could not reach controller — EdgeView session status unverified', 'warning');
      } else {
        addLog(`SSH Status: ${status.status} `);
      }
      try {
        sessStatus = await GetSessionStatus(nodeId);
        setSessionStatus(sessStatus);
        if (sessStatus.active && !unverified) {
          addLog(`EdgeView session active (expires: ${new Date(sessStatus.expiresAt).toLocaleString(undefined, getTimeFormatOptions())})`, 'success');
        }
      } catch (err) {
        console.error('Failed to get session status:', err);
      }
      if (checkTunnel && !unverified) {
        setGlobalStatus({ type: 'loading', message: "Verifying EdgeView tunnel..." });
        // REMOVED: addLog("Verifying EdgeView tunnel connectivity..."); (too verbose)
        try {
          await VerifyTunnel(nodeId);
          // Only set as connected if we also have a valid active session with expiry
          // Check both local session (sessStatus) and cloud status (status)
          const isLocalActive = sessStatus && sessStatus.active && sessStatus.expiresAt;
          const isCloudActive = status && status.expiry && !Number.isNaN(parseInt(status.expiry, 10)) && (parseInt(status.expiry, 10) * 1000 > Date.now());

          if (isLocalActive || isCloudActive) {
            setTunnelConnected(true);
            addLog("EdgeView session verified: Connected", 'success');
          } else {
            setTunnelConnected(false);
            addLog("No active EdgeView session", 'warning');
          }
        } catch (err) {
          setTunnelConnected(false);
          addLog(`Tunnel check failed: ${err} `, 'warning');
        }
      }
    } catch (err) {
      console.error('Failed to load SSH status:', err);
      addLog(`Failed to load SSH status: ${err} `, 'error');
      setSshStatus(null);
      setTunnelConnected(false);
    } finally {
      setLoadingSSH(false);
      setGlobalStatus(null);
    }
  };

  const startSession = async (nodeId, useInApp, targetIP) => {
    // Check if SSH was recently updated (within last 60 seconds)
    if (Date.now() - lastSSHUpdate < 60000) {
      if (!window.confirm(`The SSH key was updated less than a minute ago. The device might not be ready yet.

Do you want to try connecting anyway?`)) {
        return;
      }
    }

    let cancelled = false;
    let intervalId = null;

    const pollProgress = async () => {
      if (cancelled) return;
      try {
        const progress = await GetConnectionProgress(nodeId);
        if (progress && typeof progress.status === 'string' && progress.status.trim().length > 0) {
          // Don't resurrect the toast after the user cancelled — the backend
          // may still emit one last progress update mid-teardown.
          if (progress.status === 'Cancelled') return;
          setGlobalStatus({ type: 'loading', message: progress.status });
        }
      } catch (e) {
        // Ignore polling errors – connection attempts may still be in progress.
      }
    };

    try {
      setShowTerminalMenu(false);
      setLoadingSSH(true);
      // Start each attempt with a clean cancel flag so a stale value from a
      // prior attempt can't suppress this one's genuine-failure log.
      userCancelledConnectionRef.current = false;
      setCancellableConnection(nodeId);
      setGlobalStatus({ type: 'loading', message: targetIP ? `Starting EdgeView session to ${targetIP}...` : 'Starting EdgeView session...' });
      addLog(`Starting EdgeView SSH session (${useInApp ? 'In-App Terminal' : 'Native Terminal'})${targetIP ? ` to ${targetIP}` : ''}...`, 'info');

      // Start polling connection progress while backend works.
      pollProgress();
      intervalId = setInterval(pollProgress, 1000);

      const result = await ConnectToNode(nodeId, useInApp, targetIP);

      const { port, tunnelId } = result;

      if (result.reused) {
        addLog(`Reusing open tunnel: localhost:${port} -> ${targetIP || 'EVE-OS'}:22`, 'success');
      }

      if (!port) {
        console.error("Could not determine port from result:", result);
        setError({ type: 'error', message: "Failed to start session: Could not determine port." });
        return;
      }

      if (useInApp) {
        openTerminalWindow({
          port: port,
          nodeName: selectedNode.name,
          targetInfo: 'EVE-OS SSH',
          tunnelId: tunnelId,
          theme
        });
        addLog('In-app terminal launched', 'success');
      } else {
        // Native Terminal Launch
        const sshUser = 'root'; // Default for EVE-OS
        const sshCommand = `ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -p ${port} ${sshUser}@localhost`;
        addLog(`Launching native terminal: ${sshCommand}`, 'info');
        await openExternalTerminal(sshCommand);
      }

      // Refresh session status to reflect potential encryption updates
      await loadSSHStatus(nodeId, false);

      // Reload React config from the secure-storage source of truth
      // (disk + keychain). Previously we called the Go `/api/settings`
      // endpoint which returns stale in-memory state, clobbering any
      // unsynced fields like per-cluster `environment`.
      try {
        const refreshed = await SecureStorageGetSettings();
        if (refreshed) {
          setConfig({
            baseUrl: refreshed.baseUrl || '',
            apiToken: refreshed.apiToken || '',
            clusters: refreshed.clusters || [],
            activeCluster: refreshed.activeCluster || '',
            recentDevices: refreshed.recentDevices || []
          });
        }
      } catch (err) {
        console.error('Failed to refresh settings after connect:', err);
      }
      try {
        const sessStatus = await GetSessionStatus(nodeId);
        setSessionStatus(sessStatus);
      } catch (err) {
        console.error('Failed to refresh session status:', err);
      }
      // NOTE: We do NOT automatically refresh services here anymore.
      // Doing so triggers a new EdgeView query (ExecuteCommand) which opens a SECOND
      // WebSocket connection. On devices with MaxInst=2, this conflicts with the
      // active tunnel (Inst 1) + this query (Inst 2), potentially hitting the limit
      // or causing stability issues if the query takes time.
      // Users can manually refresh if needed, but the initial fetch is usually sufficient.

      cancelled = true;
      clearInterval(intervalId);
      setGlobalStatus(null);
      setLoadingSSH(false);
      setCancellableConnection(null);
    } catch (err) {
      cancelled = true;
      clearInterval(intervalId);
      setLoadingSSH(false);
      setGlobalStatus(null);
      setCancellableConnection(null);
      console.error('Failed to connect:', err);
      const userMessage = extractErrorMessage(err);
      if (isE2eUnsupported(err)) {
        showE2eUnsupportedToast(err);
      }
      // The user-triggered cancel path already logged "Connection attempts
      // cancelled" from the onCancel handler — don't double-log here. A genuine
      // failure (e.g. all SSH probe rounds exhausted) must still be reported.
      if (!isCancelError(err)) {
        addLog(`Connection failed: ${userMessage}`, 'error');
      }
      // Don't show error banner (except the E2E toast above) - activity log entry is sufficient
      // Error banner blocks "Running Applications" section and there's no recovery action
    }
  };

  const handleSetupSSH = async () => {
    if (!selectedNode) return;
    setLoadingSSH(true);
    setGlobalStatus({ type: 'loading', message: "Enabling SSH access..." });
    addLog("Enabling SSH access...", 'info');
    try {
      await SetupSSH(selectedNode.id);
      setAuthError(false); // authenticated write succeeded → token is valid
      setLastSSHUpdate(Date.now()); // Record update time
      // The cloud config reads "enabled" at once; the device needs ~90 s to apply it.
      const applyingNode = selectedNode.id;
      setSshApplyingFor(applyingNode);
      setTimeout(() => setSshApplyingFor((cur) => (cur === applyingNode ? null : cur)), 90000);
      addLog("SSH key pushed to cloud successfully", 'success');

      // Warn about propagation delay
      addLog("Device is syncing configuration... This typically takes 60-90 seconds.", 'warning');
      setGlobalStatus({
        type: 'info',
        message: 'SSH enabled. Waiting for device to apply changes...'
      });
      setTimeout(() => setGlobalStatus(null), 10000);

      loadSSHStatus(selectedNode.id);
    } catch (err) {
      console.error(err);
      setLoadingSSH(false);
      if (isAuthError(err)) {
        handleAuthError();
      } else if (isPermissionError(err)) {
        handlePermissionError(err, 'enable SSH');
      } else {
        addLog("Failed to setup SSH: " + err, 'error');
        setGlobalStatus(null);
      }
    }
  };

  // confirmMessage lets the Authorized SSH Keys panel reuse this flow for the
  // launcher's own key with its own wording; as an onClick handler it gets the
  // click event, so anything that isn't a string falls back to the default.
  const handleDisableSSH = async (confirmMessage) => {
    if (!selectedNode) return;
    const message = typeof confirmMessage === 'string'
      ? confirmMessage
      : "Are you sure you want to disable SSH access? This will remove the public key from the device.";
    if (!confirm(message)) return;
    setLoadingSSH(true);
    setGlobalStatus({ type: 'loading', message: "Disabling SSH access..." });
    addLog("Disabling SSH access...", 'info');
    try {
      await DisableSSH(selectedNode.id);
      setAuthError(false); // authenticated write succeeded → token is valid
      setSshApplyingFor(null);
      addLog("SSH access disabled successfully", 'success');
      loadSSHStatus(selectedNode.id);
    } catch (err) {
      console.error(err);
      setLoadingSSH(false);
      if (isAuthError(err)) {
        handleAuthError();
      } else if (isPermissionError(err)) {
        handlePermissionError(err, 'disable SSH');
      } else {
        addLog("Failed to disable SSH: " + err, 'error');
        setGlobalStatus(null);
      }
    }
  };

  // Remove one entry from the device's authorized SSH keys (debug.enable.ssh).
  // A cloud-config change: works while the device is offline and applies when
  // it reconnects, so it is not gated on online/session state. Valid keys are
  // named by fingerprint, unparseable lines by their exact text; the backend
  // re-reads the device config rather than trusting this list.
  const handleRemoveAuthorizedKey = async (key) => {
    if (!selectedNode || !key) return;
    const keys = sshStatus?.authorizedKeys || [];
    const isLast = keys.length <= 1;
    const lastWarning = isLast
      ? "\n\nThis is the only authorized key, so SSH will be disabled on the device."
      : '';

    // The launcher's own key goes through the existing Disable SSH flow so the
    // SSH status semantics stay identical to the SSH chip.
    if (key.isLauncherKey) {
      handleDisableSSH(
        "This is this launcher's own SSH key. Removing it disables SSH access from this app " +
        "(you can re-enable it with Enable SSH)." + lastWarning
      );
      return;
    }

    const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
    const label = key.fingerprint
      ? `${key.type} ${key.fingerprint}${key.comment ? ` (${key.comment})` : ''}`
      : `"${truncate(key.raw || '', 80)}"`;
    const selector = key.fingerprint ? { fingerprint: key.fingerprint } : { raw: key.raw };
    if (!selector.fingerprint && !selector.raw) {
      addLog('Cannot remove this SSH key entry: it has no fingerprint or text to identify it.', 'error');
      return;
    }
    const what = key.fingerprint ? 'key' : 'unparseable line';
    if (!confirm(`Remove ${what} ${label} from the device?${lastWarning}`)) return;

    const nodeId = selectedNode.id;
    setLoadingSSH(true);
    setGlobalStatus({ type: 'loading', message: 'Removing SSH key...' });
    addLog(`Removing SSH ${what} ${label}...`, 'info');
    try {
      const result = await RemoveSSHKey(nodeId, selector);
      setAuthError(false); // authenticated call succeeded → token is valid
      const alreadyGone = result && result.removed === false;
      if (alreadyGone) {
        addLog(`SSH ${what} ${label} was already removed from the device`, 'info');
      } else {
        addLog(
          result?.remaining === 0
            ? `SSH ${what} ${label} removed — no keys remain, SSH is now disabled on the device`
            : `SSH ${what} ${label} removed from the device`,
          'success'
        );
      }
      // Reload first: loadSSHStatus drives its own loading toast and clears
      // it when done, which would otherwise swallow the result toast.
      await loadSSHStatus(nodeId);
      setGlobalStatus(alreadyGone
        ? { type: 'info', message: 'That SSH key was already removed from the device.' }
        : { type: 'success', message: 'SSH key removed from the device.' });
      setTimeout(() => setGlobalStatus(null), 3000);
    } catch (err) {
      console.error(err);
      setLoadingSSH(false);
      if (isAuthError(err)) {
        handleAuthError();
      } else if (isPermissionError(err)) {
        handlePermissionError(err, 'remove SSH key');
      } else {
        addLog(`Failed to remove SSH key: ${err?.message || err}`, 'error');
        setGlobalStatus({ type: 'error', message: `Failed to remove SSH key: ${err?.message || err}` });
      }
    }
  };

  const handleToggleVGA = async (enabled) => {
    if (!selectedNode) return;
    setLoadingSSH(true);
    setGlobalStatus({ type: 'loading', message: enabled ? "Enabling VGA..." : "Disabling VGA..." });
    try {
      await SetVGAEnabled(selectedNode.id, enabled);
      setAuthError(false); // authenticated write succeeded → token is valid
      loadSSHStatus(selectedNode.id);  // Refresh to get updated status
      addLog(`VGA access ${enabled ? 'enabled' : 'disabled'}`, 'success');
    } catch (err) {
      console.error(err);
      setLoadingSSH(false);
      if (isAuthError(err)) {
        handleAuthError();
      } else if (isPermissionError(err)) {
        handlePermissionError(err, `${enabled ? 'enable' : 'disable'} VGA`);
      } else {
        addLog(`Failed to toggle VGA: ${err}`, 'error');
        setGlobalStatus(null);
      }
    }
  };

  const handleToggleUSB = async (enabled) => {
    if (!selectedNode) return;
    setLoadingSSH(true);
    setGlobalStatus({ type: 'loading', message: enabled ? "Enabling USB..." : "Disabling USB..." });
    try {
      await SetUSBEnabled(selectedNode.id, enabled);
      setAuthError(false); // authenticated write succeeded → token is valid
      loadSSHStatus(selectedNode.id);  // Refresh to get updated status
      addLog(`USB access ${enabled ? 'enabled' : 'disabled'}`, 'success');
    } catch (err) {
      console.error(err);
      setLoadingSSH(false);
      if (isAuthError(err)) {
        handleAuthError();
      } else if (isPermissionError(err)) {
        handlePermissionError(err, `${enabled ? 'enable' : 'disable'} USB`);
      } else {
        addLog(`Failed to toggle USB: ${err}`, 'error');
        setGlobalStatus(null);
      }
    }
  };

  const handleToggleConsole = async (enabled) => {
    if (!selectedNode) return;
    const nodeId = selectedNode.id;
    setLoadingSSH(true);
    setGlobalStatus({ type: 'loading', message: enabled ? "Enabling Console..." : "Disabling Console..." });
    try {
      await SetConsoleEnabled(nodeId, enabled);
      setAuthError(false); // authenticated write succeeded → token is valid
      // Optimistic UI update — cloud API may not have propagated yet
      setSshStatus(prev => prev ? { ...prev, consoleEnabled: enabled } : prev);
      addLog(`Console access ${enabled ? 'enabled' : 'disabled'}`, 'success');
      setLoadingSSH(false);
      setGlobalStatus({ type: 'success', message: `Console ${enabled ? 'enabled' : 'disabled'}` });
      setTimeout(() => setGlobalStatus(null), 3000);

      // Poll until cloud reflects the requested state, then merge the full
      // fresh status. If we just call loadSSHStatus on a fixed timer, an
      // early read-back returns the OLD value and stomps the optimistic
      // update, making the button appear to revert after a moment.
      const verifyConsoleState = async () => {
        const maxAttempts = 6; // ~12s total (6 × 2s)
        for (let i = 0; i < maxAttempts; i++) {
          await new Promise(r => setTimeout(r, 2000));
          if (!selectedNode || selectedNode.id !== nodeId) return;
          try {
            const fresh = await GetSSHStatus(nodeId);
            if (fresh && fresh.consoleEnabled === enabled) {
              setSshStatus(fresh);
              return;
            }
          } catch (e) {
            // Ignore — keep polling.
          }
        }
        addLog(`Console ${enabled ? 'enable' : 'disable'} request was sent; cloud has not yet reported the new state.`, 'warning');
      };
      verifyConsoleState();
    } catch (err) {
      console.error(err);
      setLoadingSSH(false);
      if (isAuthError(err)) {
        handleAuthError();
      } else if (isPermissionError(err)) {
        handlePermissionError(err, `${enabled ? 'enable' : 'disable'} Console`);
      } else {
        addLog(`Failed to toggle Console: ${err}`, 'error');
        setGlobalStatus(null);
      }
    }
  };

  const handleResetEdgeView = async () => {
    if (!selectedNode) {
      setGlobalStatus({ type: 'error', message: "No node selected for reset." });
      return;
    }

    // Use global status instead of blocking UI with loadingSSH
    setGlobalStatus({ type: 'loading', message: "Resetting EdgeView session..." });
    addLog("Initiating EdgeView session reset...");

    try {
      await ResetEdgeView(selectedNode.id);
      setAuthError(false); // authenticated write succeeded → token is valid
      addLog("Reset command sent successfully", 'success');

      setGlobalStatus({
        type: 'info',
        message: 'EdgeView session restarted. Tunnel will reconnect in ~10 seconds...'
      });

      // Wait 10s then refresh, keeping the info message
      setTimeout(() => {
        if (selectedNode) {
          addLog("Refreshing status after reset (waiting for tunnel)...");
          loadSSHStatus(selectedNode.id).catch(err => {
            console.error('Failed to refresh SSH status:', err);
            if (err.toString().includes("no device online")) {
              addLog("Tunnel still establishing...", 'warning');
            } else {
              addLog(`Failed to refresh status: ${err} `, 'error');
            }
          }).finally(() => {
            // Clear global status after refresh attempt
            setGlobalStatus(null);
          });
        } else {
          setGlobalStatus(null);
        }
      }, 10000);
    } catch (err) {
      console.error("ResetEdgeView failed:", err);
      const errMsg = err.message || String(err);

      // Expired/invalid token: show the actionable "Update Token" prompt instead
      // of the raw ZEDEDA error envelope.
      if (isAuthError(err)) {
        handleAuthError();
      } else if (isPermissionError(err)) {
        handlePermissionError(err, 'reset EdgeView');
      } else if (errMsg.includes('500') || errMsg.includes('internal server error')) {
        addLog(`Reset failed: ZEDEDA server error - unable to enable EdgeView on device`, 'error');
        setGlobalStatus({
          type: 'error',
          message: 'EdgeView session reset failed. The server cannot enable EdgeView on this device.'
        });
      } else {
        addLog(`Reset failed: ${errMsg}`, 'error');
        setGlobalStatus({ type: 'error', message: `Failed to reset EdgeView: ${errMsg}` });
      }
    }
  };

  // Connect / Disconnect toggle. Both are cloud-config actions (CLAUDE.md), so
  // deliberately not gated on the device being online.

  // Runs only after the user confirms in the Disconnect dialog.
  const handleDisconnectEdgeView = async () => {
    setShowDisconnectConfirm(false);
    if (!selectedNode || edgeViewToggleBusy) return;
    const nodeId = selectedNode.id;

    setEdgeViewToggleBusy(true);
    setGlobalStatus({ type: 'loading', message: 'Disconnecting EdgeView session...' });
    addLog('Disconnecting EdgeView session...');
    try {
      await DisconnectEdgeView(nodeId);
      setAuthError(false); // authenticated write succeeded → token is valid
      setActiveTunnels(prev => prev.filter(t => t.nodeId !== nodeId));
      addLog('EdgeView session disconnected', 'success');
      if (selectedNodeIdRef.current === nodeId) await loadSSHStatus(nodeId, false);
    } catch (err) {
      console.error('DisconnectEdgeView failed:', err);
      if (isAuthError(err)) {
        handleAuthError();
      } else if (isPermissionError(err)) {
        handlePermissionError(err, 'disconnect EdgeView');
        return;
      } else {
        const errMsg = err.message || String(err);
        addLog(`Disconnect failed: ${errMsg}`, 'error');
        setGlobalStatus({ type: 'error', message: `Failed to disconnect EdgeView: ${errMsg}` });
        return;
      }
    } finally {
      setEdgeViewToggleBusy(false);
    }
    setGlobalStatus(null);
  };

  // Starts an EdgeView session on the controller. Opening a terminal or tunnel
  // stays a separate step, gated on isSessionConnected as before.
  const handleConnectEdgeView = async () => {
    if (!selectedNode || edgeViewToggleBusy) return;
    const nodeId = selectedNode.id;

    setEdgeViewToggleBusy(true);
    setGlobalStatus({ type: 'loading', message: 'Starting EdgeView session...' });
    addLog('Starting EdgeView session...');
    try {
      await StartEdgeViewSession(nodeId);
      setAuthError(false); // authenticated write succeeded → token is valid
      addLog('EdgeView session started on the controller', 'success');
      if (selectedNodeIdRef.current === nodeId) await loadSSHStatus(nodeId, false);
    } catch (err) {
      console.error('StartEdgeViewSession failed:', err);
      if (isAuthError(err)) {
        handleAuthError();
      } else if (isPermissionError(err)) {
        handlePermissionError(err, 'start EdgeView');
        return;
      } else {
        const errMsg = err.message || String(err);
        addLog(`Connect failed: ${errMsg}`, 'error');
        setGlobalStatus({ type: 'error', message: `Failed to start EdgeView: ${errMsg}` });
        return;
      }
    } finally {
      setEdgeViewToggleBusy(false);
    }
    setGlobalStatus(null);
  };

  // Explicitly set (never toggle) the device's External Connection Policy on
  // ZEDEDA Cloud. A cloud-config PUT the device reconciles on its next sync,
  // so it is deliberately NOT gated on the device being online. Shared by the
  // Ext. Policy chip (toggle) and the "Enable Ext. Policy" toast action.
  const setExternalPolicy = async (nodeId, enable) => {
    const action = enable ? "enable" : "disable";

    setGlobalStatus({ type: 'loading', message: `${enable ? "Enabling" : "Disabling"} external policy...` });

    try {
      await EnableExternalPolicy(nodeId, enable);
      setAuthError(false); // authenticated write succeeded → token is valid
      addLog(`External policy ${action}d successfully`, 'success');

      if (selectedNodeIdRef.current === nodeId) {
        // Update local state immediately for better UX, though loadSSHStatus will also catch it
        setSshStatus(prev => (prev ? { ...prev, externalPolicy: enable } : prev));
      }

      // Enabling re-mints the EdgeView token: the device reconnects EdgeView
      // with the new policy, so a denied tunnel needs a fresh attempt after.
      const successStatus = {
        type: 'success',
        message: enable
          ? "External policy enabled. EdgeView reconnects with the new policy — retry the connection in a few seconds."
          : "External policy disabled. Device configuration updated.",
      };
      setGlobalStatus(successStatus);

      // Refresh status to be sure (only while the same device is shown)
      setTimeout(() => {
        if (selectedNodeIdRef.current === nodeId) loadSSHStatus(nodeId);
      }, 1000);
      setTimeout(() => setGlobalStatus(prev => (prev === successStatus ? null : prev)), 5000);
    } catch (err) {
      console.error(`Failed to ${action} external policy:`, err);
      if (isAuthError(err)) {
        handleAuthError();
        return;
      }
      if (isPermissionError(err)) {
        handlePermissionError(err, `${action} external policy`);
        return;
      }
      let errMsg = err.message || String(err);
      // The cloud guard "edgeview exp policy can not be changed" fires when
      // the project's EdgeviewPolicy has accessAllowChange = false — in that
      // case the per-device extPolicy.allowExt is locked to the project's
      // value (see zedcloud srvs/seine/devproc.go verifyEdgeviewCfgToPolicy).
      // This is NOT related to an active session; it is a project-level
      // setting that only a ZEDEDA Cloud administrator can change.
      if (/exp\s+policy\s+can\s+not\s+be\s+changed/i.test(errMsg)) {
        errMsg = "The project's Edge View Policy does not allow per-device changes. A ZEDEDA Cloud administrator must turn on 'Override Access Policies' in the project's Policies → Edge View Policy, or change the project-level Access EVE-OS / Access Edge App Instances setting directly.";
      }
      addLog(`Failed to ${action} external policy: ${errMsg}`, 'error');
      setGlobalStatus({ type: 'error', message: `Failed to ${action} external policy: ${errMsg}` });
    }
  };

  // Ext. Policy chip: toggles the current state.
  const handleEnableExternalPolicy = async () => {
    setExtPolicyAttention(0);
    if (!selectedNode || !sshStatus) {
      setGlobalStatus({ type: 'error', message: "No node selected or status unknown." });
      return;
    }
    await setExternalPolicy(selectedNode.id, !sshStatus.externalPolicy);
  };

  // "Enable Ext. Policy" action on the tunnel-denied toast. Always enables,
  // never toggles. The toast is created by an async tunnel flow, so this reads
  // the selected node and policy state through refs, not render closures.
  const enableExternalPolicyFromToast = async (nodeId) => {
    if (!nodeId || selectedNodeIdRef.current !== nodeId) {
      // The device on screen changed since the denial; don't touch another one.
      setGlobalStatus(null);
      return;
    }
    if (sshStatusRef.current?.externalPolicy) {
      // Already enabled on the controller; the device just hasn't applied it
      // yet. Another PUT would change nothing.
      setExtPolicyAttention(0);
      setGlobalStatus({
        type: 'info',
        message: "External Connection Policy is already enabled on ZEDEDA Cloud. The device applies it on its next config sync — retry the connection shortly.",
      });
      return;
    }
    await setExternalPolicy(nodeId, true);
  };


  const handleCollectInfo = async () => {
    if (!selectedNode) return;

    // Clear any previous job tracking
    collectInfoJobRef.current = null;

    setGlobalStatus({ type: 'loading', message: `Initiating system info collection for ${selectedNode.name}...` });

    try {
      addLog(`Starting collect info request for ${selectedNode.name}...`);
      const response = await StartCollectInfo(selectedNode.id);
      const jobId = response.jobId;
      collectInfoJobRef.current = jobId;

      setGlobalStatus({ type: 'loading', message: 'Waiting for device response...' });

      // Poll progress
      const pollInterval = setInterval(async () => {
        // If job cancelled or switched node, stop polling
        if (!collectInfoJobRef.current || collectInfoJobRef.current !== jobId) {
          clearInterval(pollInterval);
          return;
        }

        try {
          const status = await GetCollectInfoStatus(jobId);

          if (status.status === 'downloading') {
            const progressMB = Math.round(status.progress / 1024 / 1024);
            const totalMB = Math.round(status.totalSize / 1024 / 1024);
            const percent = status.totalSize > 0 ? Math.round((status.progress / status.totalSize) * 100) : 0;

            // Format message with progress
            setGlobalStatus({
              type: 'loading',
              message: `Collecting info: ${progressMB} MB / ${totalMB} MB (${percent}%)`
            });
          } else if (status.status === 'completed') {
            clearInterval(pollInterval);
            addLog('Collect info request completed successfully', 'success');

            setGlobalStatus({ type: 'success', message: 'Collection complete. Saving file...' });

            // Auto-trigger save
            try {
              const saveResult = await SaveCollectInfo(jobId, status.filename);
              if (saveResult.success) {
                setGlobalStatus({ type: 'success', message: `File saved successfully to ${saveResult.filePath}` });
                addLog(`Saved system info to ${saveResult.filePath}`, 'success');
                // Auto-dismiss success message after 5 seconds
                setTimeout(() => setGlobalStatus(null), 5000);
              } else if (saveResult.canceled) {
                setGlobalStatus(null);
                addLog('File save cancelled by user', 'info');
              } else {
                setGlobalStatus({ type: 'error', message: `Failed to save file: ${saveResult.error}` });
                addLog(`Failed to save file: ${saveResult.error}`, 'error');
              }
            } catch (saveErr) {
              setGlobalStatus({ type: 'error', message: `Failed to save file: ${saveErr.message}` });
              addLog(`Failed to save file: ${saveErr.message}`, 'error');
            }

            // Cleanup job ref
            if (collectInfoJobRef.current === jobId) {
              collectInfoJobRef.current = null;
            }
          } else if (status.status === 'failed') {
            clearInterval(pollInterval);
            const userMsg = extractErrorMessage(status.error);
            addLog(`Collect info request failed: ${userMsg}`, 'error');
            setGlobalStatus({ type: 'error', message: `Collection failed: ${userMsg}` });
            if (collectInfoJobRef.current === jobId) {
              collectInfoJobRef.current = null;
            }
          }
        } catch (err) {
          console.error("Failed to poll collect info:", err);
          const userMessage = extractErrorMessage(err);
          addLog(`Collect info polling failed: ${userMessage}`, 'error');
          setGlobalStatus({ type: 'error', message: `Polling failed: ${userMessage}` });
          clearInterval(pollInterval);
          if (collectInfoJobRef.current === jobId) {
            collectInfoJobRef.current = null;
          }
        }
      }, 1000);

    } catch (err) {
      console.error("Failed to start collect info:", err);
      // Clean up the error message for display
      const userMessage = extractErrorMessage(err);
      setGlobalStatus({ type: 'error', message: `Failed to start: ${userMessage}` });
      addLog(`Failed to start collect info: ${userMessage}`, 'error');
    }
  };

  const handleDownloadCollectInfo = () => {
    // Deprecated in favor of integrated save
  };

  const closeCollectInfoModal = () => {
    // Deprecated
  };

  // ── Compose Diagnostics ────────────────────────────────────────────────────

  const resolveComposeRuntimeIP = (app) => {
    const servicesList = Array.isArray(services) ? services : (services?.services || []);

    // Prefer the app's own internal (airgapped) IP
    if (app.internalIps && app.internalIps.length > 0) {
      return app.internalIps[0];
    }

    const appExternalIps = app.ips || [];

    // Find sibling app sharing an external IP that has internalIps
    const runtimeApp = servicesList.find(otherApp => {
      if (otherApp.id === app.id) return false;
      const otherIps = otherApp.ips || [];
      const hasSharedIp = otherIps.some(ip => appExternalIps.includes(ip));
      const hasInternalIps = otherApp.internalIps && otherApp.internalIps.length > 0;
      return hasSharedIp && hasInternalIps;
    });

    if (runtimeApp) {
      return runtimeApp.internalIps[0];
    }

    // Fallback: sibling with a non-shared IP
    const fallbackApp = servicesList.find(otherApp => {
      if (otherApp.id === app.id) return false;
      const otherIps = otherApp.ips || [];
      return otherIps.some(ip => appExternalIps.includes(ip));
    });

    if (fallbackApp) {
      if (fallbackApp.internalIps && fallbackApp.internalIps.length > 0) {
        return fallbackApp.internalIps[0];
      }
      const otherIps = fallbackApp.ips || [];
      const uniqueIps = otherIps.filter(ip => !appExternalIps.includes(ip));
      if (uniqueIps.length > 0) {
        return uniqueIps[0];
      }
    }

    return null;
  };

  const openDiagnosticsPrompt = (app, idx) => {
    const savedUser = getSavedSshUsername(app.name);
    setDiagPrompt({ app, idx, username: savedUser || 'root', password: '' });
  };

  const handleComposeDiagnostics = async (app, username, password) => {
    if (!selectedNode) return;
    setDiagPrompt(null);

    // Resolve the airgapped/internal IP for SSH access
    const appIP = resolveComposeRuntimeIP(app);
    if (!appIP) {
      setGlobalStatus({ type: 'error', message: 'Could not determine the runtime internal IP. Ensure the device has an airgapped network configured.' });
      addLog('Failed to resolve compose runtime internal IP for diagnostics', 'error');
      return;
    }

    addLog(`Resolved compose runtime IP: ${appIP}`, 'info');

    // Save username for future use
    if (username && username !== 'root') {
      saveSshUsername(app.name, username);
    }

    composeDiagJobRef.current = null;
    setGlobalStatus({ type: 'loading', message: `Starting diagnostics collection for ${app.name}...` });

    try {
      addLog(`Starting compose diagnostics for ${app.name} (${appIP})...`);
      const response = await StartComposeDiagnostics(selectedNode.id, app.name, appIP, username, password);
      const jobId = response.jobId;
      composeDiagJobRef.current = jobId;

      setGlobalStatus({ type: 'loading', message: 'Connecting to compose runtime...' });

      const pollInterval = setInterval(async () => {
        if (!composeDiagJobRef.current || composeDiagJobRef.current !== jobId) {
          clearInterval(pollInterval);
          return;
        }

        try {
          const status = await GetComposeDiagnosticsStatus(jobId);

          if (status.status === 'connecting') {
            setGlobalStatus({ type: 'loading', message: 'Establishing SSH tunnel to compose runtime...' });
          } else if (status.status === 'running-script') {
            setGlobalStatus({ type: 'loading', message: 'Running diagnostics script (this may take a few minutes)...' });
          } else if (status.status === 'downloading') {
            const progressMB = (status.progress / 1024 / 1024).toFixed(1);
            const totalMB = (status.totalSize / 1024 / 1024).toFixed(1);
            const percent = status.totalSize > 0 ? Math.round((status.progress / status.totalSize) * 100) : 0;
            setGlobalStatus({ type: 'loading', message: `Downloading diagnostics: ${progressMB} MB / ${totalMB} MB (${percent}%)` });
          } else if (status.status === 'completed') {
            clearInterval(pollInterval);
            addLog('Compose diagnostics collection completed', 'success');
            setGlobalStatus({ type: 'success', message: 'Diagnostics collected. Saving file...' });

            try {
              const saveResult = await SaveComposeDiagnostics(jobId, status.filename);
              if (saveResult.success) {
                setGlobalStatus({ type: 'success', message: `File saved to ${saveResult.filePath}` });
                addLog(`Saved diagnostics to ${saveResult.filePath}`, 'success');
                setTimeout(() => setGlobalStatus(null), 5000);
              } else if (saveResult.canceled) {
                setGlobalStatus(null);
                addLog('File save cancelled by user', 'info');
              } else {
                setGlobalStatus({ type: 'error', message: `Failed to save: ${saveResult.error}` });
                addLog(`Failed to save diagnostics: ${saveResult.error}`, 'error');
              }
            } catch (saveErr) {
              setGlobalStatus({ type: 'error', message: `Failed to save: ${saveErr.message}` });
              addLog(`Failed to save diagnostics: ${saveErr.message}`, 'error');
            }

            if (composeDiagJobRef.current === jobId) {
              composeDiagJobRef.current = null;
            }
          } else if (status.status === 'failed') {
            clearInterval(pollInterval);
            const userMsg = extractErrorMessage(status.error);
            addLog(`Compose diagnostics failed: ${userMsg}`, 'error');
            setGlobalStatus({ type: 'error', message: `Diagnostics failed: ${userMsg}` });
            if (composeDiagJobRef.current === jobId) {
              composeDiagJobRef.current = null;
            }
          }
        } catch (err) {
          console.error('Failed to poll compose diagnostics:', err);
          const userMessage = extractErrorMessage(err);
          addLog(`Diagnostics polling failed: ${userMessage}`, 'error');
          setGlobalStatus({ type: 'error', message: `Polling failed: ${userMessage}` });
          clearInterval(pollInterval);
          if (composeDiagJobRef.current === jobId) {
            composeDiagJobRef.current = null;
          }
        }
      }, 1000);

    } catch (err) {
      console.error('Failed to start compose diagnostics:', err);
      const userMessage = extractErrorMessage(err);
      setGlobalStatus({ type: 'error', message: `Failed to start diagnostics: ${userMessage}` });
      addLog(`Failed to start compose diagnostics: ${userMessage}`, 'error');
    }
  };

  const handleBack = () => {
    setSelectedNode(null);
    setServices(null);
    setSshStatus(null);
    setShowTerminal(false);
    setExpandedServiceId(null);
    setSessionStatus(null);
    setTunnelConnected(false);
    setLoadingServices(false);
    setLoadingSSH(false);
    setGlobalStatus(null);
    setSshPopover(null);
  };

  const [refreshingDevice, setRefreshingDevice] = useState(false);
  const handleRefreshDeviceStatus = async () => {
    if (!selectedNode || refreshingDevice) return;
    setRefreshingDevice(true);
    addLog(`Refreshing ${selectedNode.name} status...`);
    try {
      // Trigger a backend cache refresh so the next cache poll picks up fresh data
      await RefreshDeviceCache();
      // Also re-fetch services and SSH status for the current device
      const [servicesResult] = await Promise.all([
        GetDeviceServices(selectedNode.id, selectedNode.name),
        loadSSHStatus(selectedNode.id, true),
      ]);
      try {
        const parsed = JSON.parse(servicesResult);
        setServices(parsed);
        addLog("Services list updated", 'success');
      } catch (e) {
        console.error("Failed to parse services JSON:", e);
      }
    } catch (err) {
      console.error("Failed to refresh device status:", err);
      addLog(`Refresh failed: ${err}`, 'error');
    } finally {
      setRefreshingDevice(false);
    }
  };

  const recentIds = config.recentDevices || [];
  const recentNodes = nodes.filter(n => recentIds.includes(n.id));
  recentNodes.sort((a, b) => recentIds.indexOf(a.id) - recentIds.indexOf(b.id));
  const otherNodes = nodes.filter(n => !recentIds.includes(n.id));
  const displayNodes = [...recentNodes, ...otherNodes];
  const getNodeAtIndex = (index) => displayNodes[index];

  const handleKeyDown = (e) => {
    if (e.key === 'Escape' && showClusterDropdown) {
      e.preventDefault();
      setShowClusterDropdown(null);
      return;
    }
    // Escape dismisses one layer at a time in Settings: an open preset
    // dropdown, then the field being edited, and only then Settings itself.
    if (e.key === 'Escape' && showBaseUrlPresets) {
      e.preventDefault();
      setShowBaseUrlPresets(false);
      return;
    }
    if (e.key === 'Escape' && showSettings) {
      e.preventDefault();
      const target = e.target;
      const isEditable = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (isEditable) {
        // Move focus to the container rather than blur() to <body>, so the
        // next Escape still reaches this handler and closes Settings.
        e.currentTarget.focus();
        return;
      }
      setShowSettings(false);
      return;
    }
    if (e.key === 'Escape' && selectedNode) {
      // Skip when a modal/popover/input already wants Escape.
      const target = e.target;
      const isEditable = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (isEditable || showGlobalTunnels || sshTunnelConfig || sshPopover || showTerminalMenu) return;
      e.preventDefault();
      handleBack();
      return;
    }
    if (showSettings || selectedNode) return;
    // The cluster popover's filter input owns arrows/Enter (and stops
    // propagation); this guards against them leaking into device navigation
    // or a connect if focus has wandered elsewhere while it is open.
    if (showClusterDropdown && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter')) return;
    if (e.key === 'ArrowDown') {
      setSelectedIndex(prev => Math.min(prev + 1, displayNodes.length - 1));
    } else if (e.key === 'ArrowUp') {
      setSelectedIndex(prev => Math.max(prev - 1, 0));
    } else if (e.key === 'Enter') {
      const node = getNodeAtIndex(selectedIndex);
      if (node) handleConnect(node);
    }
  };

  // Cmd+, (Ctrl+, on Windows/Linux) opens Settings from every view. Listened
  // for on window rather than in handleKeyDown: that handler stops early on
  // the device page, and only sees keys while focus is inside the container
  // (focus drops to <body> when a focused control unmounts).
  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === ',') {
        e.preventDefault();
        setShowSettings(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const addNewCluster = () => {
    const newName = `Cluster ${config.clusters.length + 1}`;
    const newClusters = [...config.clusters, { name: newName, baseUrl: '', apiToken: '' }];
    setConfig({ ...config, clusters: newClusters });
    setViewingClusterName(newName);
    setEditingCluster({ name: newName, baseUrl: '', apiToken: '', environment: '' });
    setViewingUserInfo(null);
    setTokenStatus(null);
  };

  const deleteCluster = (name) => {
    const newClusters = config.clusters.filter(c => c.name !== name);
    let newActive = config.activeCluster;
    if (name === config.activeCluster) {
      newActive = newClusters.length > 0 ? newClusters[0].name : '';
    }
    setConfig({ ...config, clusters: newClusters, activeCluster: newActive });
    // If we deleted the viewing cluster, switch view to the new active one (or first available)
    if (name === viewingClusterName) {
      setViewingClusterName(newActive);
      const nextCluster = newClusters.find(c => c.name === newActive);
      if (nextCluster) {
        setEditingCluster({ ...nextCluster });
      }
    }
  };

  const handleClusterSelect = async (name) => {
    setViewingClusterName(name);
    const cluster = config.clusters.find(c => c.name === name);
    if (cluster) {
      setEditingCluster({ ...cluster });
      fetchViewingUserInfo(cluster);
    }
  };

  const activateCluster = async (clusterName = null) => {
    // If no name provided, default to currently viewing cluster (e.g. from "Switch to this Cluster" button)
    const target = clusterName || viewingClusterName;

    try {
      // 0. Flip the ref FIRST. Any in-flight async work from the old cluster
      //    (polling fetchCache, loadUserInfo, the earlier GetDeviceCache
      //    triggered by the previous polling tick) will see a mismatch when
      //    it resumes and drop its result instead of overwriting cleared state.
      activeClusterRef.current = target;

      // 1. Clear selection/device state IMMEDIATELY to stop polling and stale UI
      setSelectedNode(null);
      setServices(null);
      setSshStatus(null);
      setSessionStatus(null);
      setProjects({}); // Clear old projects map
      projectsLoadedRef.current = false;
      // The header's enterprise name and token owner/expiry belong to the old
      // cluster. loadUserInfo refills them, but stops at its first call when
      // the new token is dead, which left the old cluster's name showing.
      setEnterprise(null);
      setUserInfo(null);
      setDeviceCache(null);
      setCacheLoaded(false);
      setLoading(true); // Show skeletons while new cluster cache loads
      // The search text names devices/projects of the old cluster; carried over
      // it would filter the new cluster's list down to nothing.
      setQuery('');
      setSelectedIndex(0);
      // The old cluster's token state. Cleared here, before the new cluster's
      // checks start: clearing at the end overwrote their result.
      setAuthError(false);

      // 2. Save config to storage (but DON'T update React config yet —
      //    updating config.activeCluster triggers the polling effect, which
      //    would fetch from the OLD backend before InjectSecureConfig runs)
      const newConfig = { ...config, activeCluster: target };
      await SecureStorageSaveSettings(newConfig);

      // 2b. Update the viewing state so the settings panel reflects the new active cluster
      setViewingClusterName(target);
      const targetCluster = newConfig.clusters.find(c => c.name === target);
      if (targetCluster) {
        setEditingCluster({ ...targetCluster });
        fetchViewingUserInfo(targetCluster);
      }

      // 3. Close settings panel immediately so the user sees the device list
      setShowSettings(false);
      setShowClusterDropdown(null);

      // 4. Push updated config to the Go backend FIRST (triggers cache switch + refresh)
      await InjectSecureConfig().catch(err => console.error('Failed to inject config:', err));

      // 5. NOW update React config — this triggers the polling effect, which will
      //    fetch from the correctly-configured backend
      setConfig(newConfig);

      // 6. Immediately fetch the new cluster's cache (may have disk-cached data)
      try {
        const data = await GetDeviceCache();
        // Bail if the user switched again while we were awaiting.
        if (data && activeClusterRef.current === target) {
          setDeviceCache(data);
          if (data.devices?.length > 0 || !data.isRefreshing) {
            setCacheLoaded(true);
          }
          const map = {};
          (data.projects || []).forEach(p => { map[p.id] = p.name; });
          setProjects(map);
          projectsLoadedRef.current = true;
        }
      } catch (err) {
        console.error('Failed to fetch cache after cluster switch:', err);
      }

      // 7. Reload user info (non-blocking for device list). This is also the
      //    immediate auth check: a 401 raises the banner (see loadUserInfo).
      loadUserInfo().catch(err => console.error('Failed to load user info:', err));
    } catch (err) {
      console.error("Failed to switch cluster:", err);
      setSettingsError("Failed to switch cluster: " + (err.message || String(err)));
    }
  };

  // Update handlers
  const handleDownloadUpdate = async () => {
    try {
      setUpdateState(prev => ({ ...prev, status: 'downloading', downloadProgress: 0 }));
      await DownloadUpdate();
    } catch (err) {
      console.error('Failed to download update:', err);
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      setUpdateState(prev => ({
        ...prev,
        status: 'error',
        error: msg
      }));
    }
  };

  const handleInstallUpdate = async () => {
    try {
      await InstallUpdate();
      // App will restart, so no need to update state
    } catch (err) {
      console.error('Failed to install update:', err);
      setUpdateState(prev => ({
        ...prev,
        status: 'error',
        error: 'Failed to install update'
      }));
    }
  };

  const handleDismissUpdate = () => {
    setUpdateState(prev => ({ ...prev, status: 'dismissed' }));
  };


  const saveSettings = async (targetActiveCluster = null) => {
    setSettingsError(null); // Clear previous errors
    setSaveStatus('saving');

    try {
      let clustersToSave = [...config.clusters];
      // Default to current active, unless overridden (e.g. by Switch to this Cluster)
      let activeToSave = targetActiveCluster || config.activeCluster;

      // Update the currently viewed cluster with the edited values
      if (clustersToSave.length > 0) {
        const editingIndex = clustersToSave.findIndex(c => c.name === viewingClusterName);
        if (editingIndex !== -1) {
          // Sanitize Base URL - remove trailing slashes
          const sanitizedCluster = { ...editingCluster };
          if (sanitizedCluster.baseUrl) {
            sanitizedCluster.baseUrl = sanitizedCluster.baseUrl.replace(/\/+$/, '');
          }

          // Check for duplicate cluster (same URL and token)
          // Exclude current editing index from check
          const duplicateIndex = clustersToSave.findIndex((c, idx) =>
            idx !== editingIndex &&
            c.baseUrl === sanitizedCluster.baseUrl &&
            c.apiToken === sanitizedCluster.apiToken
          );

          if (duplicateIndex !== -1) {
            // Duplicate found - don't save, show error or just select existing?
            // To be safe and simple: warn user.
            throw new Error('A cluster with this configuration already exists.');
          }

          clustersToSave[editingIndex] = sanitizedCluster;

          // If we are editing the active cluster (or renamed it), update activeToSave
          // Only update activeToSave if we didn't explicitly override it
          if (!targetActiveCluster && viewingClusterName === config.activeCluster) {
            activeToSave = sanitizedCluster.name;
          }
          // If we explicitly switched to this cluster, ensure activeToSave uses the potentially renamed value
          if (targetActiveCluster === viewingClusterName) {
            activeToSave = sanitizedCluster.name;
          }

          // Update viewingClusterName to the new name so subsequent saves work
          setViewingClusterName(sanitizedCluster.name);

          // Update viewing info with new credentials
          fetchViewingUserInfo(sanitizedCluster);
        }
      } else {
        // If no clusters exist, create one from editingCluster
        // Sanitize Base URL - remove trailing slashes
        const sanitizedCluster = { ...editingCluster };
        if (sanitizedCluster.baseUrl) {
          sanitizedCluster.baseUrl = sanitizedCluster.baseUrl.replace(/\/+$/, '');
        }

        clustersToSave = [sanitizedCluster];
        activeToSave = sanitizedCluster.name;
        setViewingClusterName(sanitizedCluster.name);
        fetchViewingUserInfo(sanitizedCluster);
      }

      // Save using secure storage
      const configToSave = {
        ...config,
        clusters: clustersToSave,
        activeCluster: activeToSave
      };
      await SecureStorageSaveSettings(configToSave);

      // Keep the Go backend's in-memory config in sync with disk so any
      // subsequent /api/settings GET returns up-to-date data instead of
      // stale state frozen at last inject. Awaited: the checks below would
      // otherwise run against the old token and raise the auth error again.
      await InjectSecureConfig().catch(err => console.error('Failed to inject config after save:', err));

      const settings = await SecureStorageGetSettings();
      if (settings) {
        const newConfig = {
          baseUrl: settings.baseUrl || '',
          apiToken: settings.apiToken || '',
          clusters: settings.clusters || [],
          activeCluster: settings.activeCluster || '',
          recentDevices: settings.recentDevices || []
        };
        setConfig(newConfig);

        // Test the token by trying to load user info
        const active = newConfig.clusters.find(c => c.name === newConfig.activeCluster);

        // The auth error belongs to the credentials just replaced; the checks
        // below raise it again if the new ones are rejected too.
        const previous = config.clusters.find(c => c.name === config.activeCluster);
        if (active && (active.apiToken !== previous?.apiToken || active.baseUrl !== previous?.baseUrl)) {
          setAuthError(false);
        }

        // Clear state before reloading to prevent stale data
        setDeviceCache(null);
        setCacheLoaded(false);
        setLoading(true);
        setProjects({});
        projectsLoadedRef.current = false;
        setEnterprise(null);

        // Refresh global active user info if we changed the active cluster
        if (newConfig.activeCluster === activeToSave) {
          loadUserInfo().catch(console.error);
        }

        // Reload the list now instead of at the next poll, which only restarts
        // by itself when the active cluster's name changes.
        if (newConfig.activeCluster === config.activeCluster) {
          GetDeviceCache().then(data => {
            if (!data || activeClusterRef.current !== newConfig.activeCluster) return;
            setDeviceCache(data);
            setCacheLoaded(true);
            setLoading(false);
            const map = {};
            (data.projects || []).forEach(p => { map[p.id] = p.name; });
            setProjects(map);
            projectsLoadedRef.current = true;
          }).catch(err => console.error('Failed to fetch cache after save:', err));
        }

        if (active && active.apiToken) {
          setSaveStatus('success');
          setTimeout(() => {
            setSaveStatus('');
            // Don't close settings immediately to allow user to verify
          }, 1500);
        } else {
          setSaveStatus('success');
          setTimeout(() => {
            setSaveStatus('');
            setShowSettings(false);
          }, 1500);
        }
      }

      // Trigger a cache refresh so the device list updates
      try {
        await RefreshDeviceCache();
      } catch (err) {
        console.error('Failed to trigger cache refresh after save:', err);
      }
    } catch (err) {
      console.error("Failed to save settings:", err);
      setSettingsError('Failed to save settings: ' + (err.message || 'Unknown error'));
      setSaveStatus('');
    }
  };

  return (
    <div className="app-container" onKeyDown={handleKeyDown} tabIndex={0}>
      {!selectedNode && (
        <div className="cluster-info" data-tauri-drag-region>
          {(() => {
            const active = config.clusters.find(c => c.name === config.activeCluster) ||
              (config.baseUrl ? { baseUrl: config.baseUrl, apiToken: config.apiToken } : null);
            if (!active || !active.baseUrl) return null;
            const entName = enterprise ? enterprise.name : (active.apiToken && active.apiToken.includes(':') ? active.apiToken.split(':')[0] : '');
            const url = active.baseUrl.replace('https://', '').replace('http://', '');
            const tokenOwner = userInfo?.tokenOwner;
            const tokenExpiry = userInfo?.tokenExpiry;

            // Calculate if token is expiring soon (less than 1 hour)
            let isExpiringSoon = false;
            let expiryText = '';
            if (tokenExpiry) {
              const expiryDate = new Date(tokenExpiry);
              const now = new Date();
              const hoursLeft = (expiryDate - now) / (1000 * 60 * 60);
              isExpiringSoon = hoursLeft < 1 && hoursLeft > 0;

              if (hoursLeft <= 0) {
                expiryText = 'Token expired';
                isExpiringSoon = true;
              } else if (hoursLeft < 1) {
                const minutesLeft = Math.round(hoursLeft * 60);
                expiryText = `Token expires in ${minutesLeft} min`;
              } else if (hoursLeft < 24) {
                expiryText = `Token expires in ${Math.round(hoursLeft)} hours`;
              } else {
                const daysLeft = Math.round(hoursLeft / 24);
                expiryText = `Token expires in ${daysLeft} days`;
              }
            }

            return (
              <>
                <Tooltip text={config.clusters.filter(c => c.baseUrl && c.apiToken).length > 1 ? "Switch cluster" : "Active cluster"} simple position="bottom">
                  <span
                    ref={clusterHeaderRef}
                    onClick={() => {
                      const configured = config.clusters.filter(c => c.baseUrl && c.apiToken);
                      if (configured.length > 1) setShowClusterDropdown(showClusterDropdown ? null : 'header');
                    }}
                    style={{
                      cursor: config.clusters.filter(c => c.baseUrl && c.apiToken).length > 1 ? 'pointer' : 'default',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      transition: 'background 0.15s',
                      WebkitAppRegion: 'no-drag',
                    }}
                    onMouseEnter={(e) => { if (config.clusters.filter(c => c.baseUrl && c.apiToken).length > 1) e.currentTarget.style.background = 'var(--bg-hover)'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                  >
                    {entName} • {url}
                    {active.environment && (
                      <span className={`env-pill env-${active.environment}`} style={{ marginLeft: '4px' }}>{active.environment}</span>
                    )}
                    {config.clusters.filter(c => c.baseUrl && c.apiToken).length > 1 && (
                      <ChevronDown size={12} style={{ transition: 'transform 0.2s', transform: showClusterDropdown === 'header' ? 'rotate(180deg)' : 'none' }} />
                    )}
                  </span>
                </Tooltip>
                {tokenOwner && (
                  <Tooltip text={expiryText || 'Token expiry unknown'} simple={true}>
                    <span className={`user-email ${isExpiringSoon ? 'expiring-soon' : ''}`}>
                      {tokenOwner}
                    </span>
                  </Tooltip>
                )}
              </>
            );
          })()}
        </div>
      )}
      {/* Device details: the same bar, compacted to a title-bar-height strip
          level with the traffic lights (.details-bar in App.css). */}
      <div className={`search-bar${selectedNode ? ' details-bar' : ''}`} data-tauri-drag-region>
        {selectedNode ? (
          <button
            type="button"
            className="back-icon-btn"
            onClick={handleBack}
            title="Back (Esc)"
            aria-label="Back"
          >
            <ArrowLeft size={18} />
          </button>
        ) : (
          <Search className="search-icon" size={20} />
        )}

        {selectedNode ? (
          <div className="selected-node-header">
            <Copyable text={selectedNode.name}>
              <span className="node-name">{selectedNode.name}</span>
            </Copyable>
            <span className={`status-dot ${statusClass(selectedNode.status)}`} title={formatStatus(selectedNode.status)}></span>
            <button
              className="inline-icon-btn"
              title="Refresh device status"
              onClick={handleRefreshDeviceStatus}
              disabled={refreshingDevice}
              style={{ marginLeft: '4px', opacity: refreshingDevice ? 0.5 : 0.7 }}
            >
              <RefreshCw size={14} className={refreshingDevice ? 'animate-spin' : ''} />
            </button>
          </div>
        ) : (
          <input
            ref={deviceSearchInputRef}
            autoFocus={!showSettings}
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="Search nodes, projects..."
            className="search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
        <div className="header-actions">
          {config.clusters.filter(c => c.baseUrl && c.apiToken).length > 1 && (
            <div ref={clusterDropdownRef} style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
              <Tooltip text="Switch cluster" simple position="bottom">
                <Layers
                  className="settings-icon"
                  size={20}
                  onClick={() => setShowClusterDropdown(showClusterDropdown ? null : 'icon')}
                  title="Switch Cluster"
                />
              </Tooltip>
              {showClusterDropdown && (() => {
                const anchorRef = showClusterDropdown === 'header' ? clusterHeaderRef : clusterDropdownRef;
                const rect = anchorRef.current?.getBoundingClientRect();
                const dropdownStyle = rect ? {
                  position: 'fixed',
                  top: rect.bottom + 8,
                  left: showClusterDropdown === 'header' ? rect.left : undefined,
                  right: showClusterDropdown === 'icon' ? (window.innerWidth - rect.right) : undefined,
                } : {
                  position: 'absolute',
                  top: 'calc(100% + 8px)',
                  right: 0,
                };
                const q = clusterSwitchQuery.trim().toLowerCase();
                const switchable = config.clusters
                  .filter(c => c.baseUrl && c.apiToken)
                  .filter(c => !q
                    || (c.name || '').toLowerCase().includes(q)
                    || (c.environment || '').toLowerCase().includes(q));
                // Clamp in case the list shrank under a stale highlight.
                const highlight = Math.min(clusterSwitchHighlight, Math.max(switchable.length - 1, 0));
                const pickCluster = (cluster) => {
                  setShowClusterDropdown(null);
                  if (cluster.name !== config.activeCluster) activateCluster(cluster.name);
                };
                const handleFilterKeyDown = (e) => {
                  // Keep every key typed here away from the app-level
                  // handleKeyDown (device navigation / Enter-to-connect).
                  e.stopPropagation();
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (switchable.length === 0) return;
                    const step = e.key === 'ArrowDown' ? 1 : -1;
                    clusterSwitchKeyNavRef.current = true;
                    setClusterSwitchHighlight((highlight + step + switchable.length) % switchable.length);
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    const cluster = switchable[highlight];
                    if (cluster) pickCluster(cluster);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setShowClusterDropdown(null);
                  }
                };
                return (
                <div style={{
                  ...dropdownStyle,
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border-color)',
                  borderRadius: '8px',
                  boxShadow: '0 4px 16px rgba(0, 0, 0, 0.3)',
                  minWidth: '220px',
                  maxWidth: '280px',
                  maxHeight: '320px',
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                  zIndex: 1000,
                  animation: 'slideIn 0.15s ease-out',
                }}>
                  {/* Header + filter stay put; only the list below scrolls. */}
                  <div style={{ flexShrink: 0, background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border-color)' }}>
                    <div style={{
                      padding: '8px 12px 6px',
                      fontSize: '11px',
                      fontWeight: 600,
                      color: 'var(--text-secondary)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.5px',
                    }}>
                      Switch Cluster
                    </div>
                    <div style={{ padding: '0 8px 8px' }}>
                      <div className="cluster-search-input-wrap">
                        <Search size={12} className="cluster-search-icon" />
                        <input
                          autoFocus
                          type="text"
                          autoComplete="off"
                          autoCorrect="off"
                          autoCapitalize="off"
                          spellCheck={false}
                          className="cluster-search-input"
                          placeholder="Filter clusters…"
                          aria-label="Filter clusters"
                          value={clusterSwitchQuery}
                          onChange={(e) => {
                            setClusterSwitchQuery(e.target.value);
                            // A cleared filter goes back to the active cluster,
                            // same as when the popover opens.
                            const activeIdx = e.target.value.trim()
                              ? -1
                              : config.clusters
                                .filter(c => c.baseUrl && c.apiToken)
                                .findIndex(c => c.name === config.activeCluster);
                            setClusterSwitchHighlight(Math.max(activeIdx, 0));
                          }}
                          onKeyDown={handleFilterKeyDown}
                        />
                      </div>
                    </div>
                  </div>
                  <div ref={clusterSwitchListRef} role="listbox" aria-label="Clusters" style={{ overflowY: 'auto', flex: '1 1 auto', minHeight: 0 }}>
                    {switchable.length === 0 && (
                      <div style={{ padding: '10px 12px', fontSize: '12px', color: 'var(--text-secondary)' }}>
                        No clusters match
                      </div>
                    )}
                    {switchable.map((cluster, idx) => {
                      const isActive = cluster.name === config.activeCluster;
                      const isHighlighted = idx === highlight;
                      return (
                        <div
                          key={cluster.name}
                          role="option"
                          aria-selected={isHighlighted}
                          data-cluster-index={idx}
                          onClick={() => pickCluster(cluster)}
                          onMouseEnter={() => setClusterSwitchHighlight(idx)}
                          style={{
                            padding: '8px 12px',
                            fontSize: '13px',
                            cursor: isActive ? 'default' : 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '8px',
                            color: isActive ? 'var(--color-accent, var(--accent-color))' : 'var(--text-primary)',
                            fontWeight: isActive ? 500 : 400,
                            background: isHighlighted ? 'var(--bg-hover)' : 'transparent',
                            transition: 'background 0.1s',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          <Check size={14} style={{ flexShrink: 0, visibility: isActive ? 'visible' : 'hidden' }} />
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', flex: 1, minWidth: 0 }}>{cluster.name}</span>
                          {cluster.environment && (
                            <span className={`env-pill env-${cluster.environment}`}>{cluster.environment}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );})()}
            </div>
          )}
          {!selectedNode && (
            <Tooltip text="Refresh device list" simple position="bottom">
              <RefreshCw
                className={`settings-icon ${deviceCache?.isRefreshing || refreshSpinHold ? 'spinning' : ''}`}
                size={20}
                title="Refresh device list"
                onClick={async () => {
                  setRefreshSpinHold(true);
                  const holdUntil = Date.now() + 500;
                  try {
                    await RefreshDeviceCache();
                    const data = await GetDeviceCache();
                    if (data) setDeviceCache(data);
                  } finally {
                    const remaining = holdUntil - Date.now();
                    if (remaining > 0) {
                      setTimeout(() => setRefreshSpinHold(false), remaining);
                    } else {
                      setRefreshSpinHold(false);
                    }
                  }
                }}
              />
            </Tooltip>
          )}
          <Tooltip text="About" simple position="bottom">
            <Info className="settings-icon" size={20} title="About" onClick={() => setShowAbout(true)} />
          </Tooltip>
          <Tooltip text="Settings" simple position="bottom">
            <Settings className="settings-icon" size={20} title="Settings" onClick={() => setShowSettings(!showSettings)} />
          </Tooltip>
        </div>
      </div>

      {/* Unlock Prompt Overlay Removed */}

      {/* Notification Toasts Container */}
      <div className="toast-container">
        {/* Update Banner */}
        <UpdateBanner
          updateState={updateState}
          onDownload={handleDownloadUpdate}
          onInstall={handleInstallUpdate}
          onDismiss={handleDismissUpdate}
        />

        {/* Global Status Banner */}
        <GlobalStatusBanner
          status={globalStatus}
          onDismiss={() => setGlobalStatus(null)}
          onCancel={cancellableConnection ? () => {
            const nodeId = cancellableConnection;
            // Mark this as a user-initiated cancel so the in-flight flow's
            // catch block suppresses its own duplicate log (see isCancelError).
            userCancelledConnectionRef.current = true;
            setCancellableConnection(null);
            CancelConnection(nodeId).catch(err => {
              console.error('CancelConnection failed:', err);
            });
            addLog('Connection attempts cancelled', 'warning');
          } : null}
        />

        {/* Migration Status Banner */}
        {migrationState.inProgress && (
          <div className="migration-banner info-banner">
            <div className="banner-content">
              <RefreshCw size={18} className="spinner" />
              <span>Migrating credentials to secure storage...</span>
            </div>
          </div>
        )}
        {migrationState.completed && (
          <div className="migration-banner success-banner">
            <div className="banner-content">
              <Check size={18} />
              <span>Credentials successfully migrated to secure storage</span>
              <button
                className="banner-dismiss"
                onClick={() => setMigrationState(prev => ({ ...prev, completed: false }))}
              >
                <X size={16} />
              </button>
            </div>
          </div>
        )}
        {migrationState.error && (
          <div className="migration-banner error-banner">
            <div className="banner-content">
              <AlertTriangle size={18} />
              <span>Migration failed: {migrationState.error}</span>
              <button
                className="banner-dismiss"
                onClick={() => setMigrationState(prev => ({ ...prev, error: null }))}
              >
                <X size={16} />
              </button>
            </div>
          </div>
        )}
        {!migrationState.encryptionAvailable && (
          <div className="migration-banner warning-banner">
            <div className="banner-content">
              <AlertCircle size={18} />
              <span>Secure storage not available on this system. Tokens will be stored locally.</span>
            </div>
          </div>
        )}
        {migrationState.requiresReauth && (
          <div className="migration-banner warning-banner" style={{ background: 'linear-gradient(rgba(255, 149, 0, 0.1), rgba(255, 149, 0, 0.1)), var(--bg-panel)', border: '1px solid rgba(255, 149, 0, 0.3)', color: '#ff9500' }}>
            <div className="banner-content">
              <Lock size={18} />
              <span><strong>Major Update:</strong> For security reasons, your API tokens could not be automatically migrated from the old version. Please re-authenticate your clusters in Settings.</span>
              <button
                className="banner-dismiss"
                onClick={() => setMigrationState(prev => ({ ...prev, requiresReauth: false }))}
              >
                <X size={16} />
              </button>
            </div>
          </div>
        )}

        {/* The single, persistent, app-global surface for an expired/invalid token.
            Token expiry blocks ALL live data (any cluster call), so this is a pinned
            alert bar rather than a transient toast or an inline per-section message.
            It is intentionally non-dismissible — it self-clears when an authenticated
            call next succeeds (VerifyToken / GetDeviceServices) or the cluster switches
            (see setAuthError(false) sites). Hidden while Settings is open, since that's
            where the fix lives. */}
        {authError && !authErrorDismissed && !showSettings && (
          <div className="auth-error-banner" role="alert">
            <div className="auth-error-content">
              <AlertTriangle size={20} />
              <div className="auth-error-text">
                <strong>Authentication failed</strong>
                <span>The ZEDEDA API token for "{config.activeCluster || 'this cluster'}" has expired or is invalid. Real-time status and connections are unavailable until it's updated.</span>
              </div>
              <button className="auth-error-button" onClick={openTokenSettings}>
                Update Token
              </button>
              <button
                className="auth-error-dismiss"
                onClick={() => setAuthErrorDismissed(true)}
                aria-label="Dismiss"
                title="Dismiss — reappears on the next failed request"
              >
                <X size={18} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Collect Info Modal - Removed in favor of GlobalStatusBanner */}

      {showAbout && <About onClose={() => setShowAbout(false)} />}
      <TokenGuide isOpen={showTokenGuide} onClose={() => setShowTokenGuide(false)} />

      <div className="main-content">
        {showSettings ? (
          <div className="settings-panel">
            <div className="settings-header">
              <h2>Configuration</h2>
              <button className="close-btn" onClick={() => setShowSettings(false)}>
                <X size={20} />
              </button>
            </div>
            <div className="clusters-container">
              <div className="cluster-list">
                <div className="cluster-search-row">
                  <div className="cluster-search-input-wrap">
                    <Search size={12} className="cluster-search-icon" />
                    <input
                      type="text"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      className="cluster-search-input"
                      placeholder="Search clusters..."
                      value={clusterFilter}
                      onChange={(e) => setClusterFilter(e.target.value)}
                    />
                    {clusterFilter && (
                      <button
                        type="button"
                        className="cluster-search-clear"
                        onClick={() => setClusterFilter('')}
                        title="Clear"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  <button className="add-cluster-btn icon-only" onClick={addNewCluster} title="Add cluster">
                    <Plus size={14} />
                  </button>
                </div>
                <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {config.clusters
                    .map((cluster, idx) => ({ cluster, idx }))
                    .filter(({ cluster }) => {
                      const q = clusterFilter.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        cluster.name?.toLowerCase().includes(q) ||
                        cluster.baseUrl?.toLowerCase().includes(q) ||
                        cluster.environment?.toLowerCase().includes(q)
                      );
                    })
                    .map(({ cluster, idx }) => (
                    <div
                      key={idx}
                      className={`cluster-item ${cluster.name === viewingClusterName ? 'active' : ''}`}
                      onClick={() => handleClusterSelect(cluster.name)}
                    >
                      <div className="cluster-name-row">
                        <div className="cluster-name">{cluster.name}</div>
                        {cluster.environment && (
                          <span className={`env-pill env-${cluster.environment}`}>{cluster.environment}</span>
                        )}
                      </div>
                      {cluster.name === config.activeCluster && <div className="active-badge">Active</div>}
                      {cluster.name !== config.activeCluster && (
                        <button
                          className="switch-cluster-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            activateCluster(cluster.name);
                          }}
                          title="Switch to this Cluster"
                        >
                          <Play size={12} />
                        </button>
                      )}
                      {config.clusters.length > 1 && (
                        <button
                          className="delete-cluster-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            deleteCluster(cluster.name);
                          }}
                          title="Delete Cluster"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                {/* APP section pinned at bottom */}
                <div style={{ flexShrink: 0, borderTop: '1px solid var(--border-color)', paddingTop: '12px', marginTop: '8px' }}>
                  <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '8px' }}>APP</div>
                  <Tooltip text="Toggle theme" simple position="top" usePortal>
                    <div
                      onClick={toggleTheme}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        padding: '6px 8px',
                        borderRadius: '4px',
                        cursor: 'pointer',
                        transition: 'background 0.15s',
                        gap: '8px',
                        fontSize: '12px',
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--bg-hover)'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                    >
                      {theme === 'dark' ? <Moon size={14} /> : theme === 'light' ? <Sun size={14} /> : <Monitor size={14} />}
                      <span style={{ color: 'var(--text-primary)' }}>
                        {theme === 'dark' ? 'Dark' : theme === 'light' ? 'Light' : 'Auto'}
                      </span>
                    </div>
                  </Tooltip>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 8px', fontSize: '12px', color: 'var(--text-secondary)' }}>
                    <span>v<VersionDisplay /></span>
                    <button
                      onClick={async () => {
                        try {
                          const res = await CheckForUpdates();
                          if (res?.upToDate || res?.noReleases) {
                            setGlobalStatus({ type: 'success', message: 'You are on the latest version.', duration: 3000 });
                          }
                        } catch (err) {
                          console.error('Failed to check for updates:', err);
                        }
                      }}
                      disabled={updateState.status === 'downloading'}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--accent-color)',
                        cursor: updateState.status === 'downloading' ? 'not-allowed' : 'pointer',
                        fontSize: '11px',
                        padding: '2px 4px',
                        borderRadius: '3px',
                        opacity: updateState.status === 'downloading' ? 0.5 : 1,
                      }}
                    >
                      {updateState.status === 'downloading' ? 'Checking...' : 'Check for Updates'}
                    </button>
                  </div>
                  {updateState.status === 'available' && (
                    <div style={{ padding: '4px 8px', fontSize: '11px', color: 'var(--color-accent, var(--accent-color))', display: 'flex', alignItems: 'center', gap: '4px' }}>
                      <AlertCircle size={12} /> Update available: {updateState.version}
                    </div>
                  )}
                  {updateState.status === 'downloaded' && (
                    <div style={{ padding: '4px 8px', fontSize: '11px', color: 'var(--color-success)', display: 'flex', alignItems: 'center', gap: '4px' }}>
                      <Check size={12} /> Update ready to install
                    </div>
                  )}
                </div>
              </div>
              <div className="cluster-details">
                {viewingClusterName !== config.activeCluster && (
                  <div className="cluster-actions-bar" style={{ marginBottom: '15px', paddingBottom: '15px', borderBottom: '1px solid var(--border-subtle)' }}>
                    <div className="info-text" style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '10px' }}>
                      This cluster is not active.
                    </div>
                    <button
                      className="btn secondary"
                      onClick={() => activateCluster()}
                      style={{ width: '100%', justifyContent: 'center', padding: '8px' }}
                    >
                      Switch to this Cluster
                    </button>
                  </div>
                )}
                <div className="form-group">
                  <Tooltip text="A friendly name for this ZEDEDA Cloud cluster." simple>
                    <label style={{ cursor: 'help' }}>Cluster Name</label>
                  </Tooltip>
                  <input
                    type="text"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={editingCluster.name}
                    onChange={(e) => setEditingCluster({ ...editingCluster, name: e.target.value })}
                    placeholder="e.g. Production, Staging"
                  />
                </div>
                <div className="form-group">
                  <Tooltip text="The ZEDEDA Cloud controller URL. Pick a preset or type a custom URL." simple>
                    <label style={{ cursor: 'help' }}>Base URL</label>
                  </Tooltip>
                  <div ref={baseUrlPresetsRef} style={{ position: 'relative', width: '100%' }}>
                    <input
                      type="text"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      value={editingCluster.baseUrl}
                      onChange={(e) => {
                        setEditingCluster({ ...editingCluster, baseUrl: e.target.value });
                        if (baseUrlProbe.state !== 'idle') setBaseUrlProbe({ state: 'idle' });
                      }}
                      onFocus={() => setShowBaseUrlPresets(true)}
                      onBlur={async (e) => {
                        // The chevron and preset items preventDefault on mousedown, so
                        // they never blur the input; any real blur (Tab, Escape) closes it.
                        setShowBaseUrlPresets(false);
                        const url = e.target.value.trim().replace(/\/+$/, '');
                        if (!url) { setBaseUrlProbe({ state: 'idle' }); return; }
                        if (!/^https?:\/\//i.test(url)) {
                          setBaseUrlProbe({ state: 'warn', message: 'URL must start with http:// or https://' });
                          return;
                        }
                        setBaseUrlProbe({ state: 'checking', message: 'Checking…' });
                        try {
                          const res = await ProbeBaseUrl(url);
                          if (res?.isZededa) {
                            setBaseUrlProbe({ state: 'ok', message: 'ZEDEDA controller reachable' });
                          } else if (res?.ok) {
                            setBaseUrlProbe({ state: 'warn', message: 'Host responded but does not look like a ZEDEDA controller — check the URL.' });
                          } else {
                            setBaseUrlProbe({ state: 'warn', message: `Could not reach this URL${res?.detail ? `: ${res.detail}` : ''}` });
                          }
                        } catch (err) {
                          setBaseUrlProbe({ state: 'warn', message: `Probe failed: ${err.message || err}` });
                        }
                      }}
                      placeholder="https://zedcontrol.zededa.net"
                      style={{ paddingRight: '32px', width: '100%', boxSizing: 'border-box' }}
                    />
                    <button
                      type="button"
                      onMouseDown={(e) => { e.preventDefault(); setShowBaseUrlPresets((v) => !v); }}
                      title="Show preset URLs"
                      style={{
                        position: 'absolute', right: '6px', top: '50%', transform: 'translateY(-50%)',
                        background: 'transparent', border: 'none', cursor: 'pointer',
                        color: 'var(--text-tertiary)', padding: '2px', display: 'flex', alignItems: 'center',
                      }}
                    >
                      <ChevronDown size={16} style={{ transition: 'transform 0.2s', transform: showBaseUrlPresets ? 'rotate(180deg)' : 'none' }} />
                    </button>
                    {showBaseUrlPresets && (
                      <div
                        role="listbox"
                        style={{
                          position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0,
                          background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)',
                          borderRadius: '6px', boxShadow: '0 6px 18px rgba(0,0,0,0.18)',
                          zIndex: 30, maxHeight: '240px', overflowY: 'auto',
                        }}
                      >
                        {CLUSTER_URL_PRESETS.map((u) => (
                          <div
                            key={u}
                            role="option"
                            aria-selected={editingCluster.baseUrl === u}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setEditingCluster({ ...editingCluster, baseUrl: u });
                              setBaseUrlProbe({ state: 'idle' });
                              setShowBaseUrlPresets(false);
                            }}
                            style={{
                              padding: '8px 10px', cursor: 'pointer',
                              background: editingCluster.baseUrl === u ? 'var(--bg-hover)' : 'transparent',
                              fontSize: '13px',
                            }}
                            onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--bg-hover)'; }}
                            onMouseLeave={(e) => { e.currentTarget.style.background = editingCluster.baseUrl === u ? 'var(--bg-hover)' : 'transparent'; }}
                          >
                            {u}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  {baseUrlProbe.state !== 'idle' && (
                    <div
                      className={`token-status ${baseUrlProbe.state === 'ok' ? 'valid' : baseUrlProbe.state === 'checking' ? '' : 'expired'}`}
                      style={{ marginTop: '4px' }}
                    >
                      {baseUrlProbe.state === 'ok' && <Check size={12} />}
                      {baseUrlProbe.state === 'warn' && <AlertCircle size={12} />}
                      {baseUrlProbe.message}
                    </div>
                  )}
                </div>
                <div className="form-group">
                  <Tooltip text="Optional tag to distinguish customer-prod from staging/demo clusters at a glance." simple>
                    <label style={{ cursor: 'help' }}>Environment</label>
                  </Tooltip>
                  <select
                    value={editingCluster.environment || ''}
                    onChange={(e) => setEditingCluster({ ...editingCluster, environment: e.target.value })}
                  >
                    <option value="">None</option>
                    <option value="prod">Production</option>
                    <option value="staging">Staging</option>
                    <option value="demo">Demo</option>
                    <option value="dev">Development</option>
                  </select>
                </div>
                <div className="form-group">
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Tooltip text="A bearer token from ZEDEDA Cloud for authenticating API requests." helpUrl="https://help.zededa.com/hc/en-us/articles/21466243767579-Configure-Session-Tokens" simple>
                      <span style={{ cursor: 'help' }}>API Token</span>
                    </Tooltip>
                    <HelpCircle
                      size={14}
                      style={{ cursor: 'pointer', color: 'var(--text-tertiary)' }}
                      onClick={() => setShowTokenGuide(true)}
                      title="How to get your API token"
                    />
                  </label>
                  <TokenField
                    key={viewingClusterName || 'new-cluster'}
                    value={editingCluster.apiToken}
                    onChange={handleTokenPaste}
                    placeholder="Paste token from ZEDEDA Cloud..."
                    autoEdit={!!focusTokenCluster && focusTokenCluster === viewingClusterName}
                  />
                  {tokenStatus && (
                    <div
                      className={`token-status ${tokenStatus.valid ? 'valid' : 'expired'}`}
                      onClick={() => setShowTokenStatus(!showTokenStatus)}
                      style={{ cursor: 'pointer' }}
                      title="Click to toggle details"
                    >
                      {tokenStatus.valid ? <Check size={12} /> : <AlertCircle size={12} />}
                      {tokenStatus.message}
                      {tokenStatus.valid && <ChevronDown size={10} style={{ marginLeft: '4px', transform: showTokenStatus ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }} />}
                    </div>
                  )}
                </div>

                {/* Token Info - show for viewing cluster */}
                {viewingUserInfo && showTokenStatus && (
                  <div className="token-info-section" style={{ animation: 'slideIn 0.2s ease-out' }}>
                    <label>Token Status</label>
                    <div className="token-info-content" style={{ opacity: loadingTokenInfo ? 0.5 : 1, transition: 'opacity 0.2s' }}>
                      {viewingUserInfo.tokenOwner && (
                        <div className="token-info-row">
                          <span className="token-info-label">Owner:</span>
                          <span className="token-info-value">{viewingUserInfo.tokenOwner}</span>
                        </div>
                      )}
                      {viewingUserInfo.tokenRole && (
                        <div className="token-info-row">
                          <span className="token-info-label">Role:</span>
                          <span className="token-info-value">{viewingUserInfo.tokenRole}</span>
                        </div>
                      )}
                      {false && viewingUserInfo.tokenExpiry && (() => {
                        const expiryDate = new Date(viewingUserInfo.tokenExpiry);
                        const now = new Date();

                        // Check for invalid/zero date (Year 1)
                        // Go zero time is 0001-01-01, JS parses this as year 1 or 1901 depending on browser
                        // We check if year is less than 2000 to be safe
                        if (expiryDate.getFullYear() < 2000) {
                          return (
                            <div className="token-info-row">
                              <span className="token-info-label">Expires:</span>
                              <span className="token-info-value">Unknown</span>
                            </div>
                          );
                        }

                        const hoursLeft = (expiryDate - now) / (1000 * 60 * 60);
                        const isExpired = hoursLeft <= 0;
                        const isExpiringSoon = hoursLeft < 1 && hoursLeft > 0;

                        let statusText = '';
                        let statusClass = '';
                        if (isExpired) {
                          statusText = 'Expired';
                          statusClass = 'expired';
                        } else if (isExpiringSoon) {
                          statusText = `Expires in ${Math.round(hoursLeft * 60)} min`;
                          statusClass = 'expiring';
                        } else if (hoursLeft < 24) {
                          statusText = `Expires in ${Math.round(hoursLeft)} hours`;
                          statusClass = '';
                        } else {
                          const daysLeft = Math.round(hoursLeft / 24);
                          statusText = `Expires in ${daysLeft} days`;
                          statusClass = '';
                        }

                        return (
                          <div className="token-info-row">
                            <span className="token-info-label">Expires:</span>
                            <span className={`token-info-value ${statusClass}`}>
                              {statusText}
                              <span className="token-expiry-date"> ({expiryDate.toLocaleDateString()} {expiryDate.toLocaleTimeString()})</span>
                            </span>
                          </div>
                        );
                      })()}
                      {viewingUserInfo.lastLogin && (() => {
                        const lastLoginDate = new Date(viewingUserInfo.lastLogin);
                        if (lastLoginDate.getFullYear() < 2000) return null;
                        return (
                          <div className="token-info-row">
                            <span className="token-info-label">Last Login:</span>
                            <span className="token-info-value">
                              {lastLoginDate.toLocaleDateString()} {lastLoginDate.toLocaleTimeString()}
                            </span>
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                )}

                {/* Settings Error Banner */}
                {settingsError && (
                  <div className="settings-error-banner">
                    <AlertTriangle size={16} />
                    <span>{settingsError}</span>
                  </div>
                )}

                <div className="settings-actions">
                  <button
                    className={`save-btn ${saveStatus === 'success' ? 'save-success' : ''}`}
                    onClick={() => saveSettings(null)}
                    disabled={saveStatus === 'saving'}
                  >
                    {saveStatus === 'success' ? <><Check size={16} /> Saved!</> :
                     saveStatus === 'saving' ? <><Save size={16} /> Saving...</> :
                     <><Save size={16} /> Save Changes</>}
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="content-area">
            {selectedNode && (
              <div className={`active-tunnels-section ${activeTunnels.filter(t => t.nodeId === selectedNode.id && t.status !== 'failed').length > 0 ? 'expanded' : 'collapsed'} ${highlightTunnels ? 'highlight' : ''}`}>
                <div className="section-title">Active Tunnels</div>
                <div className="tunnel-list">
                  {activeTunnels.filter(t => t.nodeId === selectedNode.id && t.status !== 'failed').map(tunnel => {
                    const isTerminating = tunnel.status === 'terminating';
                    return (
                    <div key={tunnel.id} className={`tunnel-item${isTerminating ? ' terminating' : ''}`}>
                      <div className="tunnel-info">
                        <div className="tunnel-type">
                          {tunnel.type === 'VNC' && <Monitor size={14} className="tunnel-icon" />}
                          {tunnel.type === 'SSH' && <Terminal size={14} className="tunnel-icon" />}
                          {tunnel.type === 'TCP' && <Activity size={14} className="tunnel-icon" />}
                          <span>{tunnel.type}</span>
                          {tunnel.isEncrypted ? (
                            <span className="tunnel-badge encrypted" title="End-to-end encrypted: the EdgeView dispatcher cannot read this traffic">
                              <Lock size={10} />
                              <span style={{ marginLeft: '3px' }}>E2E</span>
                            </span>
                          ) : (
                            <span className="tunnel-badge unencrypted" title="TLS only: encrypted and signed to the EdgeView dispatcher, which relays it in clear (no end-to-end encryption)">
                              <Shield size={10} />
                              <span style={{ marginLeft: '3px' }}>TLS</span>
                            </span>
                          )}
                          {isTerminating && (
                            <span className="tunnel-badge terminating" title="Tunnel is being stopped">
                              <RefreshCw size={10} className="animate-spin" />
                              <span style={{ marginLeft: '4px' }}>Terminating…</span>
                            </span>
                          )}
                        </div>
                        <div className="tunnel-target">
                          <span>{tunnel.targetIP}:{tunnel.targetPort}</span>
                          <ArrowRight size={12} className="tunnel-arrow" />
                        </div>
                        <div className="tunnel-local">
                          <Copyable text={tunnel.type === 'SSH' ? `ssh -p ${tunnel.localPort} ${tunnel.username || 'root'}@localhost` : `localhost:${tunnel.localPort}`}>
                            <code>localhost:{tunnel.localPort}</code>
                          </Copyable>
                        </div>
                        {tunnel.type === 'TCP' && (
                          <button
                            className="icon-btn"
                            title="Open in Browser"
                            disabled={isTerminating}
                            onClick={() => openExternal(`http://localhost:${tunnel.localPort}`)}
                          >
                            <ExternalLink size={12} />
                          </button>
                        )}
                        <div className="tunnel-stats">
                          <div
                            className={`activity-dot ${Date.now() - (tunnel.lastActivity || 0) < 5000 ? 'active' : ''}`}
                            title={Date.now() - (tunnel.lastActivity || 0) < 5000 ? "Active (Data transferring)" : "Idle"}
                          ></div>
                          <span className="stats-text" title="Data Transferred">
                            <span title="Bytes Sent">TX: {formatBytes(tunnel.bytesSent)}</span>
                            <span className="divider">|</span>
                            <span title="Bytes Received">RX: {formatBytes(tunnel.bytesReceived)}</span>
                          </span>
                          {tunnelSlotText(tunnel) && (
                            <span className="tunnel-slot-info" title={TUNNEL_SLOT_HINT}>
                              {tunnelSlotText(tunnel)}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="tunnel-actions">
                        {tunnel.type === 'VNC' && (
                          <>
                            {vncViewersFor(tunnel).external && (
                            <button
                              className="icon-btn"
                              title="Open External VNC Viewer"
                              disabled={isTerminating}
                              onClick={() => openExternal(`vnc://localhost:${tunnel.localPort}`)}
                            >
                              <ExternalLink size={14} />
                            </button>
                            )}
                            {vncViewersFor(tunnel).builtIn && (
                            <button
                              className="icon-btn"
                              title="Open Built-in VNC Viewer"
                              disabled={isTerminating}
                              onClick={() => openVncWindow({
                                port: tunnel.localPort,
                                nodeName: tunnel.nodeName || selectedNode.name,
                                tunnelId: tunnel.id,
                                theme
                              })}
                            >
                              <Monitor size={14} />
                            </button>
                            )}
                          </>
                        )}
                        {tunnel.type === 'SSH' && (
                          <>
                            <button
                              className="icon-btn"
                              title="Open External Terminal"
                              disabled={isTerminating}
                              onClick={() => openExternalTerminal(`ssh -p ${tunnel.localPort} ${tunnel.username || 'root'}@localhost`)}
                            >
                              <ExternalLink size={14} />
                            </button>
                            <button
                              className="icon-btn"
                              title="Open Built-in Terminal"
                              disabled={isTerminating}
                              onClick={() => openTerminalWindow({
                                port: tunnel.localPort,
                                username: tunnel.username,
                                nodeName: tunnel.nodeName || selectedNode.name,
                                targetInfo: `${tunnel.username || 'root'}@${tunnel.nodeName || selectedNode.name}`,
                                tunnelId: tunnel.id,
                                theme
                              })}
                            >
                              <Terminal size={14} />
                            </button>
                          </>
                        )}
                        <button
                          className="icon-btn danger"
                          title={isTerminating ? "Tunnel is being stopped" : "Stop Tunnel"}
                          disabled={isTerminating}
                          onClick={() => StopTunnel(tunnel.id)}
                        >
                          {isTerminating ? <RefreshCw size={14} className="animate-spin" /> : <X size={14} />}
                        </button>
                      </div>
                    </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Global tunnels view (all devices) */}
            {showGlobalTunnels && activeTunnels.filter(t => t.status !== 'failed').length > 0 && (
              <div className="active-tunnels-section global expanded">
                <div className="section-title">All Active Tunnels</div>
                <div className="tunnel-list">
                  {activeTunnels.filter(t => t.status !== 'failed').map(tunnel => {
                    const isTerminating = tunnel.status === 'terminating';
                    return (
                    <div key={tunnel.id} className={`tunnel-item${isTerminating ? ' terminating' : ''}`}>
                      <div className="tunnel-info">
                        <div className="tunnel-type">
                          {tunnel.type === 'VNC' && <Monitor size={14} className="tunnel-icon" />}
                          {tunnel.type === 'SSH' && <Terminal size={14} className="tunnel-icon" />}
                          {tunnel.type === 'TCP' && <Activity size={14} className="tunnel-icon" />}
                          <span>{tunnel.type}</span>
                          {tunnel.isEncrypted ? (
                            <span className="tunnel-badge encrypted" title="End-to-end encrypted: the EdgeView dispatcher cannot read this traffic">
                              <Lock size={10} />
                              <span style={{ marginLeft: '3px' }}>E2E</span>
                            </span>
                          ) : (
                            <span className="tunnel-badge unencrypted" title="TLS only: encrypted and signed to the EdgeView dispatcher, which relays it in clear (no end-to-end encryption)">
                              <Shield size={10} />
                              <span style={{ marginLeft: '3px' }}>TLS</span>
                            </span>
                          )}
                          {isTerminating && (
                            <span className="tunnel-badge terminating" title="Tunnel is being stopped">
                              <RefreshCw size={10} className="animate-spin" />
                              <span style={{ marginLeft: '4px' }}>Terminating…</span>
                            </span>
                          )}
                        </div>
                        <div className="tunnel-target">
                          <span>{tunnel.targetIP}:{tunnel.targetPort}</span>
                          <ArrowRight size={12} className="tunnel-arrow" />
                        </div>
                        <div className="tunnel-local">
                          <Copyable text={tunnel.type === 'SSH' ? `ssh -p ${tunnel.localPort} ${tunnel.username || 'root'}@localhost` : `localhost:${tunnel.localPort}`}>
                            <code>localhost:{tunnel.localPort}</code>
                          </Copyable>
                        </div>
                        <div className="tunnel-meta">
                          <button
                            className="tunnel-device tunnel-device-link"
                            title="Open device details"
                            onClick={() => {
                              const node = nodes.find(n => n.id === tunnel.nodeId);
                              if (node) {
                                setShowGlobalTunnels(false);
                                handleConnect(node);
                              }
                            }}
                          >
                            {tunnel.nodeName || tunnel.nodeId}
                          </button>
                          {tunnel.projectId && (
                            <span className="tunnel-project">
                              • {projects[tunnel.projectId] || tunnel.projectId}
                            </span>
                          )}
                        </div>
                        {tunnel.type === 'TCP' && (
                          <button
                            className="icon-btn"
                            title="Open in Browser"
                            disabled={isTerminating}
                            onClick={() => openExternal(`http://localhost:${tunnel.localPort}`)}
                          >
                            <ExternalLink size={12} />
                          </button>
                        )}
                        <div className="tunnel-stats">
                          <div
                            className={`activity-dot ${Date.now() - (tunnel.lastActivity || 0) < 5000 ? 'active' : ''}`}
                            title={Date.now() - (tunnel.lastActivity || 0) < 5000 ? "Active (Data transferring)" : "Idle"}
                          ></div>
                          <span className="stats-text" title="Data Transferred">
                            <span title="Bytes Sent">TX: {formatBytes(tunnel.bytesSent)}</span>
                            <span className="divider">|</span>
                            <span title="Bytes Received">RX: {formatBytes(tunnel.bytesReceived)}</span>
                          </span>
                          {tunnelSlotText(tunnel) && (
                            <span className="tunnel-slot-info" title={TUNNEL_SLOT_HINT}>
                              {tunnelSlotText(tunnel)}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="tunnel-actions">
                        {tunnel.type === 'VNC' && (
                          <>
                            {vncViewersFor(tunnel).external && (
                            <button
                              className="icon-btn"
                              title="Open External VNC Viewer"
                              disabled={isTerminating}
                              onClick={() => openExternal(`vnc://localhost:${tunnel.localPort}`)}
                            >
                              <ExternalLink size={14} />
                            </button>
                            )}
                            {vncViewersFor(tunnel).builtIn && (
                            <button
                              className="icon-btn"
                              title="Open Built-in VNC Viewer"
                              disabled={isTerminating}
                              onClick={() => openVncWindow({
                                port: tunnel.localPort,
                                nodeName: tunnel.nodeName || tunnel.nodeId,
                                tunnelId: tunnel.id,
                                theme
                              })}
                            >
                              <Monitor size={14} />
                            </button>
                            )}
                          </>
                        )}
                        {tunnel.type === 'SSH' && (
                          <>
                            <button
                              className="icon-btn"
                              title="Open External Terminal"
                              disabled={isTerminating}
                              onClick={() => openExternalTerminal(`ssh -p ${tunnel.localPort} ${tunnel.username || 'root'}@localhost`)}
                            >
                              <ExternalLink size={14} />
                            </button>
                            <button
                              className="icon-btn"
                              title="Open Built-in Terminal"
                              disabled={isTerminating}
                              onClick={() => openTerminalWindow({
                                port: tunnel.localPort,
                                username: tunnel.username,
                                nodeName: tunnel.nodeName || tunnel.nodeId,
                                targetInfo: `${tunnel.username || 'root'}@${tunnel.nodeName || tunnel.nodeId}`,
                                tunnelId: tunnel.id,
                                theme
                              })}
                            >
                              <Terminal size={14} />
                            </button>
                          </>
                        )}
                        <button
                          className="icon-btn danger"
                          title={isTerminating ? "Tunnel is being stopped" : "Stop Tunnel"}
                          disabled={isTerminating}
                          onClick={() => StopTunnel(tunnel.id)}
                        >
                          {isTerminating ? <RefreshCw size={14} className="animate-spin" /> : <X size={14} />}
                        </button>
                      </div>
                    </div>
                    );
                  })}
                </div>
              </div>
            )}

            {selectedNode && !isDeviceOnline && (
              <div className="device-offline-banner">
                <AlertTriangle size={14} />
                Device is {formatStatus(selectedNode.status)} — live operations (SSH Terminal, VNC, TCP tunnels, Collect Info) are unavailable.
                Configuration changes (SSH key, VGA, USB, Console, External Policy) can still be made and will be applied when the device reconnects.
              </div>
            )}


            {
              selectedNode && authError ? (
                // Token is dead → every EdgeView/SSH read is a 401, so the cached
                // sshStatus is stale. Show a muted placeholder instead of status lights
                // and config chips that would imply a live session / valid token. The
                // app-global banner explains why; this mirrors the Running Applications note.
                <div className="ssh-status-section">
                  <div className="section-title"><span>EdgeView Session</span></div>
                  <div className="empty-state">Unavailable while the API token is expired</div>
                </div>
              ) : selectedNode && (
                <div className="ssh-status-section">
                  <div className="section-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>EdgeView Session</span>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'stretch' }}>
                      {sshStatus?.externalPolicy && (
                        <div style={{ position: 'relative', display: 'flex' }}>
                            <button
                              className={`connect-btn secondary`}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '8px',
                                padding: '6px 12px',
                                fontSize: '12px',
                                height: '100%'
                              }}
                              onClick={() => {
                                setTcpIpInput('');
                                setTcpPortInput('');
                                setTcpTunnelConfig({ id: 'manual' });
                              }}
                              disabled={!isSessionConnected}
                              title={!isSessionConnected ? "Session is not connected" : "Open TCP tunnel to external endpoint"}
                            >
                              <Activity size={16} style={{ color: !isSessionConnected ? 'var(--text-secondary)' : 'var(--color-primary)' }} />
                              External Endpoint TCP Tunnel
                            </button>
                        </div>
                      )}
                      <div className="split-btn-container" ref={dropdownRef} data-ssh-setup>
                        <button
                          className={`connect-btn secondary split-main${sshNeedsSetup ? ' needs-setup' : ''}`}
                          onClick={sshNeedsSetup
                            ? () => setSshSetupPrompt((p) => (p === 'terminal' ? null : 'terminal'))
                            : () => setShowTerminalMenu(!showTerminalMenu)}
                          disabled={!sshNeedsSetup && (!sshStatus || sshStatus.status !== 'enabled' || !isSessionConnected || !isDeviceOnline)}
                          title={!isDeviceOnline
                            ? "Device is offline"
                            : sshNeedsSetup
                            ? sshSetupTitle
                            : (!sshStatus || sshStatus.status !== 'enabled')
                            ? "SSH must be enabled first"
                            : !isSessionConnected
                              ? "Session is not connected"
                              : sshApplying
                                ? "Waiting for the device to apply the SSH key (up to ~90 s)"
                                : "Open SSH Terminal"}
                          style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 12px', fontSize: '12px' }}
                        >
                          <Terminal size={16} />
                          <img src={eveOsIcon} alt="EVE-OS" style={{ height: '14px', width: 'auto', filter: theme === 'dark' ? 'brightness(0) invert(1)' : 'none', opacity: theme === 'dark' ? 0.9 : 1 }} />
                          EVE-OS SSH Terminal
                          {sshApplying && !sshNeedsSetup && <span className="ssh-applying">Applying…</span>}
                        </button>
                        <button
                          className={`connect-btn secondary split-arrow${sshNeedsSetup ? ' needs-setup' : ''}`}
                          onClick={sshNeedsSetup
                            ? () => setSshSetupPrompt((p) => (p === 'terminal' ? null : 'terminal'))
                            : () => setShowTerminalMenu(!showTerminalMenu)}
                          disabled={!sshNeedsSetup && (!sshStatus || sshStatus.status !== 'enabled' || !isSessionConnected || !isDeviceOnline)}
                          title={sshNeedsSetup ? sshSetupTitle : undefined}
                          style={{ padding: '6px 8px' }}
                        >
                          <ChevronDown size={14} />
                        </button>
                        {sshSetupPrompt === 'terminal' && sshNeedsSetup && (
                          <SshSetupPrompt
                            status={sshStatus.status}
                            busy={loadingSSH}
                            onClose={() => setSshSetupPrompt(null)}
                            onConfirm={() => { setSshSetupPrompt(null); handleSetupSSH(); }}
                          />
                        )}
                        {showTerminalMenu && (
                        <div className="dropdown-menu">
                          <div className="dropdown-item" onClick={() => startSession(selectedNode.id, true)} style={{
                            padding: '10px 14px',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '8px',
                            borderBottom: '1px solid var(--border-subtle)'
                          }}>
                            <Terminal size={16} />
                            <span>Open in Built-in Terminal</span>
                          </div>
                          <div className="dropdown-item" onClick={() => startSession(selectedNode.id, false)} style={{
                            padding: '10px 14px',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '8px'
                          }}>
                            <ExternalLink size={16} />
                            <span>Use External Terminal</span>
                          </div>
                        </div>
                      )}
                    </div>
                      {sshStatus && (
                        <button
                          className="connect-btn secondary"
                          onClick={cloudSessionLive ? () => setShowDisconnectConfirm(true) : handleConnectEdgeView}
                          disabled={sessionUnverified || edgeViewToggleBusy}
                          title={sessionUnverified
                            ? "Can't reach controller"
                            : cloudSessionLive
                              ? "Disconnect EdgeView session on the controller"
                              : "Start an EdgeView session on the controller"}
                          style={{
                            display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 12px', fontSize: '12px',
                            ...(cloudSessionLive ? { color: 'var(--color-danger)', borderColor: 'var(--color-danger)' } : {})
                          }}
                        >
                          {cloudSessionLive ? <Unplug size={16} /> : <Plug size={16} />}
                          {cloudSessionLive ? 'Disconnect' : 'Connect'}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="ssh-details-wrapper" style={{ position: 'relative', minHeight: sshStatus ? undefined : '200px' }}>
                    {!sshStatus && loadingSSH && <SshDetailsSkeleton />}
                    {sshStatus ? (
                      <div className="ssh-details" style={{ opacity: loadingSSH ? 0.6 : 1, transition: 'opacity 0.2s' }}>
                        <div className="status-grid">
                          {sessionsLabel && (
                          <div className="status-item">
                            <Tooltip text={sessionsTooltip} helpUrl="https://help.zededa.com/hc/en-us/articles/43171861150491-Configure-the-Project-Policies#h_01K5K3W1FJVZN3Z55JFKFDKHJE" simple>
                              <div className="status-label" style={{ cursor: 'help' }}>SESSIONS</div>
                            </Tooltip>
                            <div className="status-value">{sessionsLabel}</div>
                          </div>
                          )}
                          <div className="status-item">
                            <Tooltip text={isE2eActive
                              ? "End-to-end encrypted\nOnly this launcher and the device can read the traffic, not the EdgeView dispatcher."
                              : "TLS only\nEncrypted to the EdgeView dispatcher, which can read the traffic."}
                                    helpUrl="https://lf-edge.atlassian.net/wiki/spaces/EVE/pages/14584760/Edge-View+Architecture#Data-Path" simple>
                              <div className="status-label" style={{ cursor: 'help' }}>ENCRYPTION</div>
                            </Tooltip>
                            <div className={`status-value ${isE2eActive ? 'success' : 'neutral'}`}>
                              {isE2eActive ? (
                                <><Lock size={14} /> End-to-end (E2E)</>
                              ) : (
                                <><Shield size={14} /> TLS only</>
                              )}
                            </div>
                          </div>
                          <div className="status-item">
                            <Tooltip text="Whether an active EdgeView session is established to this device." helpUrl="https://help.zededa.com/hc/en-us/articles/39473586111003-Edge-View-Overview" simple>
                              <div className="status-label" style={{ cursor: 'help' }}>SESSION</div>
                            </Tooltip>
                            <div className={`status-value ${sessionUnverified ? 'mismatch' : isSessionConnected ? 'success' : 'error'}`}>
                              {sessionUnverified ? (
                                <span title="Could not reach the controller to verify the session"><HelpCircle size={14} /> Unknown</span>
                              ) : isSessionConnected ? (
                                <><Check size={14} /> Activated</>
                              ) : (
                                <><X size={14} /> Inactive</>
                              )}
                            </div>
                          </div>
                          <div className="status-item">
                            <Tooltip text="Time remaining before the EdgeView session token expires (~5h default)." helpUrl="https://lf-edge.atlassian.net/wiki/spaces/EVE/pages/14584760/Edge-View+Architecture" simple>
                              <div className="status-label" style={{ cursor: 'help' }}>EXPIRES</div>
                            </Tooltip>
                            <div className={`status-value ${sessionUnverified ? '' : expiryInfo.colorClass}`}>
                              {expiryInfo.timestamp && !sessionUnverified ? (
                                <span title={new Date(expiryInfo.timestamp).toLocaleString(undefined, getTimeFormatOptions())}>
                                  {expiryInfo.label}
                                </span>
                              ) : '-'}
                              <button
                                className="inline-icon-btn"
                                title={!isDeviceOnline ? "Device is offline" : "Restart EdgeView session"}
                                onClick={() => setShowResetConfirm(true)}
                                disabled={!isDeviceOnline}
                                style={{ opacity: isDeviceOnline ? 1 : 0.5 }}
                              >
                                <RefreshCw size={14} />
                              </button>
                            </div>
                          </div>
                        </div>

                        {sshStatus.managementIPs && sshStatus.managementIPs.length > 0 && (() => {
                          const ipv4 = sshStatus.managementIPs.filter(ip => !ip.includes(':'));
                          const ipv6 = sshStatus.managementIPs.filter(ip => ip.includes(':'));
                          const canSshThisIp = sshStatus && sshStatus.status === 'enabled' && isSessionConnected && isDeviceOnline;
                          const sshDisabledReason = !isDeviceOnline
                            ? 'Device is offline'
                            : (!sshStatus || sshStatus.status !== 'enabled')
                              ? 'SSH must be enabled first'
                              : !isSessionConnected
                                ? 'EdgeView session is not active'
                                : '';
                          const renderBadge = (ip, i) => (
                            <span key={i} data-ssh-setup style={{ position: 'relative', display: 'inline-flex' }}>
                            <Copyable text={ip}>
                              <button
                                className="quick-tunnel-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (!!tunnelLoading) return;
                                  if (sshNeedsSetup) {
                                    setSshSetupPrompt((p) => (p === ip ? null : ip));
                                    return;
                                  }
                                  if (!canSshThisIp) return;
                                  startSession(selectedNode.id, true, ip);
                                }}
                                disabled={(!canSshThisIp && !sshNeedsSetup) || !!tunnelLoading}
                                title={canSshThisIp
                                  ? `SSH to EVE-OS via ${ip}`
                                  : sshNeedsSetup ? sshSetupTitle : sshDisabledReason}
                                style={{
                                  backgroundColor: 'var(--bg-tertiary, rgba(255, 255, 255, 0.08))',
                                  padding: '3px 10px',
                                  borderRadius: '6px',
                                  fontSize: '11px',
                                  fontFamily: 'var(--font-mono)',
                                  whiteSpace: 'nowrap',
                                  border: '1px solid var(--border-subtle, rgba(255, 255, 255, 0.06))',
                                  color: 'inherit',
                                  cursor: (canSshThisIp || sshNeedsSetup) ? 'pointer' : 'not-allowed',
                                  opacity: (!canSshThisIp && sshNeedsSetup) ? 0.6 : undefined,
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '6px',
                                }}
                              >
                                <Terminal size={11} />
                                {ip}
                              </button>
                            </Copyable>
                            {sshSetupPrompt === ip && sshNeedsSetup && (
                              <SshSetupPrompt
                                status={sshStatus.status}
                                busy={loadingSSH}
                                onClose={() => setSshSetupPrompt(null)}
                                onConfirm={() => { setSshSetupPrompt(null); handleSetupSSH(); }}
                              />
                            )}
                            </span>
                          );
                          return (
                            <div style={{ marginTop: '12px', paddingTop: '12px', borderTop: '1px solid var(--border-subtle, rgba(255, 255, 255, 0.05))' }}>
                              <div className="status-label" style={{ marginBottom: '10px', textAlign: 'center' }}>MANAGEMENT IPS{canSshThisIp ? ' — click to SSH' : ''}</div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                {ipv4.length > 0 && (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                    <span style={{ fontSize: '10px', fontWeight: 600, color: 'var(--text-tertiary, #888)', textTransform: 'uppercase', letterSpacing: '0.5px', minWidth: '32px', flexShrink: 0 }}>IPv4</span>
                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                                      {ipv4.map(renderBadge)}
                                    </div>
                                  </div>
                                )}
                                {ipv6.length > 0 && (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                    <span style={{ fontSize: '10px', fontWeight: 600, color: 'var(--text-tertiary, #888)', textTransform: 'uppercase', letterSpacing: '0.5px', minWidth: '32px', flexShrink: 0 }}>IPv6</span>
                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                                      {ipv6.map(renderBadge)}
                                    </div>
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        })()}

                        {/* EdgeView controls: the policy setting and the live-session
                            operation. The device facts and cloud configuration live in the
                            Device section below. */}
                        <div className="config-container" style={{ marginTop: '12px', paddingTop: '12px', borderTop: '1px solid var(--border-subtle, rgba(255, 255, 255, 0.05))' }}>
                          <div style={configLabelStyle}>
                            EdgeView
                          </div>

                          <div className="config-row" style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>

                            {/* External Policy Control */}
                            <Tooltip text="Allow EdgeView to route traffic to external IPs beyond the device's local network." helpUrl="https://lf-edge.atlassian.net/wiki/spaces/EVE/pages/14584954/EdgeView+Commands#Access-TCP-Services-of-External-Hosts" simple>
                            <div
                              // Remount on each denial so the finite pulse replays.
                              key={`ext-policy-chip-${extPolicyAttention}`}
                              ref={extPolicyChipRef}
                              // The externalPolicy check keeps the ring off an "Enabled" chip in
                              // the render before the effect resets extPolicyAttention.
                              className={`config-chip ${sshStatus.externalPolicy ? 'enabled' : 'disabled'}${extPolicyAttention && !sshStatus.externalPolicy ? ' needs-attention' : ''}`}
                              onClick={handleEnableExternalPolicy}
                              title={!isDeviceOnline
                                ? (sshStatus.externalPolicy ? "External Policy Enabled - Click to Disable (applies when device reconnects)" : "External Policy Disabled - Click to Enable (applies when device reconnects)")
                                : sshStatus.externalPolicy ? "External Policy Enabled - Click to Disable" : "External Policy Disabled - Click to Enable"}
                              style={{
                                display: 'flex', alignItems: 'center', padding: '4px 12px', borderRadius: '9999px',
                                fontSize: '12px', fontWeight: '500', cursor: 'pointer', transition: 'all 0.2s',
                                backgroundColor: sshStatus.externalPolicy ? 'var(--color-success-bg)' : 'var(--bg-secondary)',
                                color: sshStatus.externalPolicy ? 'var(--color-success)' : 'var(--text-primary)',
                                border: 'none'
                              }}
                            >
                              <Shield size={13} style={{ marginRight: '6px' }} />
                              {sshStatus.externalPolicy ? 'Ext. Policy Enabled' : 'Enable Ext. Policy'}
                            </div>
                            </Tooltip>

                            {/* Collect Info */}
                            <Tooltip text="Download a tech-support bundle with logs, network state, and diagnostics." helpUrl="https://lf-edge.atlassian.net/wiki/spaces/EVE/pages/14584954/EdgeView+Commands#CollectInfo" simple>
                            <div
                              className={`config-chip ${isSessionConnected ? '' : 'disabled'}`}
                              onClick={isSessionConnected ? handleCollectInfo : undefined}
                              title={!isDeviceOnline ? "Device is offline" : !isSessionConnected ? "Session must be active to collect info" : "Collect system information (tech-support bundle)"}
                              style={{
                                display: 'flex', alignItems: 'center', padding: '4px 12px', borderRadius: '9999px',
                                fontSize: '12px', fontWeight: '500', cursor: isSessionConnected ? 'pointer' : 'default', transition: 'all 0.2s',
                                backgroundColor: isSessionConnected ? 'var(--color-primary-bg)' : 'var(--bg-secondary)',
                                color: isSessionConnected ? 'var(--color-primary)' : 'var(--text-primary)',
                                border: isSessionConnected ? '1px solid var(--color-primary-border)' : 'none',
                                opacity: isDeviceOnline ? 1 : 0.5
                              }}
                            >
                              <Download size={13} style={{ marginRight: '6px' }} />
                              Collect Info
                            </div>
                            </Tooltip>

                          </div>
                        </div>
                      </div>
                    ) : !loadingSSH && (
                      <div className="error-text">Failed to check status</div>
                    )}
                  </div>
                </div>
              )
            }

            {selectedNode && !authError && (
              <DeviceInfoPanel
                info={deviceInfo.info}
                failed={deviceInfo.failed}
                authFailed={deviceInfo.authFailed}
                isOnline={isDeviceOnline}
                timeFormatOptions={getTimeFormatOptions()}
              >
                {/* Device configuration: cloud-config chips (ZEDEDA PUTs the device
                    reconciles on reconnect), so they are NOT gated on device-online.
                    Always visible, even while the facts grid above is collapsed. */}
                {sshStatus && (
                  <div className="config-container">
                    <div style={configLabelStyle}>
                      Configuration
                    </div>

                    <div className="config-row" style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'space-between' }}>

                      {/* SSH Control */}
                      <Tooltip text={sshStatus.status === 'mismatch'
                        ? "SSH is enabled on this device, but this launcher's key isn't one of the authorized keys. Click to add it; existing keys are kept."
                        : sshStatus.status === 'enabled'
                          ? "SSH access to the EVE-OS shell via EdgeView tunnel is enabled for this launcher."
                          : "SSH access isn't set up on this device. Click to install this launcher's key and enable SSH."} helpUrl="https://help.zededa.com/hc/en-us/articles/39473586111003-Edge-View-Overview#h_01K2NBYMH255X6QMJHP079XVXQ" simple>
                      <div
                        className={`config-chip ${sshStatus.status === 'enabled' ? 'enabled' : sshStatus.status === 'mismatch' ? 'warning' : 'disabled'}`}
                        onClick={sshStatus.status === 'enabled' ? handleDisableSSH : handleSetupSSH}
                        title={!isDeviceOnline
                          ? (sshStatus.status === 'enabled' ? "SSH Enabled - Click to Disable (applies when device reconnects)" : sshStatus.status === 'mismatch' ? "Key Not Installed - Click to Add Key (applies when device reconnects)" : "SSH Off - Click to Enable (applies when device reconnects)")
                          : sshStatus.status === 'enabled' ? "SSH Enabled - Click to Disable" : sshStatus.status === 'mismatch' ? "Key Not Installed - Click to Add Key" : "SSH Off - Click to Enable"}
                        style={{
                          display: 'flex', alignItems: 'center', padding: '4px 12px', borderRadius: '9999px',
                          fontSize: '12px', fontWeight: '500', cursor: 'pointer', transition: 'all 0.2s',
                          backgroundColor: sshStatus.status === 'enabled' ? 'var(--color-success-bg)' : sshStatus.status === 'mismatch' ? 'var(--color-warning-bg)' : 'var(--bg-secondary)',
                          color: sshStatus.status === 'enabled' ? 'var(--color-success)' : sshStatus.status === 'mismatch' ? 'var(--color-warning)' : 'var(--text-primary)',
                          border: 'none'
                        }}
                      >
                        {sshStatus.status === 'enabled' ? <Unlock size={13} style={{ marginRight: '6px' }} /> :
                          sshStatus.status === 'mismatch' ? <AlertTriangle size={13} style={{ marginRight: '6px' }} /> :
                            <Lock size={13} style={{ marginRight: '6px' }} />}
                        {sshStatus.status === 'enabled' ? 'SSH Enabled' : sshStatus.status === 'mismatch' ? 'Key Not Installed' : 'SSH Off'}
                      </div>
                      </Tooltip>

                      {/* VGA Control */}
                      <Tooltip text="Enable VGA console output on the device for local display or remote VNC access." helpUrl="https://help.zededa.com/hc/en-us/sections/40376827750043-Local-UI-for-Direct-Edge-Node-Access" simple>
                      <div
                        className={`config-chip ${sshStatus.vgaEnabled ? 'enabled' : 'disabled'}`}
                        onClick={() => handleToggleVGA(!sshStatus.vgaEnabled)}
                        title={!isDeviceOnline
                          ? (sshStatus.vgaEnabled ? "VGA Enabled - Click to Disable (applies when device reconnects)" : "VGA Disabled - Click to Enable (applies when device reconnects)")
                          : sshStatus.vgaEnabled ? "VGA Enabled - Click to Disable" : "VGA Disabled - Click to Enable"}
                        style={{
                          display: 'flex', alignItems: 'center', padding: '4px 12px', borderRadius: '9999px',
                          fontSize: '12px', fontWeight: '500', cursor: 'pointer', transition: 'all 0.2s',
                          backgroundColor: sshStatus.vgaEnabled ? 'var(--color-success-bg)' : 'var(--bg-secondary)',
                          color: sshStatus.vgaEnabled ? 'var(--color-success)' : 'var(--text-primary)',
                          border: 'none'
                        }}
                      >
                        <Monitor size={13} style={{ marginRight: '6px' }} />
                        {sshStatus.vgaEnabled ? 'VGA Enabled' : 'Enable VGA'}
                      </div>
                      </Tooltip>

                      {/* USB Control */}
                      <Tooltip text="Allow USB devices (e.g. keyboards) on the device for local access." helpUrl="https://help.zededa.com/hc/en-us/sections/40376827750043-Local-UI-for-Direct-Edge-Node-Access" simple>
                      <div
                        className={`config-chip ${sshStatus.usbEnabled ? 'enabled' : 'disabled'}`}
                        onClick={() => handleToggleUSB(!sshStatus.usbEnabled)}
                        title={!isDeviceOnline
                          ? (sshStatus.usbEnabled ? "USB Enabled - Click to Disable (applies when device reconnects)" : "USB Disabled - Click to Enable (applies when device reconnects)")
                          : sshStatus.usbEnabled ? "USB Enabled - Click to Disable" : "USB Disabled - Click to Enable"}
                        style={{
                          display: 'flex', alignItems: 'center', padding: '4px 12px', borderRadius: '9999px',
                          fontSize: '12px', fontWeight: '500', cursor: 'pointer', transition: 'all 0.2s',
                          backgroundColor: sshStatus.usbEnabled ? 'var(--color-success-bg)' : 'var(--bg-secondary)',
                          color: sshStatus.usbEnabled ? 'var(--color-success)' : 'var(--text-primary)',
                          border: 'none'
                        }}
                      >
                        <Activity size={13} style={{ marginRight: '6px' }} />
                        {sshStatus.usbEnabled ? 'USB Enabled' : 'Enable USB'}
                      </div>
                      </Tooltip>

                      {/* Console Control */}
                      <Tooltip text="Enable serial console access on the device for low-level debugging." helpUrl="https://help.zededa.com/hc/en-us/sections/40376827750043-Local-UI-for-Direct-Edge-Node-Access" simple>
                      <div
                        className={`config-chip ${sshStatus.consoleEnabled ? 'enabled' : 'disabled'}`}
                        onClick={() => handleToggleConsole(!sshStatus.consoleEnabled)}
                        title={!isDeviceOnline
                          ? (sshStatus.consoleEnabled ? "Console Enabled - Click to Disable (applies when device reconnects)" : "Console Disabled - Click to Enable (applies when device reconnects)")
                          : sshStatus.consoleEnabled ? "Console Enabled - Click to Disable" : "Console Disabled - Click to Enable"}
                        style={{
                          display: 'flex', alignItems: 'center', padding: '4px 12px', borderRadius: '9999px',
                          fontSize: '12px', fontWeight: '500', cursor: 'pointer', transition: 'all 0.2s',
                          backgroundColor: sshStatus.consoleEnabled ? 'var(--color-success-bg)' : 'var(--bg-secondary)',
                          color: sshStatus.consoleEnabled ? 'var(--color-success)' : 'var(--text-primary)',
                          border: 'none'
                        }}
                      >
                        <Terminal size={13} style={{ marginRight: '6px' }} />
                        {sshStatus.consoleEnabled ? 'Console Enabled' : 'Enable Console'}
                      </div>
                      </Tooltip>

                    </div>

                    {/* Authorized SSH Keys audit panel — collapsed by default.
                        Shows the keys currently in debug.enable.ssh on the
                        device so an operator can verify that other users'
                        keys are preserved when the launcher manages its own. */}
                    {Array.isArray(sshStatus.authorizedKeys) && sshStatus.authorizedKeys.length > 0 && (
                      <div style={{ marginTop: '12px' }}>
                        <div
                          onClick={() => setShowAuthorizedKeys((v) => !v)}
                          style={{
                            display: 'flex', alignItems: 'center', gap: '6px',
                            cursor: 'pointer', userSelect: 'none',
                            fontSize: '12px', color: 'var(--text-secondary)',
                          }}
                          title="Show / hide the SSH keys currently authorized on this device"
                        >
                          {showAuthorizedKeys
                            ? <ChevronDown size={14} />
                            : <ChevronRight size={14} />}
                          <Key size={13} />
                          <span>Authorized SSH Keys ({sshStatus.authorizedKeys.length})</span>
                        </div>
                        {showAuthorizedKeys && (
                          <div style={{
                            marginTop: '8px', padding: '8px 10px',
                            background: 'var(--bg-secondary)',
                            border: '1px solid var(--border-subtle)',
                            borderRadius: '6px',
                            display: 'flex', flexDirection: 'column', gap: '6px',
                          }}>
                            {sshStatus.authorizedKeys.map((k, i) => (
                              <div key={`${k.fingerprint || 'invalid'}-${i}`}
                                style={{
                                  display: 'flex', flexDirection: 'column',
                                  padding: '6px 8px', borderRadius: '4px',
                                  background: k.isLauncherKey ? 'var(--color-success-bg)' : 'transparent',
                                  border: k.isLauncherKey ? '1px solid var(--color-success-border, transparent)' : '1px solid transparent',
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' }}>
                                  <span style={{
                                    fontWeight: 600,
                                    color: k.valid ? 'var(--text-primary)' : 'var(--color-warning)',
                                  }}>
                                    {k.valid ? k.type : 'unparseable line'}
                                  </span>
                                  {k.isLauncherKey && (
                                    <span style={{
                                      fontSize: '10px', fontWeight: 700, padding: '1px 6px',
                                      borderRadius: '3px', background: 'var(--color-success)',
                                      color: '#fff', textTransform: 'uppercase', letterSpacing: '0.5px',
                                    }}>
                                      This launcher
                                    </span>
                                  )}
                                  {k.comment && (
                                    <span style={{ color: 'var(--text-tertiary)' }}>{k.comment}</span>
                                  )}
                                  {/* Cloud-config change: not gated on device
                                      online/session — it applies on reconnect. */}
                                  <button
                                    type="button"
                                    className="authorized-key-remove-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleRemoveAuthorizedKey(k);
                                    }}
                                    disabled={loadingSSH}
                                    aria-label={k.isLauncherKey
                                      ? "Remove this launcher's key from the device (disables SSH for this app)"
                                      : 'Remove this key from the device'}
                                    title={k.isLauncherKey
                                      ? "Remove this launcher's key from the device (disables SSH for this app)"
                                      : 'Remove this key from the device'}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </div>
                                {k.fingerprint && (
                                  <div style={{
                                    fontFamily: 'var(--font-mono)', fontSize: '11px',
                                    color: 'var(--text-tertiary)', marginTop: '2px',
                                  }}>
                                    {k.fingerprint}
                                  </div>
                                )}
                                {!k.fingerprint && k.raw && (
                                  <div
                                    title={k.raw}
                                    style={{
                                      fontFamily: 'var(--font-mono)', fontSize: '11px',
                                      color: 'var(--text-tertiary)', marginTop: '2px',
                                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {k.raw}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </DeviceInfoPanel>
            )}

            {/* Contextual Action Button placeholder (button moved to session header) */}
            {selectedNode && (
              <div style={{ marginBottom: '16px', marginTop: '-8px' }}>
              </div>
            )}


            {
              selectedNode && (
                <div className="details-header">
                  <h3>Running Applications</h3>
                </div>
              )
            }

            {selectedNode && (
              loadingServices ? (
                <div className="services-list">
                  <ServicesListSkeleton count={3} />
                </div>
              ) : error ? (
                <div
                  className={`error-message ${error.type === 'success' ? 'success-message' : ''}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '12px'
                  }}
                >
                  {error.type === 'success' && error.message.includes('reconnect') && (
                    <RefreshCw className="animate-spin" size={18} />
                  )}
                  <span>{error.message}</span>
                </div>
              ) : services ? (
                <div className="services-list">
                  {(() => {
                    const rawList = Array.isArray(services) ? services : (services.services || []);

                    // Grouping Logic for Docker Compose
                    const displayList = [];
                    const childrenIds = new Set();
                    const parentsMap = new Map();

                    rawList.forEach(app => {
                      if (app.appType === 'APP_TYPE_DOCKER_COMPOSE') {
                        // The backend resolves parentage from the ZEDEDA app-instance
                        // data (network instance, self-reported IPs, docker-runtime
                        // deploymentType), so prefer it whenever it is present.
                        let parent = app.parentAppId
                          ? rawList.find(p => p.id === app.parentAppId)
                          : null;

                        // Fallback for older backends that don't send parentAppId:
                        // match on a shared IP, but never nest under an app that
                        // declares a deploymentType other than docker runtime — a
                        // K3s or standalone VM cannot host a compose app, and picking
                        // one is what put compose apps under the wrong instance.
                        if (!parent) {
                          parent = rawList.find(p =>
                            p.id !== app.id &&
                            p.appType !== 'APP_TYPE_DOCKER_COMPOSE' &&
                            (!p.deploymentType || p.deploymentType === 'DEPLOYMENT_TYPE_DOCKER_RUNTIME') &&
                            p.ips && app.ips &&
                            p.ips.some(ip => app.ips.includes(ip))
                          );
                        }

                        if (parent) {
                          if (!parentsMap.has(parent.id)) parentsMap.set(parent.id, []);
                          parentsMap.get(parent.id).push(app);
                          childrenIds.add(app.id);
                        }
                      }
                    });

                    rawList.forEach(app => {
                      if (!childrenIds.has(app.id)) {
                        const isRuntime = parentsMap.has(app.id);
                        // Detect compose runtime v2+ from the runtime app's appVersion (from ZEDEDA API swInfo)
                        let composeV2Plus = false;
                        if (isRuntime && app.appVersion) {
                          const majorMatch = app.appVersion.match(/^(\d+)\./);
                          composeV2Plus = majorMatch ? parseInt(majorMatch[1], 10) >= 2 : false;
                        }
                        displayList.push({ ...app, isChild: false, isRuntime, composeV2Plus });
                        if (isRuntime) {
                          const children = parentsMap.get(app.id);
                          children.forEach((child, index) => {
                            displayList.push({ ...child, isChild: true, isLastChild: index === children.length - 1 });
                          });
                        }
                      }
                    });

                    const globalError = !Array.isArray(services) ? services.error : null;
                    // Auth failures are owned by the persistent app-global banner (see the
                    // authError state / auth-error-banner). We only use this local flag to
                    // (a) avoid the misleading "No apps found" empty state and (b) suppress
                    // the generic inline warning when the real cause is an expired token.
                    const isUnauthorized = !Array.isArray(services) && services.code === 'UNAUTHORIZED';
                    return (
                      <>
                        {displayList.length > 0 ? (
                          displayList.map((app, idx) => (
                            <div key={idx} className="service-item" style={{
                              flexDirection: 'column',
                              alignItems: 'stretch',
                              marginLeft: app.isChild ? '32px' : '0',
                              position: 'relative',
                              marginBottom: '8px',
                              overflow: 'visible'
                            }}>
                              {app.isChild && (
                                <>
                                  <div style={{
                                    position: 'absolute',
                                    left: '-16px',
                                    top: '-10px',
                                    width: '2px',
                                    height: app.isLastChild ? '34px' : 'calc(100% + 18px)',
                                    backgroundColor: 'var(--border-color)'
                                  }} />
                                  <div style={{
                                    position: 'absolute',
                                    left: '-16px',
                                    top: '24px',
                                    width: '16px',
                                    height: '2px',
                                    backgroundColor: 'var(--border-color)'
                                  }} />
                                </>
                              )}
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <div className="service-info" style={{ flex: 1, minWidth: 0 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', height: '100%' }}>
                                    <span className="service-name" style={{ lineHeight: '1.2', display: 'flex', alignItems: 'center' }}>
                                      <Copyable text={app.name}>
                                        {app.name}
                                      </Copyable>
                                      {app.status && (
                                        <div style={{ display: 'flex', alignItems: 'center', marginLeft: '12px', gap: '6px' }}>
                                          <div
                                            className={`status-dot ${statusClass(app.status)}`}
                                            title={formatStatus(app.status)}
                                          />
                                          <span style={{
                                            fontSize: '0.85em',
                                            color: isInteractive(app.status) ? 'var(--color-success)' : 'var(--text-secondary)',
                                          }}>
                                            {formatStatus(app.status)}
                                          </span>
                                          {/* Error Display */}
                                          {app.error && (
                                            <Tooltip text={app.error}>
                                              <span style={{ display: 'flex', alignItems: 'center', color: 'var(--color-danger)', marginLeft: '8px', cursor: 'help' }}>
                                                <AlertCircle size={12} style={{ marginRight: '4px' }} />
                                                <span style={{ fontSize: '0.85em', maxWidth: '300px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                                  {app.error}
                                                </span>
                                              </span>
                                            </Tooltip>
                                          )}
                                        </div>
                                      )}
                                      {app.pid && <span style={{ marginLeft: '8px', color: '#666', fontSize: '0.9em', fontWeight: 'normal' }}>(PID: {app.pid})</span>}
                                    </span>
                                    {app.isRuntime && (
                                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.85em', color: '#a371f7', verticalAlign: 'middle', marginTop: '0px' }}>
                                        <Box size={12} /> Compose Runtime
                                      </span>
                                    )}
                                    {app.appType === 'APP_TYPE_DOCKER_COMPOSE' && (
                                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.85em', color: '#58a6ff', verticalAlign: 'middle', marginTop: '0px' }}>
                                        <Layers size={12} /> Compose App
                                      </span>
                                    )}
                                    {(() => {
                                      // CPU / memory from the device-info workloads (the
                                      // Device section has no app list of its own).
                                      const usage = workloadUsage(app);
                                      if (!usage?.text) return null;
                                      return (
                                        <Tooltip text={
                                          <div>
                                            <div>CPU: average over the last hour{isDeviceOnline ? '' : ' (not reported while the device is offline)'}</div>
                                            <div>Memory: used / allocated to this app</div>
                                          </div>
                                        }>
                                          <AppUsage data-testid="app-usage" workload={usage.workload} online={isDeviceOnline} />
                                        </Tooltip>
                                      );
                                    })()}
                                    <div className="service-meta" style={{ display: 'flex', alignItems: 'center', height: '100%', flexWrap: 'wrap', gap: '4px' }}>
                                      {app.ips && app.ips.length > 0 && app.ips.map((ip, ipIdx) => {
                                        const savedUser = getSavedSshUsername(app.name);
                                        const popoverKey = `${app.name}-${ip}`;
                                        const isPopoverOpen = sshPopover?.key === popoverKey;
                                        return (
                                          <div key={ipIdx} style={{ position: 'relative', display: 'inline-flex' }}>
                                            <Copyable text={ip}>
                                              <button
                                                className="quick-tunnel-btn"
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  setSshPopover({
                                                    key: popoverKey,
                                                    ip,
                                                    appName: app.name,
                                                    username: savedUser
                                                  });
                                                }}
                                                disabled={!!tunnelLoading || !isSessionConnected || !isInteractive(app.status)}
                                                title={(!isSessionConnected)
                                                  ? "EdgeView session not active"
                                                  : !isInteractive(app.status)
                                                    ? `App is not online (${formatStatus(app.status) || 'Unknown'})`
                                                    : `SSH as ${savedUser}@${ip} — click to connect`}
                                                style={{
                                                  backgroundColor: 'var(--bg-tertiary)',
                                                  border: '1px solid var(--border-subtle)',
                                                  borderRadius: '4px',
                                                  padding: '2px 6px',
                                                  fontSize: '11px',
                                                  fontFamily: 'var(--font-mono)',
                                                  color: 'var(--text-secondary)',
                                                  cursor: 'pointer',
                                                  display: 'flex',
                                                  alignItems: 'center',
                                                  gap: '4px'
                                                }}
                                              >
                                                {ip}
                                              </button>
                                            </Copyable>
                                            {isPopoverOpen && (
                                              <div
                                                ref={sshPopoverRef}
                                                className="ssh-popover"
                                                onClick={(e) => e.stopPropagation()}
                                                style={{
                                                  position: 'absolute',
                                                  top: '100%',
                                                  left: '0',
                                                  marginTop: '4px',
                                                  backgroundColor: '#1e1e1e',
                                                  border: '1px solid #333',
                                                  borderRadius: '6px',
                                                  padding: '8px',
                                                  boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
                                                  zIndex: 1000,
                                                  minWidth: '180px'
                                                }}
                                              >
                                                <div style={{ marginBottom: '8px', fontSize: '12px', color: '#888' }}>
                                                  SSH to {ip}
                                                </div>
                                                <input
                                                  type="text"
                                                  autoComplete="off"
                                                  autoCorrect="off"
                                                  autoCapitalize="off"
                                                  spellCheck={false}
                                                  value={sshPopover.username}
                                                  onChange={(e) => setSshPopover({ ...sshPopover, username: e.target.value })}
                                                  placeholder="Username"
                                                  onKeyDown={(e) => {
                                                    if (e.key === 'Enter') {
                                                      setSshPopover(null);
                                                      startQuickSsh(ip, app.name, sshPopover.username || 'root');
                                                    } else if (e.key === 'Escape') {
                                                      setSshPopover(null);
                                                    }
                                                  }}
                                                  autoFocus
                                                  style={{
                                                    width: '100%',
                                                    boxSizing: 'border-box',
                                                    padding: '6px 8px',
                                                    backgroundColor: '#2a2a2a',
                                                    border: '1px solid #444',
                                                    borderRadius: '4px',
                                                    color: '#fff',
                                                    fontSize: '13px',
                                                    marginBottom: '8px'
                                                  }}
                                                />
                                                <button
                                                  onClick={() => {
                                                    setSshPopover(null);
                                                    startQuickSsh(ip, app.name, sshPopover.username || 'root');
                                                  }}
                                                  style={{
                                                    width: '100%',
                                                    boxSizing: 'border-box',
                                                    padding: '6px 12px',
                                                    backgroundColor: '#238636',
                                                    border: 'none',
                                                    borderRadius: '4px',
                                                    color: '#fff',
                                                    fontSize: '12px',
                                                    cursor: 'pointer',
                                                    fontWeight: '500'
                                                  }}
                                                >
                                                  Connect
                                                </button>
                                              </div>
                                            )}
                                          </div>
                                        );
                                      })}
                                      {app.vncPort && (
                                        <div style={{ position: 'relative', display: 'inline-flex' }}>
                                          <Copyable text={app.vncPort.toString()}>
                                            <button
                                              className="quick-tunnel-btn"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                // Docker Compose apps require localhost for eve-os guacd
                                                startQuickVnc('localhost', app.vncPort, app.name);
                                              }}
                                              disabled={!!tunnelLoading || !isSessionConnected || !isInteractive(app.status)}
                                              title={(!isSessionConnected)
                                                ? "EdgeView session not active"
                                                : !isInteractive(app.status)
                                                  ? `App is not online (${formatStatus(app.status) || 'Unknown'})`
                                                  : `Click to start VNC on port ${app.vncPort}`}
                                              style={{
                                                backgroundColor: 'var(--bg-tertiary)',
                                                border: '1px solid var(--border-subtle)',
                                                borderRadius: '4px',
                                                padding: '2px 6px',
                                                fontSize: '11px',
                                                fontVariantNumeric: 'tabular-nums',
                                                color: 'var(--text-secondary)',
                                                cursor: 'pointer',
                                                display: 'flex',
                                                alignItems: 'center',
                                                gap: '4px'
                                              }}
                                            >
                                              VNC: {app.vncPort}
                                            </button>
                                          </Copyable>
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                </div>
                                <div className="service-actions">
                                  {app.isRuntime && app.composeV2Plus && (
                                    <div style={{ position: 'relative', display: 'inline-block' }}>
                                      <button
                                        className="connect-btn secondary"
                                        onClick={() => {
                                          if (diagPrompt && diagPrompt.idx === idx) {
                                            setDiagPrompt(null);
                                          } else {
                                            openDiagnosticsPrompt(app, idx);
                                          }
                                        }}
                                        disabled={!isSessionConnected || !isInteractive(app.status) || !!composeDiagJobRef.current}
                                        style={{ marginRight: '8px' }}
                                        title="Collect runtime diagnostics bundle from compose VM"
                                      >
                                        <Download size={14} /> Diagnostics
                                      </button>
                                      {diagPrompt && diagPrompt.idx === idx && (
                                        <div
                                          className="ssh-popover"
                                          onClick={(e) => e.stopPropagation()}
                                          style={{
                                            position: 'absolute',
                                            top: '100%',
                                            right: '0',
                                            marginTop: '4px',
                                            backgroundColor: 'var(--bg-panel)',
                                            border: '1px solid var(--border-subtle)',
                                            borderRadius: '6px',
                                            padding: '8px',
                                            boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
                                            zIndex: 1000,
                                            minWidth: '220px',
                                            textAlign: 'left'
                                          }}
                                        >
                                          <div style={{ marginBottom: '8px', fontSize: '12px', color: 'var(--text-secondary)' }}>
                                            SSH Credentials
                                          </div>
                                          <input
                                            type="text"
                                            autoComplete="off"
                                            autoCorrect="off"
                                            autoCapitalize="off"
                                            spellCheck={false}
                                            value={diagPrompt.username}
                                            onChange={e => setDiagPrompt(prev => ({ ...prev, username: e.target.value }))}
                                            placeholder="Username (e.g. ubuntu)"
                                            autoFocus
                                            onKeyDown={(e) => {
                                              if (e.key === 'Enter') {
                                                e.preventDefault();
                                                document.getElementById('diag-password-input')?.focus();
                                              } else if (e.key === 'Escape') {
                                                setDiagPrompt(null);
                                              }
                                            }}
                                            style={{
                                              width: '100%',
                                              boxSizing: 'border-box',
                                              padding: '6px 8px',
                                              backgroundColor: 'var(--bg-surface)',
                                              border: '1px solid var(--border-subtle)',
                                              borderRadius: '4px',
                                              color: 'var(--text-primary)',
                                              fontSize: '13px',
                                              marginBottom: '8px'
                                            }}
                                          />
                                          <input
                                            id="diag-password-input"
                                            type="password"
                                            autoComplete="new-password"
                                            autoCorrect="off"
                                            autoCapitalize="off"
                                            spellCheck={false}
                                            value={diagPrompt.password}
                                            onChange={e => setDiagPrompt(prev => ({ ...prev, password: e.target.value }))}
                                            placeholder="Password"
                                            onKeyDown={(e) => {
                                              if (e.key === 'Enter') {
                                                handleComposeDiagnostics(diagPrompt.app, diagPrompt.username, diagPrompt.password);
                                              } else if (e.key === 'Escape') {
                                                setDiagPrompt(null);
                                              }
                                            }}
                                            style={{
                                              width: '100%',
                                              boxSizing: 'border-box',
                                              padding: '6px 8px',
                                              backgroundColor: 'var(--bg-surface)',
                                              border: '1px solid var(--border-subtle)',
                                              borderRadius: '4px',
                                              color: 'var(--text-primary)',
                                              fontSize: '13px',
                                              marginBottom: '12px'
                                            }}
                                          />
                                          <button
                                            className="connect-btn primary"
                                            style={{ width: '100%', justifyContent: 'center' }}
                                            onClick={() => handleComposeDiagnostics(diagPrompt.app, diagPrompt.username, diagPrompt.password)}
                                          >
                                            Collect
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                  {app.appType === 'APP_TYPE_DOCKER_COMPOSE' && app.containers && app.containers.length > 0 && (
                                    <button
                                      className={`connect-btn ${expandedServiceContainers[idx] ? 'active' : 'secondary'}`}
                                      onClick={() => setExpandedServiceContainers(prev => ({ ...prev, [idx]: !prev[idx] }))}
                                      style={{ marginRight: '8px' }}
                                      title="Show containers"
                                    >
                                      <Box size={14} /> {expandedServiceContainers[idx] ? 'Hide' : 'Containers'}
                                    </button>
                                  )}
                                  <button
                                    className={`connect-btn ${expandedServiceId === idx ? 'active' : 'secondary'}`}
                                    onClick={() => setExpandedServiceId(expandedServiceId === idx ? null : idx)}
                                    title={!isSessionConnected
                                      ? "EdgeView session not active"
                                      : !isInteractive(app.status)
                                        ? `App is not online (${formatStatus(app.status) || 'Unknown'})`
                                        : "Connect to service"}
                                    disabled={!isSessionConnected || !isInteractive(app.status)}
                                  >
                                    <Globe size={14} /> {expandedServiceId === idx ? 'Close' : 'Connect'}
                                  </button>
                                </div>
                              </div>
                              {expandedServiceContainers[idx] && app.containers && (
                                <div style={{ marginTop: '12px', borderTop: '1px solid var(--border-subtle)', paddingTop: '12px', width: '100%', overflowX: 'auto' }}>
                                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                                    <thead>
                                      <tr style={{ color: 'var(--text-secondary)', textAlign: 'left', borderBottom: '1px solid var(--border-subtle)' }}>
                                        <th style={{ padding: '8px 12px', width: '40px', textAlign: 'left' }}>Status</th>
                                        <th style={{ padding: '8px 12px', width: '30%', textAlign: 'left' }}>Name</th>
                                        <th style={{ padding: '8px 12px', textAlign: 'left' }}>Port Mapping (Host → Container)</th>
                                        <th style={{ padding: '8px 12px', width: '120px', textAlign: 'center' }}>Actions</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {app.containers.map((c, cIdx) => (
                                        <tr key={cIdx} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                                          <td style={{ padding: '8px 12px', textAlign: 'left' }}>
                                            <div style={{
                                              width: '8px', height: '8px', borderRadius: '50%',
                                              backgroundColor: c.containerState?.toLowerCase().includes('running') ? 'var(--color-success)' : 'var(--color-danger)'
                                            }} title={c.containerState} />
                                          </td>
                                          <td style={{ padding: '8px 12px', textAlign: 'left' }}>
                                            <Copyable text={c.containerName}>
                                              <span className="entity-name">{c.containerName}</span>
                                            </Copyable>
                                          </td>
                                          <td style={{ padding: '8px 12px', textAlign: 'left' }}>
                                            {c.portMaps && c.portMaps.filter(pm => pm.publicPort > 0).length > 0 ? (
                                              c.portMaps.filter(pm => pm.publicPort > 0).map((pm, pIdx) => (
                                                <div key={pIdx} style={{ marginBottom: '2px', display: 'flex', alignItems: 'center' }}>
                                                  <div style={{ width: '130px', display: 'flex', justifyContent: 'flex-end', flexShrink: 0 }}>
                                                    <Copyable text={`${pm.runtimeIp || '0.0.0.0'}:${pm.publicPort}`}>
                                                      <button
                                                        className="quick-tunnel-btn"
                                                        onClick={(e) => {
                                                          e.stopPropagation();
                                                          const targetIp = pm.runtimeIp || app.ips?.[0] || selectedNode?.managementIps?.[0];
                                                          if (targetIp) {
                                                            startQuickTunnel(targetIp, pm.publicPort);
                                                          }
                                                        }}
                                                        disabled={!!tunnelLoading || !isSessionConnected}
                                                        title={`Click to start TCP tunnel to port ${pm.publicPort}`}
                                                      >
                                                        {pm.runtimeIp || '0.0.0.0'}:{pm.publicPort}
                                                      </button>
                                                    </Copyable>
                                                  </div>
                                                  <span className="entity-meta" style={{ margin: '0 6px', flexShrink: 0 }}>→</span>
                                                  <span className="entity-meta">localhost:{pm.privatePort}</span>
                                                </div>
                                              ))
                                            ) : (
                                              <span style={{ color: 'var(--text-muted)', fontSize: '11px' }}>No public ports</span>
                                            )}
                                          </td>
                                          <td style={{ padding: '8px 12px', textAlign: 'center', position: 'relative' }}>
                                            <div style={{ display: 'flex', justifyContent: 'center', width: '100%' }}>
                                              <button
                                                className="connect-btn secondary"
                                                style={{ padding: '4px 10px', fontSize: '11px' }}
                                                disabled={!c.containerState?.toLowerCase().includes('running') || !isSessionConnected || !!tunnelLoading}
                                                title={!c.containerState?.toLowerCase().includes('running') ? 'Container not running' : 'Open shell in container'}
                                                onClick={(e) => {
                                                  e.stopPropagation();

                                                  if (app.appType === 'APP_TYPE_DOCKER_COMPOSE') {
                                                    if (shellPrompt?.containerName === c.containerName) {
                                                      setShellPrompt(null);
                                                    } else {
                                                      const savedUser = getSavedSshUsername(app.name);
                                                      setShellPrompt({
                                                        containerName: c.containerName,
                                                        username: savedUser || 'root',
                                                        password: ''
                                                      });
                                                    }
                                                    return;
                                                  }

                                                  handleContainerShell(app, c, 'root', '');
                                                }}
                                              >
                                                {tunnelLoading === `shell-${c.containerName}` ? <Activity size={12} className="animate-spin" /> : <Terminal size={12} />}
                                                <span style={{ marginLeft: '4px' }}>Shell</span>
                                              </button>
                                            </div>

                                            {/* Shell Username Prompt Popover */}
                                            {shellPrompt?.containerName === c.containerName && (
                                              <div
                                                className="ssh-popover"
                                                onClick={(e) => e.stopPropagation()}
                                                style={{
                                                  position: 'absolute',
                                                  top: '100%',
                                                  right: '0',
                                                  marginTop: '4px',
                                                  backgroundColor: 'var(--bg-panel)',
                                                  border: '1px solid var(--border-subtle)',
                                                  borderRadius: '6px',
                                                  padding: '8px',
                                                  boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
                                                  zIndex: 1000,
                                                  minWidth: '220px',
                                                  textAlign: 'left'
                                                }}
                                              >
                                                <div style={{ marginBottom: '8px', fontSize: '12px', color: 'var(--text-secondary)' }}>
                                                  SSH Credentials
                                                </div>
                                                <input
                                                  type="text"
                                                  autoComplete="off"
                                                  autoCorrect="off"
                                                  autoCapitalize="off"
                                                  spellCheck={false}
                                                  value={shellPrompt.username}
                                                  onChange={(e) => setShellPrompt({ ...shellPrompt, username: e.target.value })}
                                                  placeholder="Username (e.g. ubuntu)"
                                                  autoFocus
                                                  onKeyDown={(e) => {
                                                    if (e.key === 'Enter') {
                                                      // Move to password
                                                      e.preventDefault();
                                                      document.getElementById(`shell-pass-${c.containerName}`)?.focus();
                                                    } else if (e.key === 'Escape') {
                                                      setShellPrompt(null);
                                                    }
                                                  }}
                                                  style={{
                                                    width: '100%',
                                                    boxSizing: 'border-box',
                                                    padding: '6px 8px',
                                                    backgroundColor: 'var(--bg-surface)',
                                                    border: '1px solid var(--border-subtle)',
                                                    borderRadius: '4px',
                                                    color: 'var(--text-primary)',
                                                    fontSize: '13px',
                                                    marginBottom: '8px'
                                                  }}
                                                />
                                                <input
                                                  id={`shell-pass-${c.containerName}`}
                                                  type="password"
                                                  autoComplete="new-password"
                                                  autoCorrect="off"
                                                  autoCapitalize="off"
                                                  spellCheck={false}
                                                  value={shellPrompt.password || ''}
                                                  onChange={(e) => setShellPrompt({ ...shellPrompt, password: e.target.value })}
                                                  placeholder="Password (optional)"
                                                  onKeyDown={(e) => {
                                                    if (e.key === 'Enter') {
                                                      saveSshUsername(app.name, shellPrompt.username || 'root');
                                                      handleContainerShell(app, c, shellPrompt.username || 'root', shellPrompt.password || '');
                                                      setShellPrompt(null);
                                                    } else if (e.key === 'Escape') {
                                                      setShellPrompt(null);
                                                    }
                                                  }}
                                                  style={{
                                                    width: '100%',
                                                    boxSizing: 'border-box',
                                                    padding: '6px 8px',
                                                    backgroundColor: 'var(--bg-surface)',
                                                    border: '1px solid var(--border-subtle)',
                                                    borderRadius: '4px',
                                                    color: 'var(--text-primary)',
                                                    fontSize: '13px',
                                                    marginBottom: '12px'
                                                  }}
                                                />
                                                <button
                                                  className="connect-btn primary"
                                                  style={{ width: '100%', justifyContent: 'center' }}
                                                  onClick={() => {
                                                    saveSshUsername(app.name, shellPrompt.username || 'root');
                                                    handleContainerShell(app, c, shellPrompt.username || 'root', shellPrompt.password || '');
                                                    setShellPrompt(null);
                                                  }}
                                                >
                                                  Connect
                                                </button>
                                              </div>
                                            )}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                              {expandedServiceId === idx && (
                                <div className="service-options">
                                  {app.vncPort && (
                                    <div className="option-btn-container" style={{ position: 'relative' }}>
                                      <div
                                        className={`option-btn ${tunnelLoading === 'vnc' ? 'loading' : ''} ${sessionExpired ? 'disabled' : ''}`}
                                        onClick={() => {
                                          if (sessionExpired || tunnelLoading) return;
                                          setVncMenuAppId(vncMenuAppId === app.id ? null : app.id);
                                          setShowVncMenu(vncMenuAppId !== app.id);
                                        }}
                                      >
                                        {tunnelLoading === 'vnc' ? <Activity size={20} className="option-icon animate-spin" /> : <Monitor size={20} className="option-icon" />}
                                        <span className="option-label">Launch VNC</span>
                                        <ChevronDown size={16} style={{ marginLeft: '4px' }} />
                                      </div>
                                      {showVncMenu && vncMenuAppId === app.id && (
                                        <div ref={dropdownRef} className="dropdown-menu" style={{
                                          position: 'absolute',
                                          top: '100%',
                                          left: 0,
                                          marginTop: '4px',
                                          backgroundColor: 'var(--bg-panel)',
                                          border: '1px solid var(--border-subtle)',
                                          borderRadius: '6px',
                                          boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
                                          zIndex: 1000,
                                          minWidth: '200px'
                                        }}>
                                          <div
                                            className="dropdown-item"
                                            onClick={async () => {
                                              setShowVncMenu(false);
                                              setVncMenuAppId(null);
                                              try {
                                                setTunnelLoading('vnc');
                                                setCancellableConnection(selectedNode.id);
                                                setGlobalStatus({ type: 'loading', message: `Starting VNC tunnel to localhost:${app.vncPort}...` });
                                                const vncTarget = 'localhost';
                                                addLog(`Starting VNC tunnel to ${vncTarget}:${app.vncPort}...`, 'info');
                                                // Feeds a launcher VNC window: the tunnel closes with the window.
                                                const result = await StartTunnel(selectedNode.id, vncTarget, app.vncPort, 'vnc', { autoClose: true });
                                                const port = result.port || result;
                                                const tunnelId = result.tunnelId;
                                                logTunnelReady(result, `VNC tunnel active on localhost:${port}`, port, `${vncTarget}:${app.vncPort}`);
                                                addTunnel('VNC', vncTarget, app.vncPort, port, tunnelId, '', 'vnc');

                                                // Open VNC in new window
                                                await openVncWindow({
                                                  port: port,
                                                  nodeName: selectedNode.name,
                                                  appName: app.name,
                                                  tunnelId: tunnelId,
                                                  theme
                                                });
                                                addLog(`VNC viewer opened in new window`, 'info');
                                                setExpandedServiceId(null);
                                              } catch (err) {
                                                console.error(err);
                                                handleTunnelError(err, selectedNode.id);
                                                if (!isCancelError(err)) {
                                                  addLog(`Failed to start VNC tunnel: ${err.message}`, 'error');
                                                }
                                              } finally {
                                                setTunnelLoading(null);
                                                setCancellableConnection(null);
                                                setGlobalStatus(prev => prev?.type === 'error' ? prev : null);
                                              }
                                            }}
                                            style={{
                                              padding: '10px 14px',
                                              cursor: 'pointer',
                                              display: 'flex',
                                              alignItems: 'center',
                                              gap: '8px',
                                              borderBottom: '1px solid #333'
                                            }}
                                          >
                                            <Monitor size={16} />
                                            <span>Open in Built-in Viewer</span>
                                          </div>
                                          <div
                                            className="dropdown-item"
                                            onClick={async () => {
                                              setShowVncMenu(false);
                                              setVncMenuAppId(null);
                                              try {
                                                setTunnelLoading('vnc');
                                                setCancellableConnection(selectedNode.id);
                                                setGlobalStatus({ type: 'loading', message: `Starting VNC tunnel to localhost:${app.vncPort}...` });
                                                const vncTarget = 'localhost';
                                                addLog(`Starting VNC tunnel to ${vncTarget}:${app.vncPort}...`, 'info');
                                                const result = await StartTunnel(selectedNode.id, vncTarget, app.vncPort, 'vnc-tcp');
                                                const port = result.port || result;
                                                const tunnelId = result.tunnelId;
                                                logTunnelReady(result, `VNC tunnel active on localhost:${port}`, port, `${vncTarget}:${app.vncPort}`);
                                                addTunnel('VNC', vncTarget, app.vncPort, port, tunnelId, '', 'vnc-tcp');
                                                setHighlightTunnels(true);
                                                setTimeout(() => setHighlightTunnels(false), 2000);
                                                addLog(
                                                  `Connect your VNC client to localhost:${port}`,
                                                  'info'
                                                );
                                                setExpandedServiceId(null);
                                              } catch (err) {
                                                console.error(err);
                                                handleTunnelError(err, selectedNode.id);
                                                if (!isCancelError(err)) {
                                                  addLog(`Failed to start VNC tunnel: ${err.message}`, 'error');
                                                }
                                              } finally {
                                                setTunnelLoading(null);
                                                setCancellableConnection(null);
                                                setGlobalStatus(prev => prev?.type === 'error' ? prev : null);
                                              }
                                            }}
                                            style={{
                                              padding: '10px 14px',
                                              cursor: 'pointer',
                                              display: 'flex',
                                              alignItems: 'center',
                                              gap: '8px'
                                            }}
                                          >
                                            <ExternalLink size={16} />
                                            <span>Use External Client</span>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                  <div
                                    className={`option-btn ${tunnelLoading === 'ssh' ? 'loading' : ''} ${sessionExpired ? 'disabled' : ''}`}
                                    onClick={() => {
                                      if (sessionExpired) {
                                        addLog('Cannot start SSH tunnel: EdgeView session has expired. Restart the session first.', 'warning');
                                        return;
                                      }
                                      if (tunnelLoading) return;
                                      const allIps = app.ips && app.ips.length > 0 ? app.ips : ['10.2.255.254'];
                                      const ip = allIps[0];
                                      const savedUser = getSavedSshUsername(app.name);
                                      setSshUser(savedUser);
                                      setSshTunnelConfig({ ip, allIps, appName: app.name });
                                    }}
                                  >
                                    {tunnelLoading === 'ssh' ? <Activity size={20} className="option-icon animate-spin" /> : <Terminal size={20} className="option-icon" />}
                                    <span className="option-label">Launch SSH</span>
                                  </div>
                                  <div
                                    className={`option-btn ${tunnelLoading ? 'loading' : ''} ${sessionExpired ? 'disabled' : ''}`}
                                    onClick={() => {
                                      if (sessionExpired) {
                                        addLog('Cannot start TCP tunnel: EdgeView session has expired. Restart the session first.', 'warning');
                                        return;
                                      }
                                      if (tunnelLoading) return;
                                      const allIps = app.ips && app.ips.length > 0 ? app.ips : ['127.0.0.1'];
                                      const ip = allIps[0];
                                      setTcpTunnelConfig({ ip, allIps, appName: app.name, containers: app.containers });
                                      setTcpIpInput(ip);
                                      setTcpPortInput('80');
                                      setTcpError('');
                                    }}>
                                    <Activity size={20} className="option-icon" />
                                    <span className="option-label">TCP Tunnel</span>
                                  </div>
                                </div>
                              )}
                            </div>
                          ))
                        ) : (
                          // Same card as an app row, so the section keeps its shape.
                          <div className="service-item services-empty" data-testid="services-empty">
                            <Layers size={16} />
                            {isUnauthorized
                              ? 'Unavailable while the API token is expired'
                              : 'No apps found'}
                          </div>
                        )}
                        {/* Auth errors are surfaced by the persistent top banner, not here.
                            This inline message is only for live-session problems (occupied
                            sessions / device offline / other warnings). */}
                        {globalError && !isUnauthorized && (
                          <div className="error-message">
                            {globalError.includes("can't have more than 2 peers")
                              ? "All EdgeView sessions are occupied (max 2 concurrent sessions). Please reset the connection to free up a session slot."
                              : globalError.includes("no device online")
                                ? "Device is not connected to EdgeView. Real-time status and connections unavailable."
                                : `Warning: ${globalError}`}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div >
              ) : null
            )}

            {selectedNode && <ActivityLog logs={logs} />}

            {
              showDisconnectConfirm && selectedNode && (() => {
                const tunnelCount = activeTunnels.filter(t => t.nodeId === selectedNode.id).length;
                return (
                  <Modal
                    title="Disconnect EdgeView Session"
                    isOpen={showDisconnectConfirm}
                    onDismiss={() => setShowDisconnectConfirm(false)}
                    size="small"
                    footer={
                      <>
                        <Button variant="secondary" onClick={() => setShowDisconnectConfirm(false)}>
                          Cancel
                        </Button>
                        <Button variant="danger" icon={<Unplug size={14} />} onClick={handleDisconnectEdgeView}>
                          Disconnect
                        </Button>
                      </>
                    }
                  >
                    <p style={{ margin: 0, fontSize: '13px', lineHeight: 1.5 }}>
                      This ends the EdgeView session for <strong>{selectedNode.name}</strong> on the controller,
                      for everyone using this device.
                      {tunnelCount > 0 && <> It also closes {tunnelCount} open tunnel{tunnelCount === 1 ? '' : 's'}.</>}
                    </p>
                  </Modal>
                );
              })()
            }

            {
              showResetConfirm && selectedNode && (() => {
                const ownTunnels = activeTunnels.filter(t => t.nodeId === selectedNode.id && t.status !== 'failed').length;
                const inUse = sessionsKnown ? edgeViewSessions.inUse : null;
                const ours = sessionsKnown ? ourSlotCount(edgeViewSessions) : ownTunnels;
                return (
                  <Modal
                    title="Reset EdgeView"
                    isOpen={showResetConfirm}
                    onDismiss={() => setShowResetConfirm(false)}
                    size="small"
                    footer={
                      <>
                        <Button variant="secondary" onClick={() => setShowResetConfirm(false)}>
                          Cancel
                        </Button>
                        <Button
                          variant="danger"
                          icon={<RefreshCw size={14} />}
                          onClick={() => { setShowResetConfirm(false); handleResetEdgeView(); }}
                        >
                          Reset EdgeView
                        </Button>
                      </>
                    }
                  >
                    <p style={{ margin: 0, fontSize: '13px', lineHeight: 1.5 }}>
                      This restarts EdgeView on <strong>{selectedNode.name}</strong> and drops <strong>all</strong> of
                      its EdgeView sessions, including other users' sessions and the ZEDEDA web console, not just this launcher's.
                    </p>
                    <p style={{ margin: '8px 0 0', fontSize: '13px', lineHeight: 1.5 }} data-testid="reset-edgeview-counts">
                      {inUse !== null
                        ? <>{inUse} session{inUse === 1 ? '' : 's'} in use right now; {ours === 0 ? 'none' : ours} of them {ours === 1 ? 'is' : 'are'} this launcher's tunnel{ours === 1 ? '' : 's'}.</>
                        : <>This launcher has {ownTunnels} open tunnel{ownTunnels === 1 ? '' : 's'} on this device.</>}
                    </p>
                    <p style={{ margin: '8px 0 0', fontSize: '13px', lineHeight: 1.5, color: 'var(--text-secondary)' }}>
                      The launcher can't reset a single VM's session or disconnect another user's session.
                      To free only your own slots, close your tunnels instead.
                    </p>
                  </Modal>
                );
              })()
            }

            {
              tcpTunnelConfig && (
                <Modal
                  title="Start TCP Tunnel"
                  isOpen={!!tcpTunnelConfig}
                  onDismiss={() => setTcpTunnelConfig(null)}
                  size="small"
                  footer={
                    <>
                      <Button
                        variant="secondary"
                        onClick={() => setTcpTunnelConfig(null)}
                      >
                        Cancel
                      </Button>
                      <Button
                        variant="primary"
                        onClick={startCustomTunnel}
                        disabled={!tcpIpInput || !tcpPortInput || !!tunnelLoading}
                        isLoading={tunnelLoading === 'tcp'}
                      >
                        Start Tunnel
                      </Button>
                    </>
                  }
                >
                  <div className="form-group">
                    <label>Target IP</label>
                    {tcpTunnelConfig.allIps && tcpTunnelConfig.allIps.length > 1 ? (
                      <select
                        value={tcpIpInput}
                        onChange={(e) => setTcpIpInput(e.target.value)}
                        style={{
                          background: 'var(--bg-surface)',
                          color: 'var(--text-primary)',
                          border: '1px solid var(--border-subtle)',
                          borderRadius: '4px',
                          padding: '2px 6px',
                          fontSize: '13px',
                          fontFamily: 'var(--font-mono)',
                          cursor: 'pointer',
                          width: '100%'
                        }}
                      >
                        {tcpTunnelConfig.allIps.map(ip => (
                          <option key={ip} value={ip}>{ip}</option>
                        ))}
                      </select>
                    ) : tcpTunnelConfig.allIps && tcpTunnelConfig.allIps.length === 1 ? (
                      <span className="data-value-code">{tcpIpInput}</span>
                    ) : (
                      <input
                        type="text"
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        value={tcpIpInput}
                        onChange={(e) => setTcpIpInput(e.target.value)}
                        placeholder="192.168.1.10"
                      />
                    )}
                  </div>

                  <div className="form-group">
                    <label>Target Port</label>
                    {(() => {
                      const exposedPorts = tcpTunnelConfig ? (tcpTunnelConfig.containers || []).flatMap(c =>
                        (c.portMaps || [])
                          .filter(pm => pm.publicPort > 0)
                          .map(pm => ({ ...pm, containerName: c.containerName }))
                      ) : [];
                      return (
                        <PortComboBox
                          value={tcpPortInput}
                          onChange={setTcpPortInput}
                          exposedPorts={exposedPorts}
                          placeholder="e.g. 8080"
                          showCommonPorts={true}
                        />
                      );
                    })()}
                  </div>

                  {tcpError && (
                    <div style={{ color: 'var(--color-danger)', fontSize: '13px', marginBottom: '16px' }}>
                      {tcpError}
                    </div>
                  )}
                </Modal>
              )
            }

            {
              sshTunnelConfig && (
                <Modal
                  title="Start SSH Session"
                  isOpen={!!sshTunnelConfig}
                  onDismiss={() => {
                    setSshTunnelConfig(null);
                    setSshError(null);
                  }}
                  size="small"
                >
                  <div style={{ fontSize: '13px', marginBottom: '20px', color: 'var(--text-secondary)', textAlign: 'center', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}>
                    <span>{selectedNode?.name} •</span>
                    {sshTunnelConfig.allIps && sshTunnelConfig.allIps.length > 1 ? (
                      <select
                        value={sshTunnelConfig.ip}
                        onChange={(e) => setSshTunnelConfig(prev => ({ ...prev, ip: e.target.value }))}
                        style={{
                          background: 'var(--bg-surface)',
                          color: 'var(--text-primary)',
                          border: '1px solid var(--border-subtle)',
                          borderRadius: '4px',
                          padding: '2px 6px',
                          fontSize: '13px',
                          fontFamily: 'var(--font-mono)',
                          cursor: 'pointer'
                        }}
                      >
                        {sshTunnelConfig.allIps.map(ip => (
                          <option key={ip} value={ip}>{ip}</option>
                        ))}
                      </select>
                    ) : (
                      <span className="data-value-code">{sshTunnelConfig.ip}</span>
                    )}
                  </div>

                  {sshError && (
                    <div className="error-banner-inline" style={{
                      backgroundColor: 'rgba(231, 76, 60, 0.1)',
                      border: '1px solid rgba(231, 76, 60, 0.3)',
                      color: 'var(--color-danger)',
                      padding: '8px 12px',
                      borderRadius: '4px',
                      fontSize: '12px',
                      marginBottom: '16px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px'
                    }}>
                      <AlertCircle size={14} />
                      <span>{sshError}</span>
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: '12px', marginBottom: '4px' }}>
                    <div className="form-group" style={{ flex: '1 1 0' }}>
                      <label>Username</label>
                      <input
                        type="text"
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        value={sshUser}
                        onChange={(e) => setSshUser(e.target.value)}
                        placeholder="root"
                      />
                    </div>
                    <div className="form-group" style={{ flex: '1 1 0', minWidth: 0, overflow: 'hidden' }}>
                      <label>Port</label>
                      <PortComboBox
                        value={sshPort}
                        onChange={setSshPort}
                        placeholder="22"
                        showCommonPorts={true}
                      />
                    </div>
                  </div>

                  <div className="form-group">
                    <label>Password (Optional)</label>
                    <input
                      type="password"
                      autoComplete="new-password"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      value={sshPassword}
                      onChange={(e) => setSshPassword(e.target.value)}
                      placeholder="Leave empty for interactive password prompt"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') startSshModalTunnel('builtin');
                        if (e.key === 'Escape') setSshTunnelConfig(null);
                      }}
                    />
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '20px' }}>
                    <Button
                      variant="primary"
                      onClick={() => startSshModalTunnel('builtin')}
                      isLoading={tunnelLoading === 'ssh'}
                      icon={!tunnelLoading && <Terminal size={14} />}
                      style={{ width: '100%', justifyContent: 'center' }}
                    >
                      Open Built-in Terminal
                    </Button>

                    <div style={{ display: 'flex', gap: '8px' }}>
                      <Button
                        variant="secondary"
                        onClick={() => startSshModalTunnel('native')}
                        disabled={tunnelLoading}
                        style={{ flex: 1, justifyContent: 'center' }}
                        icon={<ExternalLink size={14} />}
                      >
                        Native Terminal
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() => startSshModalTunnel('tunnel-only')}
                        disabled={tunnelLoading}
                        style={{ flex: 1, justifyContent: 'center' }}
                        icon={<Activity size={14} />}
                      >
                        Tunnel Only
                      </Button>
                    </div>
                  </div>
                </Modal>
              )
            }

            {
              !selectedNode && (
                <div className={`results-list${listStale ? ' stale' : ''}`} key={config.activeCluster || 'default'}>
                  {loading && !cacheLoaded && <DeviceListSkeleton count={6} />}
                  {!(loading && !cacheLoaded) && listStale && (
                    <div className="stale-note" role="status" data-testid="stale-list-note">
                      <AlertTriangle size={13} />
                      <span>
                        {authError
                          ? <>Cached list{listAge && <>, updated {listAge}</>}. The API token was rejected, so device status isn&apos;t current.</>
                          : <>Cached list{listAge && <>, updated {listAge}</>}. It couldn&apos;t be refreshed, so device status may not be current.</>}
                      </span>
                      {authError && (
                        <button className="link-button" onClick={openTokenSettings}>Update Token</button>
                      )}
                    </div>
                  )}
                  {!(loading && !cacheLoaded) && displayNodes.length === 0 && cacheLoaded && query && (
                    <div className="empty-state">No results found</div>
                  )}
                  {!(loading && !cacheLoaded) && displayNodes.length === 0 && cacheLoaded && !query && (
                    <div className="empty-state">No devices</div>
                  )}
                  {!(loading && !cacheLoaded) && recentNodes.length > 0 && (
                    <div className="section-header">Recent Devices</div>
                  )}
                  {!(loading && !cacheLoaded) && recentNodes.map((node, index) => (
                    <div
                      key={node.id}
                      className={`result-item ${index === selectedIndex ? 'selected' : ''}`}
                      onClick={() => handleConnect(node)}
                    >
                      <div className="node-icon">
                        <Server size={16} />
                      </div>
                      <div className="node-info">
                        <div className="node-name">
                          {node.name}
                          <span className="node-project" title={node.project}>
                            {' '}• {projects[node.project] || node.project}
                          </span>
                        </div>
                      </div>
                      <div className="node-status" title={listStale ? 'Last known status' : undefined}>
                        <span className={`status-dot ${statusClass(node.status)}`}></span>
                        {formatStatus(node.status)}
                      </div>
                      <div className="node-trailing">
                        {/* Always rendered (just hidden) so the status column doesn't shift on the selected row. */}
                        <span className="shortcut" title="Press Enter to open" style={{ visibility: index === selectedIndex ? 'visible' : 'hidden' }}>↵</span>
                        <ChevronRight size={16} className="node-chevron" />
                      </div>
                    </div>
                  ))}
                  {!(loading && !cacheLoaded) && (recentNodes.length > 0 && otherNodes.length > 0) && (
                    <div className="section-header">All Devices</div>
                  )}
                  {!(loading && !cacheLoaded) && otherNodes.map((node, index) => {
                    const globalIndex = index + recentNodes.length;
                    return (
                      <div
                        key={node.id}
                        className={`result-item ${globalIndex === selectedIndex ? 'selected' : ''}`}
                        onClick={() => handleConnect(node)}
                      >
                        <div className="node-icon">
                          <Server size={16} />
                        </div>
                        <div className="node-info">
                          <div className="node-name">
                            {node.name}
                            <span className="node-project" title={node.project}>
                              {' '}• {projects[node.project] || node.project}
                            </span>
                          </div>
                        </div>
                        <div className="node-status" title={listStale ? 'Last known status' : undefined}>
                          <span className={`status-dot ${statusClass(node.status)}`}></span>
                          {formatStatus(node.status)}
                        </div>
                        <div className="node-trailing">
                          {/* Always rendered (just hidden) so the status column doesn't shift on the selected row. */}
                          <span className="shortcut" title="Press Enter to open" style={{ visibility: globalIndex === selectedIndex ? 'visible' : 'hidden' }}>↵</span>
                          <ChevronRight size={16} className="node-chevron" />
                        </div>
                      </div>
                    )
                  })}
                </div>
              )
            }
          </div >
        )}
        <div className="status-bar">
          {activeTunnels.filter(t => t.status !== 'failed').length > 0 && (
            <div className="status-item center">
              <Tooltip text="Shows all tunnels currently open across all connected devices" position="top" simple={true}>
                <button
                  className="link-button"
                  onClick={() => setShowGlobalTunnels(prev => !prev)}
                >
                  {showGlobalTunnels ? 'Hide All Tunnels' : 'All Tunnels'}
                </button>
              </Tooltip>
            </div>
          )}
          <div className="status-item right">
            <span>{showSettings ? "Configuration" : selectedNode ? "Device Details" : `${nodes.length} results${listStale ? ' (cached)' : ''}`}</span>
          </div>
        </div>
      </div >
    </div >
  );
}

const TUNNEL_SLOT_HINT = 'EdgeView session slot this tunnel holds, and the viewers, terminals or SSH clients attached to it. The tunnel keeps its slot even with no client connected; stop it to free the slot.';

export function ActivityLog({ logs }) {
  const logContentRef = useRef(null);
  const [autoScroll, setAutoScroll] = useState(true);

  useEffect(() => {
    if (autoScroll && logContentRef.current) {
      logContentRef.current.scrollTop = logContentRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  const handleScroll = () => {
    if (!logContentRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = logContentRef.current;

    // If user scrolls up, disable auto-scroll
    // Tolerance of 10px
    if (scrollHeight - scrollTop - clientHeight > 10) {
      setAutoScroll(false);
    } else {
      // If user scrolls to bottom, re-enable auto-scroll
      setAutoScroll(true);
    }
  };

  return (
    <div className="activity-log-section">
      <div className="section-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span>Activity Log</span>
        {!autoScroll && (
          <button
            className="link-button"
            style={{ fontSize: '11px' }}
            onClick={() => setAutoScroll(true)}
          >
            Resume Auto-scroll
          </button>
        )}
      </div>
      <div className="activity-log">
        <div
          className="log-content"
          ref={logContentRef}
          onScroll={handleScroll}
          onClick={() => setAutoScroll(false)}
        >
          {logs.length === 0 ? (
            <div className="log-entry muted">No activity recorded</div>
          ) : (
            logs.map((log, i) => (
              <div key={i} className={`log-entry ${log.type}`}>
                <span className="log-time">[{log.timestamp}]</span>
                <span className="log-message">{log.message}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export default App;