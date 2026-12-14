package session

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/md5"
	"crypto/sha256"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"edgeViewLauncher/internal/zededa"

	"github.com/gorilla/websocket"
)

// CachedSession stores an active session configuration.
// TunnelID, when non-empty, links Port to the proxy tunnel that opened it
// so the cache can be invalidated when that tunnel dies.
type CachedSession struct {
	Config    *zededa.SessionConfig
	Port      int
	TunnelID  string
	ExpiresAt time.Time
}

// Tunnel represents an active persistent tunnel
// Status is a simple lifecycle indicator ("active", "failed", etc.).
// Error holds the last error message when Status == "failed".
type Tunnel struct {
	ID         string
	NodeID     string
	TargetIP   string
	TargetPort int
	LocalPort  int
	Type       string // "SSH", "VNC", "TCP"
	// Protocol is the proxy protocol the tunnel was started with ("ssh",
	// "vnc", "vnc-tcp", "tcp"). Type can't tell vnc (WebSocket, built-in
	// viewer) from vnc-tcp (raw TCP, external viewer); reuse matches on it
	// (see ReuseTunnel).
	Protocol  string
	CreatedAt time.Time
	Cancel    context.CancelFunc
	Status    string
	Error     string

	// Shared WebSocket connection for all TCP clients (reference client architecture)
	wsConn *websocket.Conn
	wsMu   sync.Mutex // Protects wsConn writes (and wsClosed)
	// wsClosed is set (under wsMu) once closeTunnelWS has shut the dispatcher
	// websocket down, so the close frame is sent only once and a reconnect
	// never installs a fresh websocket on a closed tunnel.
	wsClosed bool
	// instID is the EdgeView instance slot the tunnel's websocket holds (the
	// one its probe won, then whichever slot a reconnect lands on).
	instID atomic.Int32
	// token is the EdgeView JWT the tunnel's slot was won under; set at
	// creation and never changed. A tunnel from an older (re-minted) token
	// never claims a slot of the current one (see slotHolders).
	token string
	// Lifecycle: attached local clients and the auto-close / idle-timeout
	// schedule; see lifecycle.go. Lock order is tunnelMu → lifeMu.
	lifeMu    sync.Mutex
	life      tunnelLife
	clientIP  string // Client endpoint IP from EdgeView
	config    *zededa.SessionConfig
	channels  map[uint16]chan []byte // ChanNum -> channel for incoming data
	channelMu sync.RWMutex
	nextChan  uint32 // Atomic counter for channel allocation

	// Stats (Atomic)
	bytesSent     int64
	bytesReceived int64
	lastActivity  int64 // Unix nano

	// Recovery events surface tunnel-level interruptions to the UI so the
	// frontend can show a clear activity-log message (and drive in-app
	// terminal auto-recovery). Set when an in-flight client SSH session
	// gets unrecoverably severed by a tunnel WS reconnect. Read by the
	// /api/tunnels JSON handler.
	recoveryMu   sync.Mutex
	lastRecovery *RecoveryEvent
}

// RecoveryEvent records a tunnel-level event that interrupted an in-flight
// client session (e.g. our WS to the dispatcher dropped, we reconnected,
// and the device opened a fresh local TCP that broke the encrypted SSH
// stream). The frontend uses this to decide what to log and whether to
// attempt auto-recovery.
type RecoveryEvent struct {
	At     time.Time `json:"At"`
	Reason string    `json:"Reason"`           // machine-readable: "ws_reconnect_session_killed"
	Detail string    `json:"Detail,omitempty"` // human-readable hint
}

type Manager struct {
	sessions        map[string]*CachedSession         // key is nodeID
	tunnels         map[string]*Tunnel                // key is tunnel ID
	collectJobs     map[string]*CollectInfoJob        // key is job ID
	composeDiagJobs map[string]*ComposeDiagnosticsJob // key is job ID
	mu              sync.RWMutex
	tunnelMu        sync.RWMutex
	collectMu       sync.RWMutex
	composeDiagMu   sync.RWMutex

	// tryAttemptOverride lets tests substitute tryProxyAttempt without
	// opening a real WebSocket. Production code leaves this nil.
	tryAttemptOverride func(ctx context.Context, config *zededa.SessionConfig, target string, instID int) (*websocket.Conn, string, error)
	// maxRoundsOverride caps StartProxyMulti's retry rounds (0 = default 5).
	maxRoundsOverride int
	// roundBackoffOverride replaces the default exponential backoff between
	// StartProxyMulti rounds (nil = default 1<<round seconds).
	roundBackoffOverride func(round int) time.Duration
	// reconnectDelayOverride replaces attemptTunnelReconnect's base delay
	// between attempts (0 = default 2s).
	reconnectDelayOverride time.Duration
	// hashForms remembers whether each token's device registered the full or
	// truncated token hash with the dispatcher (see tokenhash.go).
	hashForms hashFormCache
	// probeClient sends dispatcher probes; nil uses defaultProbeClient.
	probeClient *http.Client

	// Tunnel lifecycle timings (see lifecycle.go). The overrides replace the
	// auto-close grace / never-connected window when > 0 (tests); idleTimeout
	// is the idle timeout in nanoseconds (0 = never), DefaultIdleTimeout
	// unless a test changes it.
	autoCloseGraceOverride atomic.Int64
	neverConnectedOverride atomic.Int64
	idleTimeout            atomic.Int64
}

func NewManager() *Manager {
	m := &Manager{
		sessions:        make(map[string]*CachedSession),
		tunnels:         make(map[string]*Tunnel),
		collectJobs:     make(map[string]*CollectInfoJob),
		composeDiagJobs: make(map[string]*ComposeDiagnosticsJob),
	}
	m.idleTimeout.Store(int64(DefaultIdleTimeout))
	return m
}

// GetCachedSession retrieves a cached session if it exists and is valid
func (m *Manager) GetCachedSession(nodeID string) (*CachedSession, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	session, exists := m.sessions[nodeID]
	if !exists {
		return nil, false
	}

	// Check if session has expired
	if time.Now().After(session.ExpiresAt) {
		return nil, false
	}

	return session, true
}

// AlignCachedSession reconciles a cached session with the controller's live
// session under m.mu, so it can't race the tunnel-teardown path that mutates
// Port/TunnelID on the same entry, nor overwrite a concurrent store. If the
// controller's token differs from the cached one the session was re-minted
// (e.g. after an EdgeView config change) and the stale entry is dropped,
// returning false. Otherwise only ExpiresAt is updated. A missing entry is
// left alone and reported as kept.
func (m *Manager) AlignCachedSession(nodeID, token string, expiresAt time.Time) bool {
	m.mu.Lock()
	defer m.mu.Unlock()

	s, ok := m.sessions[nodeID]
	if !ok {
		return true
	}
	if s.Config != nil && s.Config.Token != "" && s.Config.Token != token {
		delete(m.sessions, nodeID)
		fmt.Printf("DEBUG: Dropped cached session for %s: controller re-minted the EdgeView token\n", nodeID)
		return false
	}
	s.ExpiresAt = expiresAt.Round(0)
	return true
}

// InvalidateSession removes a session from the cache
func (m *Manager) InvalidateSession(nodeID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.sessions, nodeID)
	fmt.Printf("DEBUG: Invalidated cached session for %s\n", nodeID)
}

// StoreCachedSession stores a session configuration. tunnelID links the cached
// Port to its proxy tunnel; pass "" when caching only the session config
// (port=0) without an open proxy.
func (m *Manager) StoreCachedSession(nodeID string, config *zededa.SessionConfig, port int, tunnelID string, expiresAt time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.sessions[nodeID] = &CachedSession{
		Config: config,
		Port:   port,
		// Round(0) strips the monotonic clock reading so expiry is judged by
		// wall-clock time. On macOS the monotonic clock pauses while the
		// machine sleeps, so a monotonic comparison treats a session minted
		// before an overnight sleep as still valid long after its wall-clock
		// deadline — while the frontend (which only sees the formatted
		// wall-clock timestamp) correctly shows it expired. Pinning expiry to
		// wall clock keeps both sides in agreement across sleep/wake.
		TunnelID:  tunnelID,
		ExpiresAt: expiresAt.Round(0),
	}
}

// clearCachedPortForTunnel zeroes Port/TunnelID of any cached session whose
// proxy tunnel just died. Config + ExpiresAt are preserved so callers can
// start a fresh proxy without re-handshaking with EdgeView.
//
// Caller must NOT hold m.tunnelMu when invoking this (it acquires m.mu);
// CloseTunnel and FailTunnel release m.tunnelMu before calling.
func (m *Manager) clearCachedPortForTunnel(tunnelID string) {
	if tunnelID == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.sessions {
		if s.TunnelID == tunnelID {
			s.Port = 0
			s.TunnelID = ""
		}
	}
}

// Stats helpers
func (t *Tunnel) AddBytesSent(n int) {
	if n > 0 {
		atomic.AddInt64(&t.bytesSent, int64(n))
		atomic.StoreInt64(&t.lastActivity, time.Now().UnixNano())
	}
}

func (t *Tunnel) AddBytesReceived(n int) {
	if n > 0 {
		atomic.AddInt64(&t.bytesReceived, int64(n))
		atomic.StoreInt64(&t.lastActivity, time.Now().UnixNano())
	}
}

func (t *Tunnel) GetStats() (sent, received int64, lastActivity time.Time) {
	sent = atomic.LoadInt64(&t.bytesSent)
	received = atomic.LoadInt64(&t.bytesReceived)
	nano := atomic.LoadInt64(&t.lastActivity)
	if nano > 0 {
		lastActivity = time.Unix(0, nano)
	}
	return
}

// RecordRecovery stamps a tunnel-level recovery event so the frontend
// (which polls /api/tunnels) can surface a clear activity-log message
// and trigger in-app terminal auto-recovery.
func (t *Tunnel) RecordRecovery(reason, detail string) {
	t.recoveryMu.Lock()
	t.lastRecovery = &RecoveryEvent{At: time.Now(), Reason: reason, Detail: detail}
	t.recoveryMu.Unlock()
}

// GetLastRecovery returns a copy of the most recent recovery event, or nil
// if none has occurred.
func (t *Tunnel) GetLastRecovery() *RecoveryEvent {
	t.recoveryMu.Lock()
	defer t.recoveryMu.Unlock()
	if t.lastRecovery == nil {
		return nil
	}
	cp := *t.lastRecovery
	return &cp
}

// IsEncrypted returns whether the tunnel is using encryption
func (t *Tunnel) IsEncrypted() bool {
	if t.config == nil {
		return false
	}
	return t.config.Enc
}

// InstID returns the EdgeView instance slot the tunnel's websocket holds.
func (t *Tunnel) InstID() int {
	return int(t.instID.Load())
}

// setInstID records the instance slot the tunnel's websocket won.
func (t *Tunnel) setInstID(inst int) {
	t.instID.Store(int32(inst))
}

// TargetHostPort splits the tunnel's "host:port" TargetIP (IPv6 hosts are
// not bracketed); TargetPort, when set, overrides the parsed port.
func (t *Tunnel) TargetHostPort() (string, int) {
	host, port := t.TargetIP, 0
	if i := strings.LastIndex(t.TargetIP, ":"); i >= 0 {
		if p, err := strconv.Atoi(t.TargetIP[i+1:]); err == nil {
			host, port = t.TargetIP[:i], p
		}
	}
	if t.TargetPort > 0 {
		port = t.TargetPort
	}
	return host, port
}

// closeTunnelWS sends a close frame on the tunnel's dispatcher websocket and
// closes it, releasing the EdgeView instance slot it holds right away rather
// than when the next inbound frame (or an LB idle timeout) unblocks the
// reader. Safe to call more than once and from any goroutine: the first call
// does the work. It takes wsMu, so a reconnect in progress finishes (it
// watches the tunnel context, so it gives up promptly) before the close.
func (m *Manager) closeTunnelWS(tunnel *Tunnel) {
	tunnel.wsMu.Lock()
	defer tunnel.wsMu.Unlock()
	if tunnel.wsClosed {
		return
	}
	tunnel.wsClosed = true
	if tunnel.wsConn == nil {
		return
	}
	var key string
	var enc bool
	if tunnel.config != nil {
		key, enc = tunnel.config.Key, tunnel.config.Enc
	}
	fmt.Printf("TUNNEL[%s] Sending tcpDone and WebSocket close frame for graceful shutdown\n", tunnel.ID)
	closeWithTCPDone(tunnel.wsConn, key, enc, "client closing tunnel")
}

// tcpDoneMessage ends the device's TCP proxy session. EVE's edgeview server
// keeps its TCP server for a slot running until a client text message arrives
// (or 30 min idle): the dispatcher never tells the device that its client
// left. Without it the next client on that slot has its tcp/<target> command
// swallowed tearing the stale server down, and waits out the setup timeout.
// EVE's and zedcloud's own clients send it before leaving (tcpClientSendDone).
const tcpDoneMessage = "+++tcpDone+++"

// closeWithTCPDone gracefully ends a websocket whose tcp/<target> command the
// device accepted: tcpDone for the device, then a close frame so the
// dispatcher frees the slot at once, then the forceful close. The caller must
// hold whatever serialises writes on conn.
func closeWithTCPDone(conn *websocket.Conn, key string, enc bool, reason string) {
	conn.SetWriteDeadline(time.Now().Add(time.Second))
	if key != "" {
		_ = sendWrappedMessage(conn, []byte(tcpDoneMessage), key, websocket.TextMessage, enc)
	}
	closeMsg := websocket.FormatCloseMessage(websocket.CloseNormalClosure, reason)
	conn.WriteControl(websocket.CloseMessage, closeMsg, time.Now().Add(time.Second))
	// Give the dispatcher time to process the close frame before the
	// forceful close.
	time.Sleep(100 * time.Millisecond)
	conn.Close()
}

// RegisterTunnel stores a new tunnel in the registry and starts its
// lifecycle tracking (auto-close / idle timeout; see lifecycle.go).
func (m *Manager) RegisterTunnel(tunnel *Tunnel) {
	m.tunnelMu.Lock()
	m.tunnels[tunnel.ID] = tunnel
	m.tunnelMu.Unlock()
	m.armLifecycle(tunnel)
}

// FailTunnel marks an existing tunnel as failed and records the error message.
// The matching cached session (if any) has its Port/TunnelID cleared so a
// future ConnectToNode for the same node creates a fresh proxy. The tunnel's
// context is also cancelled so its keepalive and accept-loop goroutines exit
// promptly — without this, a tunnel whose reconnect attempts exhausted would
// leave goroutines spamming "wsConn is nil (reconnecting?)" forever.
func (m *Manager) FailTunnel(tunnelID string, err error) {
	m.tunnelMu.Lock()
	var cancel context.CancelFunc
	tunnel, exists := m.tunnels[tunnelID]
	if exists {
		tunnel.Status = "failed"
		if err != nil {
			tunnel.Error = err.Error()
		} else {
			tunnel.Error = ""
		}
		cancel = tunnel.Cancel
	}
	m.tunnelMu.Unlock()

	if cancel != nil {
		cancel()
	}
	// A failed tunnel stays listed for the UI but no longer holds a slot:
	// stop its auto-close / idle-timeout timer.
	if exists {
		m.disarmLifecycle(tunnel)
	}

	m.clearCachedPortForTunnel(tunnelID)
}

// closeUnlessFailed removes a tunnel whose accept loop ended, except a
// failed one: FailTunnel leaves those listed (Status "failed") so the UI can
// report the failure.
func (m *Manager) closeUnlessFailed(tunnelID string) {
	m.tunnelMu.RLock()
	t, ok := m.tunnels[tunnelID]
	failed := ok && t.Status == "failed"
	m.tunnelMu.RUnlock()
	if ok && !failed {
		m.CloseTunnel(tunnelID)
	}
}

// GetTunnel retrieves a tunnel by ID
func (m *Manager) GetTunnel(tunnelID string) (*Tunnel, bool) {
	m.tunnelMu.RLock()
	defer m.tunnelMu.RUnlock()
	tunnel, exists := m.tunnels[tunnelID]
	return tunnel, exists
}

// CloseTunnel cancels a tunnel's context and removes it from the registry.
// The matching cached session (if any) has its Port/TunnelID cleared so a
// future ConnectToNode for the same node creates a fresh proxy.
func (m *Manager) CloseTunnel(tunnelID string) error {
	m.tunnelMu.Lock()
	tunnel, exists := m.tunnels[tunnelID]
	if !exists {
		m.tunnelMu.Unlock()
		return fmt.Errorf("tunnel %s not found", tunnelID)
	}

	// Cancel the context to stop the tunnel listener
	if tunnel.Cancel != nil {
		tunnel.Cancel()
	}

	localPort := tunnel.LocalPort
	delete(m.tunnels, tunnelID)
	m.tunnelMu.Unlock()

	m.disarmLifecycle(tunnel)
	m.clearCachedPortForTunnel(tunnelID)
	fmt.Printf("DEBUG: Closed tunnel %s (localhost:%d)\n", tunnelID, localPort)
	return nil
}

// ListTunnels returns all active tunnels for a given node
func (m *Manager) ListTunnels(nodeID string) []*Tunnel {
	m.tunnelMu.RLock()
	defer m.tunnelMu.RUnlock()

	var tunnels []*Tunnel
	for _, tunnel := range m.tunnels {
		if tunnel.NodeID == nodeID {
			tunnels = append(tunnels, tunnel)
		}
	}
	return tunnels
}

// GetAllTunnels returns all active tunnels
func (m *Manager) GetAllTunnels() []*Tunnel {
	m.tunnelMu.RLock()
	defer m.tunnelMu.RUnlock()

	tunnels := make([]*Tunnel, 0, len(m.tunnels))
	for _, tunnel := range m.tunnels {
		tunnels = append(tunnels, tunnel)
	}
	return tunnels
}

const (
	edgeViewVersion = "0.8.4"
	clientIPMsg     = "YourEndPointIPAddr:"
)

var (
	// ErrNoDeviceOnline is returned when EdgeView reports that the
	// device is not currently connected ("no device online").
	ErrNoDeviceOnline = errors.New("device is not connected to EdgeView (no device online)")

	// ErrBusyInstance is returned when EdgeView reports that the
	// instance limit has been reached ("can't have more than 2 peers").
	ErrBusyInstance = errors.New("device instance limit reached (can't have more than 2 peers)")

	// ErrExternalPolicyDenied is returned when the device rejects the
	// connection because the External Connection Policy is disabled.
	ErrExternalPolicyDenied = errors.New("The target IP is not recognized as an internal EVE-OS address and the device's External Connection Policy is disabled. Enable it using the \"Enable Ext. Policy\" button in the EdgeView Session section, or in the device's EdgeView settings on ZEDEDA Cloud.")

	// ErrE2EUnsupported is returned when the device speaks the AES-GCM
	// end-to-end scheme EVE introduced in 16.6 (lf-edge/eve 8e4a9c2ca). Its
	// key is derived from a secret each side generates on its own and never
	// exchanges, so no client can decrypt it (acknowledged upstream in
	// lf-edge/eve#5573). Pre-16.6 EVE, incl. the 14.5/16.0 LTS lines, uses
	// the AES-CFB scheme implemented by sendWrappedMessage/unwrapMessage.
	ErrE2EUnsupported = errors.New("This device runs EVE 16.6 or newer with EdgeView end-to-end encryption on. That EVE encryption scheme never shares its session key with clients (an open upstream issue, lf-edge/eve#5573), so no EdgeView client can connect while it is on. Turn off \"Encrypt Session\" in the project's EdgeView policy on ZEDEDA Cloud to connect over TLS.")
)

// isFatalTunnelErr reports errors that no retry, instance rotation or other
// candidate IP can fix: the remaining attempts are abandoned.
func isFatalTunnelErr(err error) bool {
	return errors.Is(err, ErrExternalPolicyDenied) || errors.Is(err, ErrE2EUnsupported)
}

// envelopeMsg matches original EdgeView crypto.go:30-33
type envelopeMsg struct {
	Message    []byte   `json:"message"`
	Sha256Hash [32]byte `json:"sha256Hash"` // MUST be array, not slice!
	// IV and Cipher are only set by EVE 16.6+ in its AES-GCM scheme; they
	// are parsed to recognise it (see ErrE2EUnsupported) and never sent.
	IV     []byte `json:"iv,omitempty"`
	Cipher string `json:"cipher,omitempty"`
}

// e2eUpgradeNotice is the start of the plain-text reply EVE 16.6+ sends when
// it receives a message encrypted with the pre-16.6 scheme ("Edgeview
// encrypted message missing or invalid IV. Need Edgeview Client version
// 0.8.8 or higher").
const e2eUpgradeNotice = "Edgeview encrypted message"

// tcpData matches original EdgeView tcp.go:29-34
type tcpData struct {
	Version   uint16 `json:"version"`
	MappingID uint16 `json:"mappingId"`
	ChanNum   uint16 `json:"chanNum"`
	Data      []byte `json:"data"`
}

type cmdOpt struct {
	Version      string `json:"version"`
	ClientEPAddr string `json:"clientEPAddr"`
	Network      string `json:"network"`
	System       string `json:"system"`
	Pubsub       string `json:"pubsub"`
	Logopt       string `json:"logopt"`
	Timerange    string `json:"timerange"`
	IsJSON       bool   `json:"isJSON"`
	Extraline    int    `json:"extraline"`
	Logtype      string `json:"logtype"`
}

// rotateInst returns the instance slot offset steps after inst. In
// multi-instance mode the device registers slots 1..maxInst (never 0), so
// rotation wraps within that range; plain "% maxInst" would visit slot 0,
// which never answers, and skip slot maxInst. Single-instance mode has only
// slot 0.
func rotateInst(inst, offset, maxInst int) int {
	if maxInst <= 1 {
		return 0
	}
	return ((inst-1+offset)%maxInst+maxInst)%maxInst + 1
}

// nextSlot returns the instance slot after inst in ids (see slotIDs),
// wrapping around; used to move a reconnect off a busy slot.
func nextSlot(ids []int, inst int) int {
	for i, id := range ids {
		if id == inst {
			return ids[(i+1)%len(ids)]
		}
	}
	return ids[0]
}

// initialInstIDFor picks the InstID to start probing with based on MaxInst.
// MaxInst==1 forces InstID 0; MaxInst>1 starts at 1 (matches reference client);
// otherwise defaults to 0.
func initialInstIDFor(config *zededa.SessionConfig) int {
	if config.MaxInst == 1 {
		return 0
	}
	if config.MaxInst > 1 {
		return 1
	}
	return 0
}

// createLocalListener opens a TCP listener on 127.0.0.1, preferring 9001-9010
// for predictable ports during development, falling back to an ephemeral port.
func createLocalListener() (net.Listener, error) {
	for port := 9001; port <= 9010; port++ {
		l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err == nil {
			return l, nil
		}
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("failed to start local listener: %w", err)
	}
	return l, nil
}

// callTryAttempt routes a probe to the test override (if installed) or to
// the real tryProxyAttempt.
func (m *Manager) callTryAttempt(ctx context.Context, config *zededa.SessionConfig, target string, instID int) (*websocket.Conn, string, error) {
	if m.tryAttemptOverride != nil {
		return m.tryAttemptOverride(ctx, config, target, instID)
	}
	return m.tryProxyAttempt(ctx, config, target, instID)
}

// tryProxyAttempt does ONE EdgeView probe: opens a WebSocket with the given
// InstID, sends the tcp/<target> command, and waits for +++tcpSetupOK+++.
// On success returns the live wsConn (caller owns it); on failure the wsConn
// has been closed and the underlying setup error (including sentinels like
// ErrNoDeviceOnline / ErrExternalPolicyDenied / ErrBusyInstance) is returned.
// The caller's config is not mutated — InstID is applied to a local copy.
func (m *Manager) tryProxyAttempt(ctx context.Context, config *zededa.SessionConfig, target string, instID int) (*websocket.Conn, string, error) {
	cfg := *config
	cfg.InstID = instID
	label := fmt.Sprintf("%s/i%d", target, instID)
	t0 := time.Now()
	debugf(label, "probe start")

	wsConn, clientIP, err := m.connectToEdgeView(ctx, &cfg, label)
	if err != nil {
		debugf(label, "connect failed after %v: %v", time.Since(t0), err)
		return nil, "", err
	}
	debugf(label, "ws connected (%v)", time.Since(t0))

	// If the caller has cancelled (e.g. another parallel probe already won),
	// drop the connection before sending the tcp command.
	if ctx.Err() != nil {
		wsConn.Close()
		return nil, "", ctx.Err()
	}

	query := cmdOpt{
		Version:      edgeViewVersion,
		ClientEPAddr: clientIP,
		Network:      "tcp/" + target,
		IsJSON:       false,
	}
	queryBytes, _ := json.Marshal(query)

	if err := sendWrappedMessage(wsConn, queryBytes, cfg.Key, websocket.TextMessage, cfg.Enc); err != nil {
		wsConn.Close()
		return nil, "", fmt.Errorf("failed to send tcp command: %w", err)
	}

	if err := m.waitForTcpSetupOK(ctx, wsConn, cfg.Key, 30*time.Second, cfg.Enc, label); err != nil {
		debugf(label, "tcpSetupOK failed after %v: %v", time.Since(t0), err)
		wsConn.Close()
		return nil, "", err
	}
	debugf(label, "tcpSetupOK received (%v total)", time.Since(t0))

	return wsConn, clientIP, nil
}

// finalizeTunnel takes a successfully-established wsConn and wires up the
// tunnel: registration, keepalive, accept loop, and (for in-app VNC) the
// WebSocket-upgrade HTTP server. It owns `listener` from this point on.
// instID is the instance slot wsConn won; it is recorded on the tunnel so a
// reconnect redials that slot rather than the shared config's InstID.
func (m *Manager) finalizeTunnel(listener net.Listener, wsConn *websocket.Conn, config *zededa.SessionConfig, nodeID, target, protocol, clientIP string, instID int) (int, string, error) {
	localPort := listener.Addr().(*net.TCPAddr).Port

	tunnelID := fmt.Sprintf("tunnel-%d", time.Now().UnixNano())
	tunnelCtx, cancel := context.WithCancel(context.Background())

	tunnel := &Tunnel{
		ID:        tunnelID,
		NodeID:    nodeID,
		TargetIP:  target,
		LocalPort: localPort,
		Type:      strings.ToUpper(protocol),
		Protocol:  strings.ToLower(protocol),
		CreatedAt: time.Now(),
		Cancel:    cancel,
		Status:    "active",
		Error:     "",
		wsConn:    wsConn,
		clientIP:  clientIP,
		config:    config,
		channels:  make(map[uint16]chan []byte),
		nextChan:  0,
	}
	if config != nil {
		tunnel.token = config.Token
	}
	// vnc-tcp routes through the TCP accept loop but needs the VNC init
	// packet. Set before registering: ReuseTunnel reads it.
	if protocol == "vnc-tcp" {
		tunnel.Type = "VNC"
	}
	tunnel.setInstID(instID)
	infof(tunnelID, "tunnel to %s holds EdgeView instance slot %d", target, instID)

	m.RegisterTunnel(tunnel)

	// Send an immediate keepalive to prevent the dispatcher/LB from timing out
	// the idle WebSocket before the first TCP client connects (which may take
	// several seconds as the frontend creates and loads the terminal window).
	keepaliveData := tcpData{Version: 0, MappingID: 1, ChanNum: 0, Data: []byte{}}
	kaBytes, _ := json.Marshal(keepaliveData)
	if err := sendWrappedMessage(wsConn, kaBytes, config.Key, websocket.BinaryMessage, config.Enc); err != nil {
		fmt.Printf("TUNNEL[%s] Initial keepalive failed: %v\n", tunnel.ID, err)
	}

	go m.tunnelWSReader(tunnelCtx, tunnel)
	go m.tunnelKeepAlive(tunnelCtx, tunnel)

	if protocol == "vnc" {
		server := &http.Server{
			Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upgrader := websocket.Upgrader{
					CheckOrigin: func(r *http.Request) bool { return true },
				}
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				m.handleWSClient(tunnelCtx, conn, tunnel)
			}),
		}

		go func() {
			defer m.CloseTunnel(tunnel.ID)
			if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
				fmt.Printf("TUNNEL[%s] VNC server Error: %v\n", tunnel.ID, err)
			}
		}()

		go func() {
			<-tunnelCtx.Done()
			server.Close()
		}()
	} else {
		go m.tunnelAcceptLoop(tunnelCtx, listener, tunnel)
	}

	return localPort, tunnelID, nil
}

// StartProxy starts a local TCP listener that proxies to the EdgeView WebSocket.
// This implementation matches the reference EdgeView client architecture:
// 1. Establish ONE WebSocket connection upfront
// 2. Send the tcp command and wait for +++tcpSetupOK+++
// 3. Start accepting TCP clients that multiplex over the shared WebSocket
// Returns the local port number and tunnel ID.
func (m *Manager) StartProxy(ctx context.Context, config *zededa.SessionConfig, nodeID string, target string, protocol string, onProgress func(string)) (int, string, error) {
	reportProgress := func(msg string) {
		if onProgress != nil {
			onProgress(msg)
		}
	}

	initialInstID := initialInstIDFor(config)
	if config.MaxInst == 1 {
		fmt.Printf("DEBUG: Device supports single instance only (MaxInst=1), using InstID=0\n")
	} else if config.MaxInst > 1 {
		fmt.Printf("DEBUG: Device supports %d instances (MaxInst=%d), starting with InstID=1\n", config.MaxInst, config.MaxInst)
	} else {
		fmt.Printf("DEBUG: MaxInst not set, defaulting to InstID=0\n")
	}
	// Preserve historical side-effect: caller's config sees the chosen InstID.
	config.InstID = initialInstID

	listener, err := createLocalListener()
	if err != nil {
		return 0, "", err
	}

	localPort := listener.Addr().(*net.TCPAddr).Port
	fmt.Printf("[%s] Tunnel listening on 127.0.0.1:%d for target %s (protocol: %s)\n", time.Now().Format("2006-01-02 15:04:05"), localPort, target, protocol)

	const maxRetries = 5
	var wsConn *websocket.Conn
	var clientIP string
	var lastErr error

	triedInstances := make(map[int]bool)
	currentInstID := initialInstID
	seenNoDeviceOnline := false

	for attempt := 1; attempt <= maxRetries; attempt++ {
		if ctx.Err() != nil {
			listener.Close()
			return 0, "", ctx.Err()
		}
		if attempt > 1 {
			fmt.Printf("DEBUG: Retry attempt %d/%d for tunnel setup...\n", attempt, maxRetries)
			reportProgress(fmt.Sprintf("Retrying connection (attempt %d/%d)...", attempt, maxRetries))
		} else {
			reportProgress("Connecting to EdgeView...")
		}

		triedInstances[currentInstID] = true
		fmt.Printf("DEBUG: Waiting for tcpSetupOK from device (attempt %d/%d)...\n", attempt, maxRetries)
		reportProgress(fmt.Sprintf("Waiting for device confirmation (attempt %d/%d)...", attempt, maxRetries))

		var attemptErr error
		wsConn, clientIP, attemptErr = m.tryProxyAttempt(ctx, config, target, currentInstID)
		if attemptErr == nil {
			break // Success
		}

		if errors.Is(attemptErr, context.Canceled) || errors.Is(attemptErr, context.DeadlineExceeded) {
			listener.Close()
			return 0, "", attemptErr
		}

		if isFatalTunnelErr(attemptErr) {
			fmt.Printf("DEBUG: %v — not retrying\n", attemptErr)
			listener.Close()
			return 0, "", attemptErr
		}
		if attemptErr == ErrNoDeviceOnline {
			seenNoDeviceOnline = true
			fmt.Printf("DEBUG: Device is not online (attempt %d/%d). The device may not be connected to EdgeView yet.\n", attempt, maxRetries)
			reportProgress(fmt.Sprintf("Device not online yet (attempt %d/%d)...", attempt, maxRetries))
		} else {
			fmt.Printf("DEBUG: Tunnel setup failed: %v (attempt %d/%d)\n", attemptErr, attempt, maxRetries)
		}

		lastErr = attemptErr

		// Try to find an untried instance before applying backoff
		// We do this for ANY error, not just ErrBusyInstance, because sometimes the server
		// just closes the connection without sending a specific error if the instance is busy
		if config.MaxInst > 1 {
			foundAlternative := false
			for i := 1; i < config.MaxInst; i++ {
				nextInstID := rotateInst(currentInstID, i, config.MaxInst)
				if !triedInstances[nextInstID] {
					currentInstID = nextInstID
					foundAlternative = true
					fmt.Printf("DEBUG: Switching to alternative instance %d (previous failed)...\n", currentInstID)
					reportProgress(fmt.Sprintf("Instance busy, switching to instance %d...", currentInstID))
					break
				}
			}
			if foundAlternative {
				continue // Skip the backoff wait and try immediately
			}
			fmt.Printf("DEBUG: All %d instances have been tried. Will retry with backoff.\n", config.MaxInst)
			reportProgress(fmt.Sprintf("All instances busy, retrying (attempt %d/%d)...", attempt, maxRetries))
			triedInstances = make(map[int]bool)
		}

		if attempt < maxRetries {
			// Exponential backoff: 2s, 4s, 8s, 16s
			waitTime := time.Duration(1<<uint(attempt)) * time.Second
			fmt.Printf("DEBUG: Waiting %v before next attempt...\n", waitTime)
			reportProgress(fmt.Sprintf("Waiting %ds before retry...", int(waitTime.Seconds())))
			timer := time.NewTimer(waitTime)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				listener.Close()
				return 0, "", ctx.Err()
			}
		}
	}

	if wsConn == nil {
		listener.Close()
		if seenNoDeviceOnline || lastErr == ErrNoDeviceOnline {
			return 0, "", fmt.Errorf("device is not connected to EdgeView (no device online) after %d attempts", maxRetries)
		}
		return 0, "", fmt.Errorf("failed to establish tunnel after %d attempts: %w", maxRetries, lastErr)
	}

	return m.finalizeTunnel(listener, wsConn, config, nodeID, target, protocol, clientIP, currentInstID)
}

// StartProxyMulti is the multi-IP variant of StartProxy. It probes every
// candidate IP once per round (in parallel batches sized by config.MaxInst,
// each parallel goroutine using a distinct InstID) before backing off and
// retrying. The first probe to succeed wins; siblings' WebSocket connections
// are closed in the background. Useful for SSH where the EVE-OS host is
// reachable via multiple management interfaces and any one of them will do.
//
// targetPort is the port appended to each candidate IP. protocol drives the
// listener type (same semantics as StartProxy).
func (m *Manager) StartProxyMulti(ctx context.Context, config *zededa.SessionConfig, nodeID string, candidateIPs []string, targetPort int, protocol string, onProgress func(string)) (int, string, error) {
	reportProgress := func(msg string) {
		if onProgress != nil {
			onProgress(msg)
		}
	}

	if len(candidateIPs) == 0 {
		return 0, "", fmt.Errorf("no candidate IPs provided")
	}

	initialInstID := initialInstIDFor(config)
	config.InstID = initialInstID
	parallelism := 1
	if config.MaxInst > 1 {
		parallelism = config.MaxInst
	}

	listener, err := createLocalListener()
	if err != nil {
		return 0, "", err
	}
	localPort := listener.Addr().(*net.TCPAddr).Port
	fmt.Printf("[%s] Tunnel listening on 127.0.0.1:%d for candidates %v port %d (protocol: %s)\n",
		time.Now().Format("2006-01-02 15:04:05"), localPort, candidateIPs, targetPort, protocol)

	maxRounds := 5
	if m.maxRoundsOverride > 0 {
		maxRounds = m.maxRoundsOverride
	}
	var lastErr error
	seenNoDeviceOnline := false

	startedAt := time.Now()
	for round := 1; round <= maxRounds; round++ {
		if ctx.Err() != nil {
			listener.Close()
			return 0, "", ctx.Err()
		}
		roundStart := time.Now()
		if round == 1 {
			reportProgress(fmt.Sprintf("Probing %d IP(s)...", len(candidateIPs)))
		} else {
			reportProgress(fmt.Sprintf("Re-probing %d IP(s) (round %d/%d)...", len(candidateIPs), round, maxRounds))
		}
		infof(fmt.Sprintf("round=%d", round), "starting (candidates=%v, elapsed since probe began=%v)", candidateIPs, time.Since(startedAt))

		// One round walks every candidate IP exactly once, in batches of
		// `parallelism`. Each parallel slot uses a distinct InstID so the
		// EdgeView dispatcher accepts all peers concurrently.
		for batchStart := 0; batchStart < len(candidateIPs); batchStart += parallelism {
			batchEnd := batchStart + parallelism
			if batchEnd > len(candidateIPs) {
				batchEnd = len(candidateIPs)
			}
			batch := candidateIPs[batchStart:batchEnd]

			wsConn, clientIP, winningTarget, winningInst, batchErr, fatalErr := m.raceBatch(ctx, config, batch, targetPort, initialInstID, round, reportProgress)
			if fatalErr != nil {
				listener.Close()
				return 0, "", fatalErr
			}
			if wsConn != nil {
				infof(fmt.Sprintf("round=%d", round), "WINNER %s after %v (total %v)", winningTarget, time.Since(roundStart), time.Since(startedAt))
				return m.finalizeTunnel(listener, wsConn, config, nodeID, winningTarget, protocol, clientIP, winningInst)
			}
			if batchErr == ErrNoDeviceOnline {
				seenNoDeviceOnline = true
			}
			lastErr = batchErr
		}

		if round < maxRounds {
			waitTime := time.Duration(1<<uint(round)) * time.Second
			if m.roundBackoffOverride != nil {
				waitTime = m.roundBackoffOverride(round)
			}
			infof(fmt.Sprintf("round=%d", round), "FAILED for all %d candidates after %v; backing off %v before round %d", len(candidateIPs), time.Since(roundStart), waitTime, round+1)
			reportProgress(fmt.Sprintf("Waiting %ds before retry...", int(waitTime.Seconds())))
			timer := time.NewTimer(waitTime)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				listener.Close()
				return 0, "", ctx.Err()
			}
		} else {
			infof(fmt.Sprintf("round=%d", round), "FAILED for all %d candidates after %v (final round)", len(candidateIPs), time.Since(roundStart))
		}
	}

	listener.Close()
	if seenNoDeviceOnline || lastErr == ErrNoDeviceOnline {
		return 0, "", fmt.Errorf("device is not connected to EdgeView (no device online) after %d rounds across %d IP(s)", maxRounds, len(candidateIPs))
	}
	return 0, "", fmt.Errorf("failed to establish tunnel after %d rounds across %d IP(s): %w", maxRounds, len(candidateIPs), lastErr)
}

// raceBatch runs tryProxyAttempt concurrently for each IP in `batch`, each
// using a distinct InstID. The first non-error result wins; losing
// goroutines are drained and their wsConns closed in the background.
// Returns (wsConn, clientIP, winningTarget, winningInstID, lastErr, fatalErr).
// fatalErr is set when a probe failed with an isFatalTunnelErr error —
// caller should abort all further retries.
func (m *Manager) raceBatch(ctx context.Context, config *zededa.SessionConfig, batch []string, targetPort, initialInstID, round int, reportProgress func(string)) (*websocket.Conn, string, string, int, error, error) {
	type result struct {
		wsConn   *websocket.Conn
		clientIP string
		target   string
		instID   int
		err      error
	}

	// Round-level deadline propagates to every probe via ctx.Done() in
	// waitForTcpSetupOK. Bounds the round even when individual probes are
	// silently stuck (e.g. EdgeView dispatcher dropped them).
	batchCtx, cancel := context.WithTimeout(ctx, roundDeadline)
	results := make(chan result, len(batch))

	// Single batch-level progress message — N parallel goroutines all firing
	// reportProgress would just race to overwrite the toast with a random
	// candidate. List the IPs in priority order so the user sees what's
	// being attempted (IPv4 first per sortIPv4First in the caller).
	reportProgress(fmt.Sprintf("Probing (round %d): %s", round, strings.Join(batch, ", ")))

	for slot, ip := range batch {
		target := fmt.Sprintf("%s:%d", ip, targetPort)
		instID := initialInstID
		if config.MaxInst > 1 {
			instID = rotateInst(initialInstID, slot, config.MaxInst)
		}
		go func(target string, instID int) {
			ws, ip, err := m.callTryAttempt(batchCtx, config, target, instID)
			results <- result{wsConn: ws, clientIP: ip, target: target, instID: instID, err: err}
		}(target, instID)
	}

	var lastErr, fatalErr error

	for i := 0; i < len(batch); i++ {
		r := <-results
		if r.err == nil {
			// Winner. Cancel stragglers and drain the rest in the background
			// so we return immediately — otherwise SSH establishment is gated
			// on the slowest sibling, typically an unreachable IPv6 link-local
			// whose dialer / EdgeView dispatcher takes 15–30s to give up even
			// after batchCtx is cancelled. Late-arriving successful wsConns
			// are closed here to avoid leaks.
			cancel()
			remaining := len(batch) - i - 1
			if remaining > 0 {
				go func() {
					for j := 0; j < remaining; j++ {
						sr := <-results
						if sr.err == nil && sr.wsConn != nil {
							// The device set this probe's TCP server up: end it,
							// or that slot's next client loses its first command.
							closeWithTCPDone(sr.wsConn, config.Key, config.Enc, "probe lost the race")
						}
					}
				}()
			}
			infof(fmt.Sprintf("round=%d", round), "batch winner: %s", r.target)
			return r.wsConn, r.clientIP, r.target, r.instID, nil, nil
		}
		if isFatalTunnelErr(r.err) {
			fatalErr = r.err
			cancel()
		}
		lastErr = r.err
	}
	cancel()
	return nil, "", "", 0, lastErr, fatalErr
}

// postDoneTimeout bounds how long we wait for +++tcpSetupOK+++ after seeing
// a +++Done+++ payload. If the device is in a "warmup" state it sometimes
// emits +++Done+++ alone with no follow-up; without this short deadline we'd
// block on the full waitForTcpSetupOK timeout (30s) per probe.
const postDoneTimeout = 5 * time.Second

// roundDeadline caps how long a single probe round (one batch of parallel
// candidates) can run in StartProxyMulti. Without it, a probe whose
// WebSocket connects but receives no payload at all (observed for IPv6
// link-local management IPs that the EdgeView dispatcher silently drops)
// would block the round for the full 30s waitForTcpSetupOK timeout — even
// when the other 4 probes have already failed and round 2 would succeed
// in ~1.5s. Empirically healthy probes complete in <2s, so 10s gives
// plenty of margin while killing silent probes fast.
const roundDeadline = 10 * time.Second

// waitForTcpSetupOK waits for the +++tcpSetupOK+++ message from EdgeView.
// `label` tags every debug log line so messages from parallel probes can be
// correlated to a specific (target, instID) pair. ctx cancellation aborts
// the wait — used by raceBatch to propagate winner-found and round-deadline
// signals to siblings stuck waiting for a payload that never arrives.
func (m *Manager) waitForTcpSetupOK(ctx context.Context, wsConn *websocket.Conn, key string, timeout time.Duration, encrypt bool, label string) error {
	setupDone := make(chan error, 1)
	// Signaled (non-blocking) every time the reader sees +++Done+++; the
	// outer select shortens its deadline on the first such signal.
	doneSeen := make(chan struct{}, 1)

	go func() {
		for {
			_, msg, err := wsConn.ReadMessage()
			if err != nil {
				setupDone <- fmt.Errorf("ws read error waiting for tcpSetupOK: %w", err)
				return
			}

			payload, err := unwrapMessage(msg, key, encrypt)
			if err != nil {
				if err == ErrBusyInstance || err == ErrE2EUnsupported {
					setupDone <- err
					return
				}
				if err == ErrNoDeviceOnline {
					continue
				}

				msgStr := string(msg)
				if strings.Contains(msgStr, "no device online") {
					continue
				}

				// FALLBACK: Check if the raw message contains tcpSetupOK
				// Some versions might send this as a raw text frame instead of enveloped
				if strings.Contains(msgStr, "+++tcpSetupOK+++") {
					debugf(label, "Found tcpSetupOK in raw message (unwrap failed)")
					setupDone <- nil
					return
				}

				debugf(label, "waitForTcpSetupOK unwrap failed: %v. Raw start: %.50q", err, msgStr)
				continue
			}

			payloadStr := string(payload)
			debugf(label, "waitForTcpSetupOK payload: %q", payloadStr)

			if strings.Contains(payloadStr, "+++tcpSetupOK+++") {
				setupDone <- nil
				return
			}
			if strings.Contains(payloadStr, "cmd policy check failed") {
				if strings.Contains(payloadStr, "External policy not allow") {
					setupDone <- ErrExternalPolicyDenied
				} else {
					setupDone <- fmt.Errorf("device rejected tunnel: %s", payloadStr)
				}
				return
			}
			if strings.Contains(payloadStr, "Error:") {
				setupDone <- fmt.Errorf("device returned error: %s", payloadStr)
				return
			}
			// +++Done+++ is the end-of-output marker for the EdgeView info
			// banner that the device sends BEFORE +++tcpSetupOK+++ — see
			// the live-tunnel handler in tunnelWSReader. It is NOT a
			// connection-closed signal. But: if NO follow-up tcpSetupOK
			// arrives quickly, the device is in a transient "warmup" state
			// and this probe should yield to the next round rather than
			// blocking the full 30s timeout. The outer select handles that.
			if strings.Contains(payloadStr, "+++Done+++") {
				debugf(label, "ignoring +++Done+++ (info banner end), will wait up to %v for tcpSetupOK", postDoneTimeout)
				select {
				case doneSeen <- struct{}{}:
				default:
				}
				continue
			}
		}
	}()

	overall := time.NewTimer(timeout)
	defer overall.Stop()
	var postDone *time.Timer
	defer func() {
		if postDone != nil {
			postDone.Stop()
		}
	}()
	postDoneCh := func() <-chan time.Time {
		if postDone == nil {
			return nil // nil channel: never fires in select
		}
		return postDone.C
	}

	for {
		select {
		case err := <-setupDone:
			return err
		case <-ctx.Done():
			return fmt.Errorf("waitForTcpSetupOK cancelled: %w", ctx.Err())
		case <-overall.C:
			return fmt.Errorf("timeout waiting for tcpSetupOK after %v", timeout)
		case <-postDoneCh():
			return fmt.Errorf("device sent +++Done+++ but no +++tcpSetupOK+++ within %v (likely warmup state)", postDoneTimeout)
		case <-doneSeen:
			if postDone == nil {
				postDone = time.NewTimer(postDoneTimeout)
			}
		}
	}
}

// debugTunnel gates the chatty per-probe / per-chunk diagnostic logging that
// was added during the SSH-corruption investigation. Off by default to keep
// production logs readable; re-enable for diagnosis with EDGEVIEW_DEBUG=1.
var debugTunnel = os.Getenv("EDGEVIEW_DEBUG") == "1"

// debugf writes a debug log line prefixed with a millisecond timestamp and a
// per-probe label so the messages from N parallel goroutines can be reliably
// correlated. No-op unless EDGEVIEW_DEBUG=1 — these are the chatty traces
// (per-probe lifecycle, payload dumps, etc) that should only fire when
// actively diagnosing.
func debugf(label, format string, args ...interface{}) {
	if !debugTunnel {
		return
	}
	if label == "" {
		label = "-"
	}
	fmt.Printf("[%s] DEBUG[%s]: %s\n", time.Now().Format("15:04:05.000"), label, fmt.Sprintf(format, args...))
}

// infof is the always-on counterpart for round/tunnel-level summary lines:
// one-shot lifecycle events, round transitions, reconnect outcomes. Use this
// instead of debugf when the message is rare (≤ a handful per session) and
// useful for production diagnosis even at default verbosity.
func infof(label, format string, args ...interface{}) {
	if label == "" {
		label = "-"
	}
	fmt.Printf("[%s] INFO[%s]: %s\n", time.Now().Format("15:04:05.000"), label, fmt.Sprintf(format, args...))
}

// hexPrefixOf returns the lowercase hex encoding of the first up-to-`max` bytes
// of `data`. Used by the WS->TCP diagnostic logger to surface a small,
// readable byte-prefix of each forwarded chunk so we can spot mid-session SSH
// banners ("53 53 48 2d ..." = "SSH-") amid normal encrypted traffic.
func hexPrefixOf(data []byte, max int) string {
	n := len(data)
	if n > max {
		n = max
	}
	return fmt.Sprintf("%x", data[:n])
}

// LaunchTerminal opens a new terminal window with the SSH command
func (m *Manager) LaunchTerminal(port int, keyPath string) error {
	sshCmd := fmt.Sprintf("ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -i \"%s\" -p %d root@127.0.0.1", keyPath, port)

	var cmd *exec.Cmd

	switch runtime.GOOS {
	case "darwin":
		// macOS: Use osascript to open Terminal.app
		cmd = exec.Command("osascript", "-e", fmt.Sprintf(`tell application "Terminal" to do script "%s"`, sshCmd))
	case "windows":
		// Windows: Use cmd.exe to open a new window with ssh
		// Note: Windows 10+ has built-in OpenSSH
		cmd = exec.Command("cmd", "/c", "start", "cmd", "/k", sshCmd)
	case "linux":
		// Linux: Try common terminal emulators in order of preference
		terminals := []struct {
			name string
			args []string
		}{
			{"gnome-terminal", []string{"--", "bash", "-c", sshCmd + "; exec bash"}},
			{"konsole", []string{"-e", "bash", "-c", sshCmd + "; exec bash"}},
			{"xfce4-terminal", []string{"-e", sshCmd}},
			{"xterm", []string{"-e", sshCmd}},
		}

		for _, term := range terminals {
			if _, err := exec.LookPath(term.name); err == nil {
				cmd = exec.Command(term.name, term.args...)
				break
			}
		}

		if cmd == nil {
			return fmt.Errorf("no supported terminal emulator found (tried gnome-terminal, konsole, xfce4-terminal, xterm)")
		}
	default:
		return fmt.Errorf("unsupported operating system: %s", runtime.GOOS)
	}

	if err := cmd.Run(); err != nil {
		return fmt.Errorf("failed to launch terminal: %w", err)
	}
	return nil
}

// GetContainerExecCommand generates the command to exec into a container shell.
// EVE-OS uses containerd, so we use `ctr t exec` to attach to running containers.
// The containerID should be the full container ID or name as known to containerd.
// Returns a command that can be run inside an SSH session to the EVE-OS host.
func GetContainerExecCommand(containerID string, shell string) string {
	if shell == "" {
		// Default to /bin/sh as it's more universally available in containers
		shell = "/bin/sh"
	}

	// Generate a unique exec-id based on timestamp to avoid conflicts
	execID := fmt.Sprintf("shell-%d", time.Now().UnixNano())

	// ctr command to exec into a container:
	// ctr -n <namespace> t exec -t --exec-id <id> <containerID> <shell>
	// For Docker Compose apps on EVE, containers typically run in the "eve" namespace
	// We try /bin/bash first, fall back to /bin/sh
	return fmt.Sprintf("ctr -n eve t exec -t --exec-id %s %s %s", execID, containerID, shell)
}

// GetDockerExecCommand generates the command to exec into a Docker container.
// This is used for APP_TYPE_DOCKER_COMPOSE applications where we tunnel to the
// app runtime and use the native docker CLI.
func GetDockerExecCommand(containerName string, shell string, appID string) string {
	if shell == "" {
		shell = "/bin/sh"
	}

	// For ZEDEDA Docker Compose apps, containers are often prefixed with the App Instance ID.
	// If appID is provided and the container name doesn't already start with it, prefix it.
	finalContainerName := containerName
	if appID != "" && !strings.HasPrefix(containerName, appID) {
		// Try hyphenated prefix first (standard ZEDEDA pattern)
		finalContainerName = fmt.Sprintf("%s-%s", appID, containerName)
	}

	// Standard docker exec command
	return fmt.Sprintf("docker exec -it %s %s", finalContainerName, shell)
}

// ExecuteCommand executes an EdgeView command and returns the output
func (m *Manager) ExecuteCommand(nodeID string, command string) (string, error) {
	// Get cached session
	m.mu.RLock()
	cached, ok := m.sessions[nodeID]
	m.mu.RUnlock()

	if !ok || time.Now().After(cached.ExpiresAt) {
		return "", fmt.Errorf("no active session for node %s", nodeID)
	}

	config := cached.Config
	initialInstID := config.InstID
	currentInstID := initialInstID

	// Try with instance rotation if needed
	const maxRetries = 3
	var lastErr error

	for attempt := 0; attempt < maxRetries; attempt++ {
		// fmt.Printf("DEBUG: ExecuteCommand (attempt %d/%d) using InstID %d (MaxInst: %d)\n", attempt+1, maxRetries, currentInstID, config.MaxInst)

		// 1. Compute token hash for the current instance
		tokenHash := m.sessionTokenHash(context.Background(), config, currentInstID)

		// 2. Construct hostname (with instance if needed)
		hostname, _ := os.Hostname()
		if currentInstID > 0 {
			hostname += fmt.Sprintf("-inst-%d", currentInstID)
		}

		// 3. Prepare headers
		headers := http.Header{}
		headers.Add("X-Session-Token", tokenHash)
		headers.Add("X-Hostname", hostname)

		// 4. Connect to WebSocket
		tlsConfig := &tls.Config{InsecureSkipVerify: false}
		netDialer := &net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}
		dialer := &websocket.Dialer{
			TLSClientConfig: tlsConfig,
			NetDialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				return netDialer.DialContext(ctx, "tcp4", addr)
			},
			HandshakeTimeout: 15 * time.Second, // Faster timeout for command connections
		}

		wsConn, _, err := dialer.Dial(config.URL, headers)
		if err != nil {
			lastErr = fmt.Errorf("failed to connect: %w", err)
			continue // Try next attempt/instance
		}

		// 5. Read initial message and check for immediate errors
		wsConn.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, msg, err := wsConn.ReadMessage()
		if err != nil {
			wsConn.Close()
			lastErr = fmt.Errorf("failed to read initial message: %w", err)
			continue
		}

		// Check for plain-text errors in the first message (e.g., Busy Instance)
		if strings.Contains(string(msg), "can't have more than 2 peers") {
			wsConn.Close()
			// fmt.Printf("DEBUG: InstID %d busy. Rotating...\n", currentInstID)
			if config.MaxInst > 1 {
				currentInstID = rotateInst(currentInstID, 1, config.MaxInst)

				// Update the cached session so the next command starts from the new instance ID
				m.mu.Lock()
				if cached, ok := m.sessions[nodeID]; ok {
					cached.Config.InstID = currentInstID
					// fmt.Printf("DEBUG: Updated cached session for node %s to start with InstID %d\n", nodeID, currentInstID)
				}
				m.mu.Unlock()
			}
			lastErr = ErrBusyInstance
			continue
		}

		// 6. Send command
		query := cmdOpt{
			Version: edgeViewVersion,
			System:  command, // "app", "log", etc.
			IsJSON:  false,   // app command returns plain text, not JSON
		}

		queryBytes, _ := json.Marshal(query)
		if err := sendWrappedMessage(wsConn, queryBytes, config.Key, websocket.TextMessage, config.Enc); err != nil {
			wsConn.Close()
			lastErr = fmt.Errorf("failed to send query: %w", err)
			continue
		}

		// 7. Read response loop
		wsConn.SetReadDeadline(time.Now().Add(30 * time.Second))

		var output strings.Builder
		messageCount := 0
		var commandErr error

		for {
			_, msg, err := wsConn.ReadMessage()
			if err != nil {
				// Connection closed or timeout - break and return what we have
				break
			}
			messageCount++

			// Try to unwrap the message
			unwrapped, err := unwrapMessage(msg, config.Key, config.Enc)
			if err == nil {
				output.Write(unwrapped)
			} else {
				// Handle specific errors returned by unwrapMessage
				if err == ErrBusyInstance {
					commandErr = ErrBusyInstance
					break
				}
				if err == ErrNoDeviceOnline || err == ErrE2EUnsupported {
					commandErr = err
					break
				}
				// Other error, just log and append raw (e.g. banners)
				output.Write(msg)
			}
		}
		wsConn.Close()

		if commandErr == ErrBusyInstance {
			// fmt.Printf("DEBUG: InstID %d busy during execution. Rotating...\n", currentInstID)
			if config.MaxInst > 1 {
				currentInstID = rotateInst(currentInstID, 1, config.MaxInst)
			}
			lastErr = ErrBusyInstance
			continue
		}
		if commandErr == ErrNoDeviceOnline || commandErr == ErrE2EUnsupported {
			return "", commandErr
		}

		// Successfully read some output
		result := output.String()
		if command == "app" && strings.TrimSpace(result) == "+++Done+++" {
			// This often means we just missed the real data or the device is slow.
			// Treat as retry-able if we have attempts left.
			lastErr = fmt.Errorf("received empty app info")
			continue
		}

		return result, nil
	}

	return "", fmt.Errorf("failed to execute command after %d attempts: %w", maxRetries, lastErr)
}

// QueryDevice sends a command to the device and returns the response
func (m *Manager) QueryDevice(ctx context.Context, config *zededa.SessionConfig, commandType, command string, isJSON bool) (string, error) {

	// Retry loop for Instance ID (in case of "can't have more than 2 peers" error)
	for {
		// 1. Compute Token Hash
		tokenHash := m.sessionTokenHash(ctx, config, config.InstID)

		// 2. Construct Hostname
		hostname, _ := os.Hostname()
		// Reference client does NOT append UUID, only InstID
		if config.InstID > 0 {
			hostname += fmt.Sprintf("-inst-%d", config.InstID)
		}

		// 3. Prepare Headers
		headers := http.Header{}
		headers.Add("X-Session-Token", tokenHash)
		headers.Add("X-Hostname", hostname)

		// Connect to WebSocket
		wsConn, resp, err := websocket.DefaultDialer.Dial(config.URL, headers)
		if err != nil {
			if resp != nil {
				return "", fmt.Errorf("failed to connect to websocket (status %d): %w", resp.StatusCode, err)
			}
			return "", fmt.Errorf("failed to connect to websocket: %w", err)
		}

		// --- HANDSHAKE START ---

		// 4. Read Initial IP Message
		_, msg, err := wsConn.ReadMessage()
		if err != nil {
			wsConn.Close()
			return "", fmt.Errorf("failed to read initial message: %w", err)
		}
		msgStr := string(msg)

		clientIP := ""
		if strings.HasPrefix(msgStr, clientIPMsg) {
			parts := strings.SplitN(msgStr, clientIPMsg, 2)
			if len(parts) == 2 {
				clientIP = strings.TrimSpace(parts[1])
			}
		}

		// 5. Send Query Command
		query := cmdOpt{
			Version:      edgeViewVersion,
			ClientEPAddr: clientIP,
			IsJSON:       isJSON,
		}

		switch commandType {
		case "system":
			query.System = command
		case "network":
			query.Network = command
		}

		queryBytes, err := json.Marshal(query)
		if err != nil {
			wsConn.Close()
			return "", fmt.Errorf("failed to marshal query: %w", err)
		}

		if err := sendWrappedMessage(wsConn, queryBytes, config.Key, websocket.TextMessage, config.Enc); err != nil {
			wsConn.Close()
			return "", fmt.Errorf("failed to send query: %w", err)
		}

		// --- HANDSHAKE END ---

		// Check for immediate error (Busy Instance)
		wsConn.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, nextMsg, err := wsConn.ReadMessage()
		wsConn.SetReadDeadline(time.Time{}) // Reset deadline

		if err == nil {
			// We received a message immediately. Check if it's an error.
			payload, unwrapErr := unwrapMessage(nextMsg, config.Key, config.Enc)
			if unwrapErr != nil {
				rawMsg := string(nextMsg)

				if unwrapErr == ErrE2EUnsupported {
					wsConn.Close()
					return "", unwrapErr
				}

				// Check for "no device online" error FIRST
				if strings.Contains(rawMsg, "no device online") {
					wsConn.Close()
					return "", fmt.Errorf("device is not connected to EdgeView (no device online)")
				}

				if strings.Contains(rawMsg, "can't have more than 2 peers") {
					// fmt.Printf("DEBUG: Instance %d is busy. Retrying...\n", config.InstID)
					wsConn.Close()

					// Increment InstID, respecting MaxInst limit.
					// Multi-instance slots are 1..MaxInst; single-instance
					// mode has only slot 0, so there is nothing to rotate to.
					if config.MaxInst <= 1 || config.InstID >= config.MaxInst {
						return "", fmt.Errorf("all instances busy (tried up to %d of %d max)", config.InstID, config.MaxInst)
					}
					config.InstID++
					// fmt.Printf("DEBUG: Retrying with InstID=%d (MaxInst=%d)\n", config.InstID, config.MaxInst)
					continue // RETRY LOOP
				}
				// Other unwrap error?
			} else {
				// Valid payload. It might be the response we want!
				payloadStr := string(payload)
				// fmt.Printf("DEBUG: Received immediate payload (%d bytes)\n", len(payloadStr))
				// Show full output for debugging
				// fmt.Printf("DEBUG: FULL immediate payload:\n%s\n", payloadStr)

				if strings.Contains(payloadStr, "no device online") {
					wsConn.Close()
					return "", fmt.Errorf("device is not connected to EdgeView (no device online)")
				}
				if strings.HasPrefix(payloadStr, "Error:") {
					wsConn.Close()
					return "", fmt.Errorf("server error: %s", payloadStr)
				}

				if isJSON {
					if strings.HasPrefix(payloadStr, "{") || strings.HasPrefix(payloadStr, "[") {
						// fmt.Printf("DEBUG: Returning JSON response immediately\n")
						wsConn.Close()
						return payloadStr, nil
					}
					// fmt.Printf("DEBUG: Payload doesn't look like JSON, continuing to read loop\n")
				} else {
					if len(payloadStr) > 0 {
						// fmt.Println("DEBUG: Requesting EdgeView session...")
						// fmt.Printf("DEBUG: Returning text response immediately\n")
						wsConn.Close()
						return payloadStr, nil
					}
					// fmt.Printf("DEBUG: Empty payload, continuing to read loop\n")
				}
			}
		}

		// If we didn't get an immediate response (timeout on read), or if the immediate response wasn't the final one (unlikely for simple query?), proceed to read loop.
		// Actually, for 'app' command, the response usually comes quickly.
		// But if we timed out above (err != nil), it means no immediate error, so connection is likely good.

		// Read Response Loop
		wsConn.SetReadDeadline(time.Now().Add(30 * time.Second))

		for {
			_, message, err := wsConn.ReadMessage()
			if err != nil {
				wsConn.Close()
				if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
					return "", fmt.Errorf("device did not respond in time (EdgeView tunnel might be establishing)")
				}
				return "", fmt.Errorf("failed to read response: %w", err)
			}

			// Verify and Unwrap
			payload, err := unwrapMessage(message, config.Key, config.Enc)
			if err != nil {
				if err == ErrE2EUnsupported {
					wsConn.Close()
					return "", err
				}
				// Check for specific server errors (Raw messages)
				msgStr := string(message)
				if strings.Contains(msgStr, "no device online") {
					wsConn.Close()
					return "", fmt.Errorf("device is not connected to EdgeView (no device online)")
				}
				continue
			}

			payloadStr := string(payload)

			// Check for specific server errors (Enveloped messages)
			if strings.Contains(payloadStr, "no device online") {
				wsConn.Close()
				return "", fmt.Errorf("device is not connected to EdgeView (no device online)")
			}
			if strings.HasPrefix(payloadStr, "Error:") {
				wsConn.Close()
				return "", fmt.Errorf("server error: %s", payloadStr)
			}

			// Check if it looks like our response
			if isJSON {
				if strings.HasPrefix(payloadStr, "{") || strings.HasPrefix(payloadStr, "[") {
					wsConn.Close()
					return payloadStr, nil
				}
			} else {
				if len(payloadStr) > 0 {
					wsConn.Close()
					return payloadStr, nil
				}
			}
		}
	}
}

// sendWrappedMessage exactly matches original EdgeView crypto.go:64-84 (signAuthenData) and encryption logic
func sendWrappedMessage(conn *websocket.Conn, payload []byte, key string, messageType int, encrypt bool) error {
	envelope := envelopeMsg{}

	if encrypt {
		// Encrypt Data
		nonceHash := sha256.Sum256([]byte(key))
		viBytes := md5.Sum([]byte(key))

		// fmt.Printf("DEBUG: Encrypting with KeyLen=%d, NonceHash=%x, IV=%x\n", len(key), nonceHash[:4], viBytes[:4])

		block, err := aes.NewCipher(nonceHash[:])
		if err != nil {
			return fmt.Errorf("cipher init failed: %w", err)
		}

		cfb := cipher.NewCFBEncrypter(block, viBytes[:])
		cipherText := make([]byte, len(payload))
		cfb.XORKeyStream(cipherText, payload)

		envelope.Message = cipherText
		// Hash of ORIGINAL payload
		hash := sha256.Sum256(payload)
		envelope.Sha256Hash = hash // array assignment
	} else {
		// Sign Only
		envelope.Message = payload
		h := hmac.New(sha256.New, []byte(key))
		h.Write(envelope.Message)
		hash := h.Sum(nil)
		copy(envelope.Sha256Hash[:], hash)
	}

	// Marshal and send
	jdata, err := json.Marshal(envelope)
	if err != nil {
		return err
	}

	return conn.WriteMessage(messageType, jdata)
}

func unwrapMessage(data []byte, key string, encrypt bool) ([]byte, error) {
	// First, check for known plain-text error responses that are not
	// wrapped in the usual JSON+HMAC envelope.
	raw := string(data)
	if strings.Contains(raw, "no device online") {
		trimmed := strings.TrimSpace(raw)
		if len(trimmed) > 4096 {
			trimmed = trimmed[:4096] + "... (truncated)"
		}
		// fmt.Printf("DEBUG: unwrapMessage detected 'no device online' plain-text response: %s\n", trimmed)
		return nil, ErrNoDeviceOnline
	}

	if strings.Contains(raw, "can't have more than 2 peers") {
		fmt.Printf("DEBUG: unwrapMessage detected 'busy instance' plain-text response. Raw length: %d\n", len(raw))
		fmt.Printf("DEBUG: Raw payload: %q\n", raw)
		return nil, ErrBusyInstance
	}

	if strings.HasPrefix(strings.TrimSpace(raw), e2eUpgradeNotice) {
		return nil, ErrE2EUnsupported
	}

	var envelope envelopeMsg
	if err := json.Unmarshal(data, &envelope); err != nil {
		// Log the full raw message (or a large prefix if extremely long)
		if len(raw) > 4096 {
			raw = raw[:4096] + "... (truncated)"
		}
		// fmt.Printf("DEBUG: unwrapMessage failed to unmarshal envelope. Raw data (len=%d): %s\n", len(data), raw)
		return nil, fmt.Errorf("failed to unmarshal envelope: %w", err)
	}

	if envelope.Cipher != "" || len(envelope.IV) > 0 {
		return nil, ErrE2EUnsupported
	}

	if encrypt {
		// Decrypt first
		nonceHash := sha256.Sum256([]byte(key))
		viBytes := md5.Sum([]byte(key))

		block, err := aes.NewCipher(nonceHash[:])
		if err != nil {
			return nil, fmt.Errorf("cipher init failed: %w", err)
		}

		cfb := cipher.NewCFBDecrypter(block, viBytes[:])
		plainText := make([]byte, len(envelope.Message))
		cfb.XORKeyStream(plainText, envelope.Message)

		// Verify Hash (of decrypted payload)
		hash := sha256.Sum256(plainText)
		if !bytes.Equal(envelope.Sha256Hash[:], hash[:]) {
			return nil, fmt.Errorf("encrypted message hash verification failed")
		}

		return plainText, nil
	} else {
		// Verify HMAC signature (matching original)
		h := hmac.New(sha256.New, []byte(key))
		h.Write(envelope.Message)
		expectedHash := h.Sum(nil)

		// Compare using array slice
		if !hmac.Equal(envelope.Sha256Hash[:], expectedHash) {
			if len(raw) > 4096 {
				raw = raw[:4096] + "... (truncated)"
			}
			fmt.Printf("DEBUG: unwrapMessage HMAC verification failed. Raw data (len=%d): %s\n", len(data), raw)
			return nil, fmt.Errorf("HMAC verification failed")
		}

		return envelope.Message, nil
	}
}

// connectToEdgeView establishes a WebSocket connection to EdgeView.
// `label` tags debug log lines so messages from parallel probes can be
// correlated to their target/instID. ctx bounds the token-hash probe, the
// dial and the wait for the dispatcher's first message, so a round deadline,
// a user Cancel or a tunnel close isn't held up by a slow dispatcher; once
// this returns, ctx no longer affects the connection.
func (m *Manager) connectToEdgeView(ctx context.Context, config *zededa.SessionConfig, label string) (*websocket.Conn, string, error) {
	// 1. Compute Token Hash
	tokenHash := m.sessionTokenHash(ctx, config, config.InstID)

	// Construct hostname
	hostname, _ := os.Hostname()
	// Reference client does NOT append UUID, only InstID
	if config.InstID > 0 {
		hostname += fmt.Sprintf("-inst-%d", config.InstID)
	}

	// 3. Prepare Headers
	headers := http.Header{}
	headers.Add("X-Session-Token", tokenHash)
	headers.Add("X-Hostname", hostname)
	headers.Add("X-EdgeView-Version", edgeViewVersion)

	// fmt.Printf("DEBUG: Connecting to %s (InstID: %d)\n", config.URL, config.InstID)
	// fmt.Printf("DEBUG: Headers - X-Hostname: %s, X-Session-Token (hash): %s, X-EdgeView-Version: %s\n", hostname, tokenHash, edgeViewVersion)

	// Connect to WebSocket
	tlsConfig := &tls.Config{
		InsecureSkipVerify: false,
	}
	netDialer := &net.Dialer{
		Timeout:   30 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	dialer := &websocket.Dialer{
		TLSClientConfig: tlsConfig,
		NetDialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return netDialer.DialContext(ctx, "tcp4", addr)
		},
		HandshakeTimeout: 45 * time.Second,
	}

	wsConn, resp, err := dialer.DialContext(ctx, config.URL, headers)
	if err != nil {
		if resp != nil {
			return nil, "", fmt.Errorf("failed to connect to websocket (status %d): %w", resp.StatusCode, err)
		}
		return nil, "", fmt.Errorf("failed to connect to websocket: %w", err)
	}

	// 4. Read Initial IP Message. The read has no deadline, so closing the
	// connection is how a cancelled ctx unblocks it.
	stopCloseOnCancel := context.AfterFunc(ctx, func() { wsConn.Close() })
	_, msg, err := wsConn.ReadMessage()
	if !stopCloseOnCancel() {
		wsConn.Close()
		return nil, "", fmt.Errorf("connect cancelled: %w", ctx.Err())
	}
	if err != nil {
		wsConn.Close()
		return nil, "", fmt.Errorf("failed to read initial message: %w", err)
	}

	initialMsg := string(msg)
	debugf(label, "Received initial message: %s", initialMsg)

	// Check for known error messages in the initial handshake
	if strings.Contains(initialMsg, "can't have more than 2 peers") {
		wsConn.Close()
		return nil, "", ErrBusyInstance
	}
	if strings.Contains(initialMsg, "no device online") {
		wsConn.Close()
		return nil, "", ErrNoDeviceOnline
	}

	// Extract client IP address from message like "YourEndPointIPAddr:213.47.61.191"
	clientIP := ""
	if strings.HasPrefix(initialMsg, "YourEndPointIPAddr:") {
		clientIP = strings.TrimPrefix(initialMsg, "YourEndPointIPAddr:")
		clientIP = strings.TrimSpace(clientIP)
		debugf(label, "Extracted client IP: %s", clientIP)
	}

	// Store client IP in the connection for later use
	// We'll pass it back via a custom field
	// For now, let's use a simple approach: store in a map keyed by wsConn
	// Actually, let's modify the return signature to return the IP too
	// But that would require changing all callers...
	// Instead, let's store it in the config temporarily
	// Actually, config is passed in, not modified
	// Let me use a different approach: modify connectToEdgeView to return both

	return wsConn, clientIP, nil
}

// attemptTunnelReconnect tries to re-establish the WebSocket connection for a
// tunnel when the device goes offline. Returns true if successful.
//
// CAVEAT: this preserves the tunnel object (listener, channel registry) but
// the underlying device-side TCP connection to the target was tied to the
// old WebSocket — when we issue a fresh tcp/<target> command on the new WS,
// the device opens a NEW TCP connection. Mid-session SSH bytes the local
// client sends after reconnect will arrive at a fresh sshd that expects a
// banner, so any active SSH session corrupts regardless. This function is
// best-effort recovery; a proper fix would force-close all client TCP
// connections on reconnect so they reconnect cleanly to the new tunnel.
//
// We hold wsMu for the entire reconnect cycle so TCP→WS senders block on
// the mutex instead of seeing wsConn=nil and silently dropping packets.
//
// ctx is the tunnel's context: the delay, the dial and the tcpSetupOK wait
// all watch it, so closing the tunnel mid-reconnect releases wsMu promptly,
// and a websocket dialled just before the close is closed rather than
// installed (it would otherwise hold an instance slot for nothing).
//
// The reconnect dials the instance slot the tunnel held (not whatever InstID
// the shared session config carries, which other operations rotate), moving
// to the next slot when that one is busy, and records the slot it ends up on.
func (m *Manager) attemptTunnelReconnect(ctx context.Context, tunnel *Tunnel) bool {
	const maxReconnectAttempts = 3
	reconnectDelay := 2 * time.Second
	if m.reconnectDelayOverride > 0 {
		reconnectDelay = m.reconnectDelayOverride
	}

	tunnel.wsMu.Lock()
	defer tunnel.wsMu.Unlock()

	cfg := *tunnel.config
	ids := slotIDs(&cfg)
	inst := tunnel.InstID()

	for attempt := 1; attempt <= maxReconnectAttempts; attempt++ {
		if ctx.Err() != nil || tunnel.wsClosed {
			fmt.Printf("TUNNEL[%s] Reconnect abandoned: tunnel closed\n", tunnel.ID)
			return false
		}
		fmt.Printf("TUNNEL[%s] Reconnect attempt %d/%d (instance slot %d)\n", tunnel.ID, attempt, maxReconnectAttempts, inst)

		// Close old connection (mutex already held).
		if tunnel.wsConn != nil {
			tunnel.wsConn.Close()
			tunnel.wsConn = nil
		}

		// Wait before reconnecting
		delay := time.NewTimer(reconnectDelay * time.Duration(attempt))
		select {
		case <-delay.C:
		case <-ctx.Done():
			delay.Stop()
			fmt.Printf("TUNNEL[%s] Reconnect abandoned: tunnel closed\n", tunnel.ID)
			return false
		}

		// Try to establish new connection
		reconnectLabel := fmt.Sprintf("%s/reconnect-attempt%d/i%d", tunnel.ID, attempt, inst)
		cfg.InstID = inst
		wsConn, clientIP, err := m.connectToEdgeView(ctx, &cfg, reconnectLabel)
		if err != nil {
			fmt.Printf("TUNNEL[%s] Reconnect failed: %v\n", tunnel.ID, err)
			if errors.Is(err, ErrBusyInstance) && len(ids) > 1 {
				inst = nextSlot(ids, inst)
			}
			continue
		}

		// Send TCP tunnel command
		query := cmdOpt{
			Version:      edgeViewVersion,
			ClientEPAddr: clientIP,
			Network:      "tcp/" + tunnel.TargetIP,
			IsJSON:       false,
		}
		queryBytes, _ := json.Marshal(query)

		if err := sendWrappedMessage(wsConn, queryBytes, cfg.Key, websocket.TextMessage, cfg.Enc); err != nil {
			fmt.Printf("TUNNEL[%s] Reconnect: failed to send tcp command: %v\n", tunnel.ID, err)
			wsConn.Close()
			continue
		}

		// Wait for tcpSetupOK (no parallel race here, so the per-probe 30s
		// timeout and the tunnel context are the only bounds).
		if err := m.waitForTcpSetupOK(ctx, wsConn, cfg.Key, 30*time.Second, cfg.Enc, reconnectLabel); err != nil {
			fmt.Printf("TUNNEL[%s] Reconnect: tcpSetupOK failed: %v\n", tunnel.ID, err)
			wsConn.Close()
			if errors.Is(err, ErrBusyInstance) && len(ids) > 1 {
				inst = nextSlot(ids, inst)
			}
			continue
		}

		// The tunnel may have been closed while we were dialling; don't
		// leave the fresh websocket holding an instance slot.
		if ctx.Err() != nil {
			closeWithTCPDone(wsConn, tunnel.config.Key, tunnel.config.Enc, "tunnel closed during reconnect")
			fmt.Printf("TUNNEL[%s] Reconnect abandoned: tunnel closed\n", tunnel.ID)
			return false
		}

		// Success! Install new connection (mutex still held).
		tunnel.wsConn = wsConn
		tunnel.clientIP = clientIP
		if prev := tunnel.InstID(); prev != inst {
			infof(tunnel.ID, "reconnected on EdgeView instance slot %d (was %d)", inst, prev)
		}
		tunnel.setInstID(inst)

		fmt.Printf("TUNNEL[%s] Reconnect successful!\n", tunnel.ID)
		return true
	}

	return false
}

// tunnelKeepAlive sends periodic application-level data to keep the tunnel alive.
// CRITICAL INSIGHTS from analyzing EdgeView source:
// 1. WebSocket PingMessage is ignored by Cloudflare/CDN (they only count data frames)
// 2. TextMessage with tcpData causes device to CLOSE the TCP server (edge-view.go:378-380)
// 3. Must use BinaryMessage for TCP data to be processed correctly
// 4. The DEVICE's keepalive is 90 seconds, but we see ~30s timeouts - cloud may be timing out device connection
func (m *Manager) tunnelKeepAlive(ctx context.Context, tunnel *Tunnel) {
	// 15 seconds to stay well within dispatcher/LB idle timeouts.
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	fmt.Printf("TUNNEL[%s] Keep-alive started (15s BinaryMessage)\n", tunnel.ID)

	keepaliveCount := 0
	var lastKeepaliveChan uint16 // tracks ChanNum hops between ticks
	for {
		select {
		case <-ctx.Done():
			fmt.Printf("TUNNEL[%s] Keep-alive stopped (context done) after %d keepalives\n", tunnel.ID, keepaliveCount)
			return
		case <-ticker.C:
			tunnel.wsMu.Lock()
			if tunnel.wsConn == nil {
				tunnel.wsMu.Unlock()
				fmt.Printf("TUNNEL[%s] Keep-alive: wsConn is nil (reconnecting?)\n", tunnel.ID)
				continue
			}

			// Find an active channel if one exists, otherwise use 1.
			// NOTE: Go map iteration is randomized — when multiple channels
			// are active, we pick a different ChanNum on each tick, which
			// shows up in the lastKeepaliveChan diff log below.
			tunnel.channelMu.RLock()
			var activeChan uint16 = 1
			hasChannels := len(tunnel.channels) > 0
			channelCount := len(tunnel.channels)
			for chanNum := range tunnel.channels {
				activeChan = chanNum
				break
			}
			tunnel.channelMu.RUnlock()

			// Diagnostic: log when the keep-alive's chosen ChanNum hops
			// between ticks. Gated — useful when investigating multi-
			// channel keep-alive routing behavior.
			if activeChan != lastKeepaliveChan {
				if debugTunnel {
					fmt.Printf("[%s] TUNNEL[%s] Keep-alive ChanNum hop: %d -> %d (registered=%d)\n",
						time.Now().Format("15:04:05.000"), tunnel.ID, lastKeepaliveChan, activeChan, channelCount)
				}
				lastKeepaliveChan = activeChan
			}

			// Only send keepalive if we have active channels (i.e. an active session using the tunnel)
			// Sending keepalives to an idle tunnel might be confusing the device if it expects data.
			// Actually, EdgeView tunnel logic often requires keepalive on the WebSocket itself.
			// The protocol wrapper (sendWrappedMessage) handles the WebSocket level.
			// Sending tcpData with empty payload is a specific "tunnel application" keepalive.

			// CRITICAL: BinaryMessage with valid channel and empty data
			keepaliveData := tcpData{
				Version:   0,
				MappingID: 1,
				ChanNum:   activeChan,
				Data:      []byte{},
			}
			dataBytes, _ := json.Marshal(keepaliveData)
			err := sendWrappedMessage(tunnel.wsConn, dataBytes, tunnel.config.Key, websocket.BinaryMessage, tunnel.config.Enc)
			tunnel.wsMu.Unlock()

			if err != nil {
				fmt.Printf("TUNNEL[%s] Keep-alive #%d FAILED: %v\n", tunnel.ID, keepaliveCount, err)
				// Don't fail the tunnel immediately on keepalive failure, let the read loop handle disconnects
				// m.FailTunnel(tunnel.ID, err)
				// return
			} else {
				keepaliveCount++
				// Log less frequently
				if keepaliveCount <= 5 || keepaliveCount%20 == 0 {
					fmt.Printf("TUNNEL[%s] Keep-alive #%d sent (chan=%d, hasChannels=%v)\n", tunnel.ID, keepaliveCount, activeChan, hasChannels)
				}
			}
		}
	}
}

// tunnelWSReader reads from the shared WebSocket and dispatches data to
// the appropriate TCP client channel based on ChanNum.
//
// The reader spends its life blocked in ReadMessage, which doesn't watch ctx,
// so a watcher goroutine closes the dispatcher websocket as soon as ctx is
// cancelled (CloseTunnel / FailTunnel). Without it the websocket — and the
// EdgeView instance slot it holds — stayed open until the next inbound frame
// unblocked the read, which on an idle tunnel (keepalive already stopped)
// could take until the dispatcher or an LB idle-timed it out.
func (m *Manager) tunnelWSReader(ctx context.Context, tunnel *Tunnel) {
	readerDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			m.closeTunnelWS(tunnel)
		case <-readerDone:
		}
	}()

	defer func() {
		close(readerDone)
		m.closeTunnelWS(tunnel)

		// Close all client channels
		tunnel.channelMu.Lock()
		for _, ch := range tunnel.channels {
			close(ch)
		}
		tunnel.channels = nil
		tunnel.channelMu.Unlock()
	}()

	for {
		select {
		case <-ctx.Done():
			return
		default:
			_, msg, err := tunnel.wsConn.ReadMessage()
			if err != nil {
				if ctx.Err() == nil {
					fmt.Printf("TUNNEL[%s] WS reader error: %v\n", tunnel.ID, err)

					// Attempt reconnect for abnormal closures (1006) or unexpected EOFs
					// This handles network blips or cloud load balancer timeouts.
					fmt.Printf("TUNNEL[%s] Attempting reconnection after WS error...\n", tunnel.ID)
					if m.attemptTunnelReconnect(ctx, tunnel) {
						fmt.Printf("TUNNEL[%s] Reconnection successful, resuming reader loop\n", tunnel.ID)
						continue
					}

					// A reconnect abandoned because the tunnel was closed
					// is not a failure.
					if ctx.Err() == nil {
						m.FailTunnel(tunnel.ID, err)
					}
				}
				return
			}

			payload, err := unwrapMessage(msg, tunnel.config.Key, tunnel.config.Enc)
			if err != nil {
				// Check for 'no device online' - this means the EdgeView dispatcher
				// lost connection to the device. We need to attempt reconnection.
				if strings.Contains(string(msg), "no device online") {
					fmt.Printf("TUNNEL[%s] Device offline, attempting reconnection...\n", tunnel.ID)

					// Try to reconnect
					if m.attemptTunnelReconnect(ctx, tunnel) {
						fmt.Printf("TUNNEL[%s] Reconnection successful, resuming\n", tunnel.ID)
						continue
					}
					if ctx.Err() == nil {
						fmt.Printf("TUNNEL[%s] Reconnection failed, closing tunnel\n", tunnel.ID)
						m.FailTunnel(tunnel.ID, ErrNoDeviceOnline)
					}
					return
				}
				continue
			}

			// Check for control messages
			// NOTE: We only close on +++tcpDone+++ which is the TCP-specific termination signal.
			// +++Done+++ is a generic command output marker and should be IGNORED for TCP tunnels.
			// The info banner from EdgeView ends with +++Done+++ but that does NOT mean the tunnel should close.
			payloadStr := string(payload)
			if strings.Contains(payloadStr, "+++tcpDone+++") {
				fmt.Printf("TUNNEL[%s] Received tcpDone message, closing\n", tunnel.ID)
				// The device closed the connection gracefully. Remove the tunnel
				// from the registry so it disappears from /api/tunnels for both
				// the app window and the tray — otherwise it lingers as
				// Status:"active" forever even though this reader is exiting.
				// CloseTunnel only touches tunnelMu/mu (not the wsMu/channelMu the
				// deferred cleanup below uses) and cancels the context the accept
				// loop / keepalive select on, so it's safe to call from here.
				m.CloseTunnel(tunnel.ID)
				return
			}
			// Log when we see +++Done+++ but explicitly ignore it for TCP tunnels
			if strings.Contains(payloadStr, "+++Done+++") {
				fmt.Printf("TUNNEL[%s] Ignoring +++Done+++ message (not +++tcpDone+++)\n", tunnel.ID)
				continue
			}

			// Check for 'Device IPs:' banner which indicates session reset/info
			// If we receive this in the middle of a session, it means the session likely reset
			// and we need to re-establish the tunnel logic.
			if strings.Contains(payloadStr, "Device IPs:") {
				fmt.Printf("TUNNEL[%s] Received session banner (Device IPs). Ignoring to prevent disconnects.\n", tunnel.ID)
				// Previously we treated this as a reset and reconnected, but that caused
				// stable connections to drop if the banner was sent harmlessly (e.g. status update).
				// We now ignore it and let the connection persist.
				continue
			}

			// Parse tcpData
			var td tcpData
			if err := json.Unmarshal(payload, &td); err != nil {
				fmt.Printf("TUNNEL[%s] Failed to parse tcpData: %v. Payload: %q\n", tunnel.ID, err, payloadStr)
				continue // Not tcpData, skip
			}
			// Data received for channel

			if len(td.Data) > 0 {
				tunnel.AddBytesReceived(len(td.Data))

				// Copy td.Data so the next WebSocket read cannot overwrite it
				// while it sits in the channel buffer waiting to be consumed.
				dataCopy := make([]byte, len(td.Data))
				copy(dataCopy, td.Data)

				// Dispatch to the appropriate channel
				tunnel.channelMu.RLock()
				ch, ok := tunnel.channels[td.ChanNum]
				tunnel.channelMu.RUnlock()

				if !ok && debugTunnel {
					// After a TCP EOF the device often keeps sending
					// keep-alive responses on the now-dead ChanNum for a
					// while. In default verbosity this becomes log spam;
					// only surface it when actively diagnosing.
					fmt.Printf("TUNNEL[%s] ChanNum=%d: WARNING no channel registered, dropping %d bytes\n",
						tunnel.ID, td.ChanNum, len(dataCopy))
				}

				if ok {
					select {
					case ch <- dataCopy:
					case <-ctx.Done():
						return
					case <-time.After(10 * time.Second):
						fmt.Printf("TUNNEL[%s] ChanNum=%d: WARNING channel full for 10s, dropping %d bytes (queue=%d/%d)\n",
							tunnel.ID, td.ChanNum, len(dataCopy), len(ch), cap(ch))
					}
				}
			}
		}
	}
}

// tunnelAcceptLoop accepts TCP connections and multiplexes them over the shared WebSocket
func (m *Manager) tunnelAcceptLoop(ctx context.Context, listener net.Listener, tunnel *Tunnel) {
	defer listener.Close()
	defer m.closeUnlessFailed(tunnel.ID)

	// Accept blocks until a client connects, so without this a closed tunnel
	// kept its local port bound (and this goroutine alive) until the next
	// connection attempt.
	go func() {
		<-ctx.Done()
		listener.Close()
	}()

	for {
		select {
		case <-ctx.Done():
			return
		default:
			conn, err := listener.Accept()
			if err != nil {
				select {
				case <-ctx.Done():
					return
				default:
					time.Sleep(100 * time.Millisecond)
					continue
				}
			}

			// Allocate a channel number for this TCP client
			chanNum := uint16(atomic.AddUint32(&tunnel.nextChan, 1))

			// Create a channel for incoming data from WebSocket.
			// Use a large buffer to avoid dropping SSH packets under load.
			dataChan := make(chan []byte, 1000)
			tunnel.channelMu.Lock()
			if tunnel.channels == nil {
				tunnel.channels = make(map[uint16]chan []byte)
			}
			tunnel.channels[chanNum] = dataChan
			channelTotal := len(tunnel.channels)
			tunnel.channelMu.Unlock()

			fmt.Printf("[%s] TUNNEL[%s] ChanNum=%d: registered (total active=%d, peer=%s)\n",
				time.Now().Format("15:04:05.000"), tunnel.ID, chanNum, channelTotal, conn.RemoteAddr())

			// Handle this TCP client. Count it in before the handler starts;
			// handleSharedTunnelConnection counts it out.
			tunnel.clientAttached()
			go m.handleSharedTunnelConnection(ctx, conn, tunnel, chanNum, dataChan)
		}
	}
}

// handleSharedTunnelConnection handles a single TCP client using the shared WebSocket
func (m *Manager) handleSharedTunnelConnection(ctx context.Context, conn net.Conn, tunnel *Tunnel, chanNum uint16, dataChan chan []byte) {
	startedAt := time.Now()
	// tx = local TCP -> WS (toward device); rx = WS -> local TCP (toward client).
	// Accessed from two goroutines (WS->TCP writes bytesRx; outer TCP->WS loop
	// writes bytesTx; outer defer reads both), so use atomics.
	var bytesTx, bytesRx int64

	// Per-channel ring buffer of the last ringSize chunks forwarded WS->TCP
	// (i.e. bytes from device to user's outer SSH client). Dumped on channel
	// close so we can see exactly which bytes were flowing in the ~seconds
	// preceding a "Bad packet length" SSH crash. Both goroutines touch ring
	// state, so guard with ringMu.
	type chunkRecord struct {
		when time.Time
		seq  int
		n    int
		hex  string // first 16 bytes hex-encoded
	}
	const ringSize = 16
	var (
		ring    [ringSize]chunkRecord
		ringMu  sync.Mutex
		ringIdx int // next slot to overwrite (== total chunks ever written)
	)
	recordChunk := func(seq, n int, data []byte) {
		ringMu.Lock()
		ring[ringIdx%ringSize] = chunkRecord{
			when: time.Now(),
			seq:  seq,
			n:    n,
			hex:  hexPrefixOf(data, 16),
		}
		ringIdx++
		ringMu.Unlock()
	}
	dumpRing := func() {
		if !debugTunnel {
			return
		}
		ringMu.Lock()
		total := ringIdx
		// Walk the ring in chronological order: oldest entry is at
		// ring[ringIdx % ringSize] when ringIdx >= ringSize, else at 0.
		start := 0
		count := total
		if total > ringSize {
			start = total - ringSize
			count = ringSize
		}
		records := make([]chunkRecord, 0, count)
		for i := 0; i < count; i++ {
			records = append(records, ring[(start+i)%ringSize])
		}
		ringMu.Unlock()

		if len(records) == 0 {
			return
		}
		fmt.Printf("[%s] TUNNEL[%s] ChanNum=%d: WS->TCP last %d chunks before close (total chunks seen=%d):\n",
			time.Now().Format("15:04:05.000"), tunnel.ID, chanNum, len(records), total)
		for _, r := range records {
			fmt.Printf("    [%s] #%d (%d bytes) hex=%s\n",
				r.when.Format("15:04:05.000"), r.seq, r.n, r.hex)
		}
	}

	defer tunnel.clientDetached() // counted in by the accept path
	defer func() {
		conn.Close()
		tunnel.channelMu.Lock()
		delete(tunnel.channels, chanNum)
		channelTotal := len(tunnel.channels)
		tunnel.channelMu.Unlock()

		fmt.Printf("[%s] TUNNEL[%s] ChanNum=%d: closed (lifetime=%v, tx=%d bytes, rx=%d bytes, remaining channels=%d)\n",
			time.Now().Format("15:04:05.000"), tunnel.ID, chanNum,
			time.Since(startedAt).Round(time.Millisecond),
			atomic.LoadInt64(&bytesTx), atomic.LoadInt64(&bytesRx), channelTotal)
		dumpRing()
	}()

	// For protocols like VNC that don't send data first, send an empty init packet
	// to trigger the server-side Dial()
	// For protocols like VNC that don't send data first, send an empty init packet
	// to trigger the server-side Dial()
	// UPDATE: Doing this for ALL protocols (SSH included) to ensure the remote
	// socket is open before we send real data. If the first packet is consumed
	// for setup, we don't want it to contain the SSH handshake.

	// Wait a bit to ensure the device has finished setting up the TCP server structures
	time.Sleep(200 * time.Millisecond)

	// RESTORED Init Packet
	// Send empty tcpData to trigger the server-side Dial() for protocols like VNC
	// that don't send data first.
	initMsg := tcpData{
		Version:   0,
		MappingID: 1,
		ChanNum:   chanNum,
		Data:      []byte{},
	}
	initBytes, _ := json.Marshal(initMsg)

	tunnel.wsMu.Lock()
	if tunnel.wsConn != nil {
		if err := sendWrappedMessage(tunnel.wsConn, initBytes, tunnel.config.Key, websocket.BinaryMessage, tunnel.config.Enc); err != nil {
			fmt.Printf("TUNNEL[%s] ChanNum=%d: Failed to send init packet: %v\n", tunnel.ID, chanNum, err)
		}
	} else {
		fmt.Printf("TUNNEL[%s] ChanNum=%d: WARNING wsConn is nil, cannot send init packet\n", tunnel.ID, chanNum)
	}
	tunnel.wsMu.Unlock()

	done := make(chan struct{})

	// WebSocket -> TCP (via dataChan)
	go func() {
		defer func() {
			// fmt.Printf("TUNNEL[%s] ChanNum=%d: WS->TCP goroutine exiting\n", tunnel.ID, chanNum)
			close(done)
		}()

		var lastPacket []byte
		packetCount := 0
		bannerSeen := false // tracks whether we've already forwarded an "SSH-..." banner
		for {
			select {
			case data, ok := <-dataChan:
				if !ok {
					return // Channel closed
				}

				// Deduplicate consecutive packets (specifically for SSH version string issues)
				if bytes.Equal(data, lastPacket) {
					// Check if it's an SSH version string
					if len(data) > 4 && string(data[:4]) == "SSH-" {
						continue
					}
				}
				lastPacket = make([]byte, len(data))
				copy(lastPacket, data)

				packetCount++

				// Diagnostic instrumentation for the "Bad packet length"
				// SSH-corruption-mid-session investigation. We expect to see
				// the SSH banner once at session start. If the device
				// re-launches its local TCP to sshd (e.g. because the device-
				// side WS reconnected and CloseChan'd our channel), a fresh
				// banner would be forwarded on the SAME ChanNum mid-session,
				// landing in the user's already-encrypted SSH stream and
				// triggering the outer SSH client's "Bad packet length".
				//
				// Always log first 3 chunks (baseline). Always check for
				// "SSH-" prefix; if seen AFTER the initial banner, log a
				// loud WARN that nails down the device-reconnect theory.
				// Per-chunk diagnostic logging — gated. The ring buffer
				// is only useful when actively diagnosing; recording on
				// every chunk in steady-state production wastes mutex
				// contention and log lines.
				if debugTunnel {
					recordChunk(packetCount, len(data), data)
					if packetCount <= 3 {
						fmt.Printf("[%s] TUNNEL[%s] ChanNum=%d: WS->TCP chunk #%d (%d bytes, hex=%s)\n",
							time.Now().Format("15:04:05.000"), tunnel.ID, chanNum, packetCount, len(data), hexPrefixOf(data, 16))
					} else if packetCount%50 == 0 {
						fmt.Printf("[%s] TUNNEL[%s] ChanNum=%d: WS->TCP chunk #%d (%d bytes, hex=%s) [running rx=%d]\n",
							time.Now().Format("15:04:05.000"), tunnel.ID, chanNum, packetCount, len(data), hexPrefixOf(data, 16), atomic.LoadInt64(&bytesRx))
					}
				}
				if len(data) > 4 && string(data[:4]) == "SSH-" {
					if bannerSeen {
						// Confirmed via diagnostics: when our WS to the
						// dispatcher dies and attemptTunnelReconnect
						// re-establishes it (re-sending the tcp/<target>
						// command), the device opens a FRESH local TCP to
						// sshd. The sshd's first response is a banner —
						// forwarding it into the user's already-encrypted
						// SSH session would land random plaintext where the
						// client expected encrypted continuation, yielding
						// "Bad packet length 0xNNNN...".
						//
						// Close the local TCP so the user's outer SSH client
						// sees a clean disconnect ("Connection closed by
						// remote") instead of corrupted-stream death. The
						// user can immediately reconnect through port 9001
						// — the tunnel itself is healthy, only this channel
						// is unrecoverable mid-session.
						fmt.Printf("[%s] TUNNEL[%s] ChanNum=%d: !!! FRESH SSH BANNER MID-SESSION (chunk #%d, %d bytes, hex=%s) — closing local TCP to give user a clean disconnect (avoid forwarding banner into encrypted stream)\n",
							time.Now().Format("15:04:05.000"), tunnel.ID, chanNum, packetCount, len(data), hexPrefixOf(data, 32))
						tunnel.RecordRecovery(
							"ws_reconnect_session_killed",
							fmt.Sprintf("Tunnel WebSocket reconnected; SSH session on localhost:%d was severed and cannot be resumed transparently.", tunnel.LocalPort),
						)
						conn.Close() // unblocks the TCP->WS loop, triggers handleSharedTunnelConnection cleanup
						return
					}
					fmt.Printf("[%s] TUNNEL[%s] ChanNum=%d: initial SSH banner forwarded (chunk #%d, %d bytes)\n",
						time.Now().Format("15:04:05.000"), tunnel.ID, chanNum, packetCount, len(data))
					bannerSeen = true
				}

				if _, err := conn.Write(data); err != nil {
					fmt.Printf("TUNNEL[%s] ChanNum=%d: WS->TCP write error: %v\n", tunnel.ID, chanNum, err)
					return
				}
				atomic.AddInt64(&bytesRx, int64(len(data)))
			case <-ctx.Done():
				// fmt.Printf("TUNNEL[%s] ChanNum=%d: Context done, WS->TCP ending\n", tunnel.ID, chanNum)
				return
			}
		}
	}()

	// TCP -> WebSocket
	// Note: For VNC and similar protocols, the server sends data first.
	// The client (noVNC) may not send any data until it receives the RFB handshake.
	// Therefore, we use a longer timeout or no timeout at all.
	buf := make([]byte, 64*1024)
	for {
		select {
		case <-ctx.Done():
			fmt.Printf("TUNNEL[%s] ChanNum=%d: Context done in TCP->WS loop\n", tunnel.ID, chanNum)
			return
		case <-done:
			fmt.Printf("TUNNEL[%s] ChanNum=%d: Done channel signaled in TCP->WS loop\n", tunnel.ID, chanNum)
			return
		default:
			// For VNC tunnels, use a very long timeout (5 minutes) since the user
			// might not interact for a while. For other protocols, 30 seconds is fine.
			timeout := 30 * time.Second
			if tunnel.Type == "VNC" {
				timeout = 5 * time.Minute
			}
			conn.SetReadDeadline(time.Now().Add(timeout))
			n, err := conn.Read(buf)
			if n > 0 {
				td := tcpData{
					Version:   0,
					MappingID: 1,
					ChanNum:   chanNum,
					Data:      buf[:n],
				}
				tdBytes, _ := json.Marshal(td)

				tunnel.wsMu.Lock()
				// Check if connection is being re-established
				if tunnel.wsConn == nil {
					tunnel.wsMu.Unlock()
					fmt.Printf("TUNNEL[%s] ChanNum=%d: WS connection is nil (reconnecting), dropping packet\n", tunnel.ID, chanNum)
					continue
				}

				err := sendWrappedMessage(tunnel.wsConn, tdBytes, tunnel.config.Key, websocket.BinaryMessage, tunnel.config.Enc)
				tunnel.wsMu.Unlock()
				if err != nil {
					fmt.Printf("TUNNEL[%s] ChanNum=%d: WS write error: %v\n", tunnel.ID, chanNum, err)
					return
				}

				// Update stats
				tunnel.AddBytesSent(n)
				atomic.AddInt64(&bytesTx, int64(n))
			}
			if err != nil {
				if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
					continue
				}
				if err != io.EOF {
					fmt.Printf("TUNNEL[%s] ChanNum=%d: TCP read error: %v\n", tunnel.ID, chanNum, err)
				} else {
					fmt.Printf("TUNNEL[%s] ChanNum=%d: TCP EOF (client disconnected)\n", tunnel.ID, chanNum)
				}
				return
			}
		}
	}
}

// handleWSClient handles a single WebSocket client using the shared WebSocket
func (m *Manager) handleWSClient(ctx context.Context, wsConn *websocket.Conn, tunnel *Tunnel) {
	fmt.Printf("TUNNEL[%s] New VNC WebSocket client connected from %s\n", tunnel.ID, wsConn.RemoteAddr())
	conn := NewWSConnAdapter(wsConn)

	// Allocate a channel number for this client
	chanNum := uint16(atomic.AddUint32(&tunnel.nextChan, 1))

	// Create a channel for incoming data from WebSocket.
	// Use a large buffer to avoid dropping SSH packets under load.
	dataChan := make(chan []byte, 1000)
	tunnel.channelMu.Lock()
	if tunnel.channels == nil {
		tunnel.channels = make(map[uint16]chan []byte)
	}
	tunnel.channels[chanNum] = dataChan
	tunnel.channelMu.Unlock()

	// Handle this client using the shared logic
	// Note: handleSharedTunnelConnection closes the connection (and counts
	// the client out) when done.
	tunnel.clientAttached()
	go m.handleSharedTunnelConnection(ctx, conn, tunnel, chanNum, dataChan)
}
