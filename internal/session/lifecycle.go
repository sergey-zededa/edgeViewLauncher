package session

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

// Tunnel lifecycle: every launcher tunnel holds one EdgeView dispatcher
// instance slot for as long as it lives (its keepalive keeps the websocket up
// even with no local client). Each tunnel counts its attached local clients,
// and is closed through CloseTunnel when:
//
//   - it is an auto-close tunnel (one backing a launcher VNC/terminal window)
//     and its last client has been gone for the auto-close grace (15 s), or no
//     client attached within the never-connected window (2 min) of its
//     creation or of its last reuse. This is the safety net for a window
//     closed from the OS title bar or a crash, which bypass the window's own
//     "Stop Tunnel & Close Window" / "Close Window (Leave Tunnel Open)"
//     buttons;
//   - any tunnel has had no client for the idle timeout (30 min).
//
// State lives in Tunnel.life under Tunnel.lifeMu. Lock order is tunnelMu →
// lifeMu; never take tunnelMu (or call CloseTunnel) while holding lifeMu.

const (
	// DefaultIdleTimeout closes a tunnel no client has used for this long.
	DefaultIdleTimeout = 30 * time.Minute

	defaultAutoCloseGrace        = 15 * time.Second
	defaultNeverConnectedTimeout = 2 * time.Minute
)

// tunnelLife is a tunnel's client/auto-close state, guarded by Tunnel.lifeMu.
type tunnelLife struct {
	// mgr schedules the tunnel's closes; set by RegisterTunnel. A tunnel
	// that was never registered only counts clients.
	mgr    *Manager
	closed bool // closed, failed or closing: no more scheduling

	autoClose bool
	// autoCloseSince is when autoClose was last switched on, so turning it on
	// for an idle tunnel starts a fresh grace instead of closing it at once.
	autoCloseSince time.Time

	activeClients int
	// awaitingSince is set while the tunnel waits for its first client after
	// creation or a reuse; zero once a client attached.
	awaitingSince time.Time
	// idleSince is when the client count last dropped to 0; zero while
	// clients are attached or before any client attached.
	idleSince time.Time

	closeAt     time.Time // scheduled close, zero when none
	closeReason string
	timer       *time.Timer
	gen         uint64 // invalidates timers that were replaced
}

// TunnelLifecycle is a point-in-time snapshot of a tunnel's lifecycle state.
type TunnelLifecycle struct {
	AutoClose     bool
	ActiveClients int
	// CloseAt is when an auto-close or idle-timeout close is scheduled (nil
	// when none is). Not exposed over HTTP.
	CloseAt *time.Time
}

// Lifecycle returns a snapshot of the tunnel's client/auto-close state.
func (t *Tunnel) Lifecycle() TunnelLifecycle {
	t.lifeMu.Lock()
	defer t.lifeMu.Unlock()
	lc := TunnelLifecycle{AutoClose: t.life.autoClose, ActiveClients: t.life.activeClients}
	if !t.life.closeAt.IsZero() {
		v := t.life.closeAt
		lc.CloseAt = &v
	}
	return lc
}

// AutoClose reports whether the tunnel closes itself once its window's
// clients are gone.
func (t *Tunnel) AutoClose() bool {
	t.lifeMu.Lock()
	defer t.lifeMu.Unlock()
	return t.life.autoClose
}

// ActiveClients returns how many local clients are attached to the tunnel.
func (t *Tunnel) ActiveClients() int {
	t.lifeMu.Lock()
	defer t.lifeMu.Unlock()
	return t.life.activeClients
}

// clientAttached counts a local client (TCP connection or VNC websocket)
// attaching to the tunnel and cancels any pending close. Both accept paths
// (tunnelAcceptLoop, handleWSClient) call it synchronously, before the
// client's handler goroutine starts, so a pending close can't fire in
// between; handleSharedTunnelConnection counts the client out with
// clientDetached when it ends.
func (t *Tunnel) clientAttached() {
	t.lifeMu.Lock()
	defer t.lifeMu.Unlock()
	t.life.activeClients++
	t.life.awaitingSince = time.Time{}
	t.life.idleSince = time.Time{}
	t.rescheduleLocked()
}

// clientDetached counts a local client leaving the tunnel; the last one
// leaving starts the auto-close grace and the idle clock.
func (t *Tunnel) clientDetached() {
	t.lifeMu.Lock()
	defer t.lifeMu.Unlock()
	if t.life.activeClients > 0 {
		t.life.activeClients--
	}
	if t.life.activeClients == 0 {
		t.life.idleSince = time.Now()
	}
	t.rescheduleLocked()
}

// SetAutoCloseTimings overrides the auto-close grace and never-connected
// window (0 restores the default). Meant for tests.
func (m *Manager) SetAutoCloseTimings(grace, neverConnected time.Duration) {
	m.autoCloseGraceOverride.Store(int64(grace))
	m.neverConnectedOverride.Store(int64(neverConnected))
}

func (m *Manager) autoCloseGrace() time.Duration {
	if d := time.Duration(m.autoCloseGraceOverride.Load()); d > 0 {
		return d
	}
	return defaultAutoCloseGrace
}

func (m *Manager) neverConnectedTimeout() time.Duration {
	if d := time.Duration(m.neverConnectedOverride.Load()); d > 0 {
		return d
	}
	return defaultNeverConnectedTimeout
}

// IdleTimeout returns how long a tunnel may sit without clients before it is
// closed; 0 means never.
func (m *Manager) IdleTimeout() time.Duration {
	return time.Duration(m.idleTimeout.Load())
}

// SetIdleTimeout replaces the idle timeout (DefaultIdleTimeout; <= 0
// disables it) and reschedules every tunnel's pending close. Meant for tests:
// the timeout is fixed in production.
func (m *Manager) SetIdleTimeout(d time.Duration) {
	if d < 0 {
		d = 0
	}
	m.idleTimeout.Store(int64(d))
	for _, t := range m.GetAllTunnels() {
		t.lifeMu.Lock()
		t.rescheduleLocked()
		t.lifeMu.Unlock()
	}
}

// armLifecycle starts lifecycle tracking for a newly registered tunnel.
func (m *Manager) armLifecycle(t *Tunnel) {
	now := time.Now()
	t.lifeMu.Lock()
	defer t.lifeMu.Unlock()
	if t.life.mgr != nil {
		return
	}
	t.life.mgr = m
	if t.life.activeClients == 0 && t.life.idleSince.IsZero() {
		t.life.awaitingSince = now
	}
	if t.life.autoClose && t.life.autoCloseSince.IsZero() {
		t.life.autoCloseSince = now
	}
	t.rescheduleLocked()
}

// disarmLifecycle stops a closed or failed tunnel's pending close timer for
// good.
func (m *Manager) disarmLifecycle(t *Tunnel) {
	t.lifeMu.Lock()
	defer t.lifeMu.Unlock()
	t.life.closed = true
	t.rescheduleLocked()
}

// SetTunnelAutoClose switches a tunnel's auto-close on or off. Turning it on
// for a tunnel whose clients are gone starts the grace from now; turning it
// off cancels a pending auto-close (the idle timeout still applies).
func (m *Manager) SetTunnelAutoClose(tunnelID string, autoClose bool) error {
	t, ok := m.GetTunnel(tunnelID)
	if !ok {
		return fmt.Errorf("tunnel %s not found", tunnelID)
	}
	t.lifeMu.Lock()
	defer t.lifeMu.Unlock()
	if autoClose && !t.life.autoClose {
		t.life.autoCloseSince = time.Now()
	}
	t.life.autoClose = autoClose
	t.rescheduleLocked()
	return nil
}

// later returns the later of two times.
func later(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// rescheduleLocked recomputes the tunnel's pending close from its lifecycle
// state and (re)arms the timer, stopping the previous one. Caller holds
// t.lifeMu.
func (t *Tunnel) rescheduleLocked() {
	if t.life.timer != nil {
		t.life.timer.Stop()
		t.life.timer = nil
	}
	t.life.gen++
	t.life.closeAt = time.Time{}
	t.life.closeReason = ""
	m := t.life.mgr
	if m == nil || t.life.closed || t.life.activeClients > 0 {
		return
	}

	var deadline time.Time
	var reason string
	consider := func(at time.Time, why string) {
		if deadline.IsZero() || at.Before(deadline) {
			deadline, reason = at, why
		}
	}
	if t.life.autoClose {
		if !t.life.awaitingSince.IsZero() {
			never := m.neverConnectedTimeout()
			consider(later(t.life.awaitingSince, t.life.autoCloseSince).Add(never),
				fmt.Sprintf("auto-close: no client connected within %v", never))
		} else {
			grace := m.autoCloseGrace()
			consider(later(t.life.idleSince, t.life.autoCloseSince).Add(grace),
				fmt.Sprintf("auto-close: no client for %v after the last one disconnected", grace))
		}
	}
	if idle := m.IdleTimeout(); idle > 0 {
		consider(later(t.life.awaitingSince, t.life.idleSince).Add(idle),
			fmt.Sprintf("idle timeout: no client for %v", idle))
	}
	if deadline.IsZero() {
		return
	}

	t.life.closeAt = deadline
	t.life.closeReason = reason
	gen := t.life.gen
	t.life.timer = time.AfterFunc(time.Until(deadline), func() { m.lifeTimerFired(t, gen) })
}

// lifeTimerFired closes the tunnel if the close it was armed for is still
// due; a timer replaced by a reschedule (gen changed) does nothing.
func (m *Manager) lifeTimerFired(t *Tunnel, gen uint64) {
	t.lifeMu.Lock()
	if gen != t.life.gen || t.life.closed || t.life.activeClients > 0 || t.life.closeAt.IsZero() {
		t.lifeMu.Unlock()
		return
	}
	if time.Now().Before(t.life.closeAt) {
		t.rescheduleLocked()
		t.lifeMu.Unlock()
		return
	}
	reason := t.life.closeReason
	// Mark closing so neither a client attaching now nor ReuseTunnel
	// revives it.
	t.life.closed = true
	t.life.timer = nil
	t.lifeMu.Unlock()

	infof(t.ID, "closing tunnel to %s (%s)", t.TargetIP, reason)
	if err := m.CloseTunnel(t.ID); err != nil {
		debugf(t.ID, "lifecycle close: %v", err)
	}
}

// TunnelQuery selects tunnels that can be reused for a new request.
type TunnelQuery struct {
	// ID, when set, selects that tunnel only (NodeID must still match);
	// Hosts/Port/Protocol are then ignored.
	ID     string
	NodeID string
	// Hosts lists acceptable target hosts (any of them matches).
	Hosts []string
	Port  int
	// Protocol is the requested proxy protocol ("ssh", "vnc", "vnc-tcp",
	// "tcp"). It is compared exactly: a "vnc" tunnel serves websockets and a
	// "vnc-tcp" one raw TCP, so they are not interchangeable.
	Protocol string
	// Token is the current EdgeView session token; tunnels won under a
	// different token are skipped. Empty skips the check.
	Token string
}

// tunnelProtocol is the proxy protocol a tunnel was created with.
func tunnelProtocol(t *Tunnel) string {
	if t.Protocol != "" {
		return strings.ToLower(t.Protocol)
	}
	return strings.ToLower(t.Type)
}

// matches reports whether t (active, on q's node) fits q's target.
func (q TunnelQuery) matches(t *Tunnel) bool {
	if t.NodeID != q.NodeID || t.Status != "active" {
		return false
	}
	if q.Token != "" && t.token != "" && t.token != q.Token {
		return false
	}
	if q.ID != "" {
		return t.ID == q.ID
	}
	if tunnelProtocol(t) != strings.ToLower(q.Protocol) {
		return false
	}
	host, port := t.TargetHostPort()
	if port != q.Port {
		return false
	}
	for _, h := range q.Hosts {
		if h == host {
			return true
		}
	}
	return false
}

// ReuseTunnel finds an active tunnel matching q and claims it for a new
// consumer: the newest match is returned, any pending auto-close grace is
// replaced by a fresh never-connected window (the new consumer gets the same
// time to attach as a brand-new tunnel), and the idle clock restarts.
// autoClose nil leaves the tunnel's setting alone, false turns auto-close off
// (a consumer without a window now relies on it), and true leaves an
// existing false in place. Lookup and claim happen under the registry lock,
// and a tunnel a lifecycle timer is closing is skipped, so a tunnel being
// closed concurrently is never returned.
func (m *Manager) ReuseTunnel(q TunnelQuery, autoClose *bool) (*Tunnel, bool) {
	m.tunnelMu.RLock()
	defer m.tunnelMu.RUnlock()

	var candidates []*Tunnel
	for _, t := range m.tunnels {
		if q.matches(t) {
			candidates = append(candidates, t)
		}
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].CreatedAt.After(candidates[j].CreatedAt) })

	for _, t := range candidates {
		t.lifeMu.Lock()
		if t.life.closed {
			t.lifeMu.Unlock()
			continue
		}
		if autoClose != nil && !*autoClose {
			t.life.autoClose = false
		}
		if t.life.activeClients == 0 {
			t.life.awaitingSince = time.Now()
		}
		t.rescheduleLocked()
		t.lifeMu.Unlock()
		return t, true
	}
	return nil, false
}
