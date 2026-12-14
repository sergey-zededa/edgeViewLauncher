package session

import (
	"fmt"
	"net"
	"testing"
	"time"
)

// registerTestTunnel registers a websocket-less tunnel (vnc to 10.0.0.5:5900
// on node n1) won under token.
func registerTestTunnel(m *Manager, id, protocol, token string) *Tunnel {
	tn := &Tunnel{
		ID:         id,
		NodeID:     "n1",
		TargetIP:   "10.0.0.5:5900",
		TargetPort: 5900,
		Type:       "VNC",
		Protocol:   protocol,
		Status:     "active",
		CreatedAt:  time.Now(),
		token:      token,
	}
	m.RegisterTunnel(tn)
	return tn
}

func registered(m *Manager, id string) bool {
	_, ok := m.GetTunnel(id)
	return ok
}

// A real tunnel (accept loop, dispatcher websocket) with auto-close on closes
// itself — releasing its local port and dispatcher websocket — once its last
// TCP client has been gone for the grace, and not while one is attached.
func TestAutoCloseAfterLastClientLeaves(t *testing.T) {
	d := newFakeTunnelDispatcher(t, nil)
	m := NewManager()
	m.SetAutoCloseTimings(60*time.Millisecond, time.Hour)
	tunnel, dc, addr := openTestTunnel(t, m, d, 2)
	if err := m.SetTunnelAutoClose(tunnel.ID, true); err != nil {
		t.Fatal(err)
	}

	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	waitClients(t, tunnel, 1)
	if lc := tunnel.Lifecycle(); lc.CloseAt != nil {
		t.Fatalf("no close may be scheduled while a client is attached: %+v", lc)
	}
	time.Sleep(150 * time.Millisecond)
	if !registered(m, tunnel.ID) {
		t.Fatal("tunnel closed while a client was attached")
	}

	conn.Close()
	waitFor(t, 2*time.Second, "auto-close after the last client left", func() bool { return !registered(m, tunnel.ID) })
	dc.waitGone(t, 2*time.Second)
	waitPortReleased(t, addr, 2*time.Second)
	if lc := tunnel.Lifecycle(); lc.CloseAt != nil {
		t.Fatalf("closed tunnel still has a close scheduled: %+v", lc)
	}
}

func TestAutoCloseGraceCancelledByNewClient(t *testing.T) {
	m := NewManager()
	m.SetAutoCloseTimings(80*time.Millisecond, time.Hour)
	tn := registerTestTunnel(m, "t1", "vnc", "tok")
	if err := m.SetTunnelAutoClose("t1", true); err != nil {
		t.Fatal(err)
	}

	tn.clientAttached()
	tn.clientDetached()
	lc := tn.Lifecycle()
	if lc.CloseAt == nil || time.Until(*lc.CloseAt) > 80*time.Millisecond {
		t.Fatalf("expected a grace close within 80ms, got %+v", lc)
	}

	// A new client within the grace cancels it.
	time.Sleep(20 * time.Millisecond)
	tn.clientAttached()
	if lc := tn.Lifecycle(); lc.CloseAt != nil {
		t.Fatalf("attach must cancel the close: %+v", lc)
	}
	time.Sleep(150 * time.Millisecond)
	if !registered(m, "t1") {
		t.Fatal("tunnel closed although a client was attached")
	}

	// Once that client leaves too, the grace runs out and the tunnel closes.
	tn.clientDetached()
	waitFor(t, time.Second, "grace close", func() bool { return !registered(m, "t1") })
}

func TestAutoCloseNeverConnected(t *testing.T) {
	m := NewManager()
	m.SetAutoCloseTimings(time.Hour, 60*time.Millisecond)
	registerTestTunnel(m, "auto", "vnc", "tok")
	if err := m.SetTunnelAutoClose("auto", true); err != nil {
		t.Fatal(err)
	}
	registerTestTunnel(m, "manual", "vnc", "tok")
	t.Cleanup(func() { _ = m.CloseTunnel("manual") })

	waitFor(t, time.Second, "never-connected close", func() bool { return !registered(m, "auto") })
	if !registered(m, "manual") {
		t.Fatal("a tunnel without auto-close must not be closed by the never-connected window")
	}
}

func TestIdleTimeoutClosesAnyTunnel(t *testing.T) {
	m := NewManager()
	tn := registerTestTunnel(m, "t1", "vnc", "tok")
	if lc := tn.Lifecycle(); lc.CloseAt == nil || time.Until(*lc.CloseAt) < 29*time.Minute || time.Until(*lc.CloseAt) > 30*time.Minute {
		t.Fatalf("default idle timeout must schedule a close 30m out, got %+v", lc)
	}

	m.SetIdleTimeout(0)
	if lc := tn.Lifecycle(); lc.CloseAt != nil {
		t.Fatalf("idle timeout 0 must not schedule a close, got %+v", lc)
	}

	// Never closes while a client is attached, auto-close or not.
	tn.clientAttached()
	m.SetIdleTimeout(60 * time.Millisecond)
	time.Sleep(120 * time.Millisecond)
	if !registered(m, "t1") {
		t.Fatal("idle timeout fired while a client was attached")
	}
	tn.clientDetached()
	waitFor(t, time.Second, "idle-timeout close", func() bool { return !registered(m, "t1") })
}

// "Close Window (Leave Tunnel Open)" switches auto-close off: the pending
// close is cancelled and only the idle timeout remains.
func TestLeaveTunnelOpenDisablesAutoClose(t *testing.T) {
	m := NewManager()
	m.SetIdleTimeout(0)
	m.SetAutoCloseTimings(50*time.Millisecond, time.Hour)
	if err := m.SetTunnelAutoClose("nope", false); err == nil {
		t.Fatal("expected an error for an unknown tunnel")
	}

	tn := registerTestTunnel(m, "t1", "vnc", "tok")
	t.Cleanup(func() { _ = m.CloseTunnel("t1") })
	if err := m.SetTunnelAutoClose("t1", true); err != nil {
		t.Fatal(err)
	}
	tn.clientAttached()
	// The window closes: Leave-Tunnel-Open turns auto-close off first, then
	// the client goes away.
	if err := m.SetTunnelAutoClose("t1", false); err != nil {
		t.Fatal(err)
	}
	tn.clientDetached()
	if lc := tn.Lifecycle(); lc.AutoClose || lc.CloseAt != nil {
		t.Fatalf("lifecycle = %+v, want auto-close off and nothing scheduled", lc)
	}
	time.Sleep(120 * time.Millisecond)
	if !registered(m, "t1") {
		t.Fatal("tunnel left open was auto-closed")
	}

	// The idle timeout still applies to it.
	m.SetIdleTimeout(40 * time.Millisecond)
	waitFor(t, time.Second, "idle-timeout close", func() bool { return !registered(m, "t1") })
}

// Switching auto-close on for a client-less tunnel starts the grace from
// now, even though its last client left earlier.
func TestSetTunnelAutoCloseStartsFreshGrace(t *testing.T) {
	m := NewManager()
	m.SetIdleTimeout(0)
	m.SetAutoCloseTimings(time.Hour, time.Hour)
	tn := registerTestTunnel(m, "t1", "vnc", "tok")
	t.Cleanup(func() { _ = m.CloseTunnel("t1") })
	tn.clientAttached()
	tn.clientDetached()
	if lc := tn.Lifecycle(); lc.CloseAt != nil || lc.AutoClose {
		t.Fatalf("no close expected without auto-close: %+v", lc)
	}
	time.Sleep(10 * time.Millisecond)
	before := time.Now()
	if err := m.SetTunnelAutoClose("t1", true); err != nil {
		t.Fatal(err)
	}
	if lc := tn.Lifecycle(); !lc.AutoClose || lc.CloseAt == nil || lc.CloseAt.Before(before.Add(time.Hour)) {
		t.Fatalf("expected a grace close an hour from now: %+v", lc)
	}
}

func TestCloseAndFailStopLifecycleTimers(t *testing.T) {
	m := NewManager()
	m.SetAutoCloseTimings(time.Hour, time.Hour)
	closed := registerTestTunnel(m, "closed", "vnc", "tok")
	failed := registerTestTunnel(m, "failed", "vnc", "tok")
	for _, id := range []string{"closed", "failed"} {
		if err := m.SetTunnelAutoClose(id, true); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.CloseTunnel("closed"); err != nil {
		t.Fatal(err)
	}
	m.FailTunnel("failed", fmt.Errorf("boom"))
	t.Cleanup(func() { _ = m.CloseTunnel("failed") })

	for _, tn := range []*Tunnel{closed, failed} {
		tn.lifeMu.Lock()
		timer, closeAt, isClosed := tn.life.timer, tn.life.closeAt, tn.life.closed
		tn.lifeMu.Unlock()
		if timer != nil || !closeAt.IsZero() || !isClosed {
			t.Fatalf("%s: timer=%v closeAt=%v closed=%v, want the timer stopped", tn.ID, timer, closeAt, isClosed)
		}
		// A late client can't re-arm it.
		tn.clientAttached()
		tn.clientDetached()
		if lc := tn.Lifecycle(); lc.CloseAt != nil {
			t.Fatalf("%s: close re-armed after close/fail: %+v", tn.ID, lc)
		}
	}
	if !registered(m, "failed") {
		t.Fatal("a failed tunnel stays listed for the UI")
	}
}

func TestReuseTunnel(t *testing.T) {
	m := NewManager()
	m.SetIdleTimeout(0)
	m.SetAutoCloseTimings(50*time.Millisecond, time.Hour)
	tn := registerTestTunnel(m, "t1", "vnc", "tok")
	t.Cleanup(func() { _ = m.CloseTunnel("t1") })
	_ = m.SetTunnelAutoClose("t1", true)
	tn.clientAttached()
	tn.clientDetached() // grace close pending

	q := TunnelQuery{NodeID: "n1", Hosts: []string{"10.0.0.5"}, Port: 5900, Protocol: "vnc", Token: "tok"}
	got, ok := m.ReuseTunnel(q, nil)
	if !ok || got != tn {
		t.Fatalf("ReuseTunnel = %v, %v", got, ok)
	}
	// The pending grace is replaced by a fresh never-connected window.
	if lc := tn.Lifecycle(); !lc.AutoClose || lc.CloseAt == nil || time.Until(*lc.CloseAt) < 59*time.Minute {
		t.Fatalf("reuse must cancel the pending grace close: %+v", lc)
	}
	time.Sleep(100 * time.Millisecond)
	if !registered(m, "t1") {
		t.Fatal("tunnel was closed by the grace timer reuse should have cancelled")
	}

	// autoClose true never switches an existing false on; false switches off.
	f, tr := false, true
	if _, ok := m.ReuseTunnel(q, &f); !ok || tn.AutoClose() {
		t.Fatal("autoClose=false must switch auto-close off")
	}
	if _, ok := m.ReuseTunnel(q, &tr); !ok || tn.AutoClose() {
		t.Fatal("autoClose=true must leave an existing false alone")
	}

	for name, bad := range map[string]TunnelQuery{
		"other node":      {NodeID: "n2", Hosts: q.Hosts, Port: 5900, Protocol: "vnc", Token: "tok"},
		"other host":      {NodeID: "n1", Hosts: []string{"10.0.0.6"}, Port: 5900, Protocol: "vnc", Token: "tok"},
		"other port":      {NodeID: "n1", Hosts: q.Hosts, Port: 5901, Protocol: "vnc", Token: "tok"},
		"vnc-tcp for vnc": {NodeID: "n1", Hosts: q.Hosts, Port: 5900, Protocol: "vnc-tcp", Token: "tok"},
		"re-minted token": {NodeID: "n1", Hosts: q.Hosts, Port: 5900, Protocol: "vnc", Token: "new-tok"},
	} {
		if _, ok := m.ReuseTunnel(bad, nil); ok {
			t.Errorf("%s: must not reuse", name)
		}
	}

	// A failed tunnel is never reused.
	m.FailTunnel("t1", fmt.Errorf("boom"))
	if _, ok := m.ReuseTunnel(q, nil); ok {
		t.Fatal("failed tunnel must not be reused")
	}
}

// A vnc-tcp tunnel is reused for vnc-tcp only (the reverse of the vnc case).
func TestReuseTunnelVncTcp(t *testing.T) {
	m := NewManager()
	m.SetIdleTimeout(0)
	tn := registerTestTunnel(m, "raw", "vnc-tcp", "tok")
	t.Cleanup(func() { _ = m.CloseTunnel("raw") })
	q := TunnelQuery{NodeID: "n1", Hosts: []string{"10.0.0.5"}, Port: 5900, Token: "tok"}
	q.Protocol = "vnc"
	if _, ok := m.ReuseTunnel(q, nil); ok {
		t.Fatal("a vnc-tcp tunnel must not be reused for vnc")
	}
	q.Protocol = "vnc-tcp"
	if got, ok := m.ReuseTunnel(q, nil); !ok || got != tn {
		t.Fatal("a vnc-tcp tunnel must be reused for vnc-tcp")
	}
}

// A tunnel a lifecycle timer is closing (marked closed, not yet removed from
// the registry) is never claimed, by query or by ID.
func TestReuseTunnelSkipsClosingTunnel(t *testing.T) {
	m := NewManager()
	m.SetIdleTimeout(0)
	tn := registerTestTunnel(m, "t1", "vnc", "tok")
	t.Cleanup(func() { _ = m.CloseTunnel("t1") })
	tn.lifeMu.Lock()
	tn.life.closed = true // the state between lifeTimerFired and CloseTunnel
	tn.lifeMu.Unlock()

	if _, ok := m.ReuseTunnel(TunnelQuery{NodeID: "n1", Hosts: []string{"10.0.0.5"}, Port: 5900, Protocol: "vnc", Token: "tok"}, nil); ok {
		t.Fatal("closing tunnel reused by query")
	}
	if _, ok := m.ReuseTunnel(TunnelQuery{ID: "t1", NodeID: "n1"}, nil); ok {
		t.Fatal("closing tunnel reused by ID")
	}
}

// Reuse returns the newest matching tunnel.
func TestReuseTunnelPrefersNewest(t *testing.T) {
	m := NewManager()
	m.SetIdleTimeout(0)
	old := registerTestTunnel(m, "old", "vnc", "tok")
	old.CreatedAt = time.Now().Add(-time.Minute)
	registerTestTunnel(m, "new", "vnc", "tok")
	t.Cleanup(func() { _ = m.CloseTunnel("old"); _ = m.CloseTunnel("new") })
	got, ok := m.ReuseTunnel(TunnelQuery{NodeID: "n1", Hosts: []string{"10.0.0.5"}, Port: 5900, Protocol: "vnc", Token: "tok"}, nil)
	if !ok || got.ID != "new" {
		t.Fatalf("ReuseTunnel = %v, %v; want the newest tunnel", got, ok)
	}
}
