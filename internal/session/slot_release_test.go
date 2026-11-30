package session

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"edgeViewLauncher/internal/zededa"

	"github.com/gorilla/websocket"
)

const slotTestKey = "slot-test-key"

// waitFor polls cond until it holds or the timeout elapses.
func waitFor(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %v waiting for %s", timeout, what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// dispatcherConn is one websocket the fake dispatcher accepted.
type dispatcherConn struct {
	hostname string      // X-Hostname the client dialled with (carries "-inst-N")
	gone     chan error  // the server-side read error once the client side is gone
	texts    chan string // unwrapped text messages the client sent, in order
}

// fakeDispatcher is an httptest EdgeView dispatcher. Probe requests get a 404
// (no probe support: the client falls back to the short token hash); every
// websocket is handed to onConn together with its index (0-based), then the
// server reads until the client goes away and reports the read error.
type fakeTunnelDispatcher struct {
	url   string
	conns chan *dispatcherConn
}

func newFakeTunnelDispatcher(t *testing.T, onConn func(n int, c *websocket.Conn) bool) *fakeTunnelDispatcher {
	t.Helper()
	d := &fakeTunnelDispatcher{conns: make(chan *dispatcherConn, 16)}
	var mu sync.Mutex
	n := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Session-Probe") == "true" {
			http.NotFound(w, r)
			return
		}
		c, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		mu.Lock()
		idx := n
		n++
		mu.Unlock()
		dc := &dispatcherConn{hostname: r.Header.Get("X-Hostname"), gone: make(chan error, 1), texts: make(chan string, 16)}
		d.conns <- dc
		if onConn != nil && !onConn(idx, c) {
			return // handler dropped the connection itself
		}
		// Never send anything; record the client's text messages and notice
		// when it leaves.
		for {
			mt, msg, err := c.ReadMessage()
			if err != nil {
				dc.gone <- err
				return
			}
			if mt == websocket.TextMessage {
				if payload, err := unwrapMessage(msg, slotTestKey, false); err == nil {
					select {
					case dc.texts <- string(payload):
					default:
					}
				}
			}
		}
	}))
	t.Cleanup(srv.Close)
	d.url = "ws" + strings.TrimPrefix(srv.URL, "http")
	return d
}

func (d *fakeTunnelDispatcher) next(t *testing.T, timeout time.Duration) *dispatcherConn {
	t.Helper()
	select {
	case c := <-d.conns:
		return c
	case <-time.After(timeout):
		t.Fatalf("dispatcher saw no connection within %v", timeout)
		return nil
	}
}

// waitGone asserts the server observes the client's websocket going away
// within timeout, and returns the read error it saw.
func (c *dispatcherConn) waitGone(t *testing.T, timeout time.Duration) error {
	t.Helper()
	select {
	case err := <-c.gone:
		return err
	case <-time.After(timeout):
		t.Fatalf("dispatcher websocket still open %v after the tunnel was closed", timeout)
		return nil
	}
}

// openTestTunnel dials the fake dispatcher and wires a real tunnel around it
// with finalizeTunnel (reader, keepalive and accept loop all running), as if
// its probe had won instance slot inst.
func openTestTunnel(t *testing.T, m *Manager, d *fakeTunnelDispatcher, inst int) (*Tunnel, *dispatcherConn, string) {
	t.Helper()
	ws, _, err := websocket.DefaultDialer.Dial(d.url, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	dc := d.next(t, 2*time.Second)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	addr := listener.Addr().String()
	cfg := &zededa.SessionConfig{URL: d.url, Token: "header.payload.signature", Key: slotTestKey, MaxInst: 3, InstID: 1}
	_, id, err := m.finalizeTunnel(listener, ws, cfg, "n1", "10.0.0.5:22", "ssh", "203.0.113.7", inst)
	if err != nil {
		t.Fatalf("finalizeTunnel: %v", err)
	}
	tunnel, ok := m.GetTunnel(id)
	if !ok {
		t.Fatalf("tunnel %s not registered", id)
	}
	// Let the reader get past its ctx check and block in ReadMessage — the
	// state an idle tunnel sits in, and the one the close has to break.
	time.Sleep(200 * time.Millisecond)
	return tunnel, dc, addr
}

// waitPortReleased asserts the tunnel's local port can be bound again.
func waitPortReleased(t *testing.T, addr string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		l, err := net.Listen("tcp", addr)
		if err == nil {
			l.Close()
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("local port %s still bound %v after the tunnel was closed: %v", addr, timeout, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestCloseTunnelClosesDispatcherWebsocket(t *testing.T) {
	d := newFakeTunnelDispatcher(t, nil)
	m := NewManager()
	tunnel, dc, addr := openTestTunnel(t, m, d, 2)
	if got := tunnel.InstID(); got != 2 {
		t.Fatalf("tunnel InstID = %d, want the winning slot 2", got)
	}

	if err := m.CloseTunnel(tunnel.ID); err != nil {
		t.Fatalf("CloseTunnel: %v", err)
	}
	err := dc.waitGone(t, time.Second)
	if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
		t.Errorf("dispatcher saw %v, want a normal close frame", err)
	}
	waitPortReleased(t, addr, time.Second)
}

// The dispatcher never tells the device its client left, so EVE keeps the
// slot's TCP server running and swallows the next client's tcp command
// tearing it down. Closing a tunnel must send +++tcpDone+++ first, as EVE's
// and zedcloud's clients do.
func TestCloseTunnelSendsTCPDoneBeforeClosing(t *testing.T) {
	d := newFakeTunnelDispatcher(t, nil)
	m := NewManager()
	tunnel, dc, _ := openTestTunnel(t, m, d, 1)

	if err := m.CloseTunnel(tunnel.ID); err != nil {
		t.Fatalf("CloseTunnel: %v", err)
	}
	err := dc.waitGone(t, time.Second)
	if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
		t.Errorf("dispatcher saw %v, want a normal close frame", err)
	}
	// texts is filled before the read that saw the close, so it is complete.
	var got []string
	for len(dc.texts) > 0 {
		got = append(got, <-dc.texts)
	}
	if len(got) == 0 || got[len(got)-1] != tcpDoneMessage {
		t.Errorf("text messages before close = %q, want the last to be %q", got, tcpDoneMessage)
	}
}

func TestFailTunnelClosesDispatcherWebsocket(t *testing.T) {
	d := newFakeTunnelDispatcher(t, nil)
	m := NewManager()
	tunnel, dc, addr := openTestTunnel(t, m, d, 1)

	m.FailTunnel(tunnel.ID, errors.New("boom"))
	err := dc.waitGone(t, time.Second)
	if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
		t.Errorf("dispatcher saw %v, want a normal close frame", err)
	}
	waitPortReleased(t, addr, time.Second)

	// A failed tunnel stays listed so the UI can report the failure.
	got, ok := m.GetTunnel(tunnel.ID)
	if !ok || got.Status != "failed" {
		t.Fatalf("failed tunnel should stay listed as failed, got ok=%v %+v", ok, got)
	}
}

// Closing a tunnel while its reconnect is waiting for tcpSetupOK must close
// the freshly dialled websocket instead of leaving it holding a slot. The
// reconnect must also dial the slot the tunnel won, not the shared config's.
func TestCloseTunnelDuringReconnectClosesNewWebsocket(t *testing.T) {
	gotCmd := make(chan struct{}, 1)
	d := newFakeTunnelDispatcher(t, func(n int, c *websocket.Conn) bool {
		if n == 0 {
			return false // drop the tunnel's first websocket: forces a reconnect
		}
		c.WriteMessage(websocket.TextMessage, []byte(clientIPMsg+"203.0.113.7"))
		c.ReadMessage() // the tcp/<target> command
		gotCmd <- struct{}{}
		return true // then never answer tcpSetupOK
	})
	m := NewManager()
	m.reconnectDelayOverride = time.Millisecond
	tunnel, _, _ := openTestTunnel(t, m, d, 2)

	second := d.next(t, 5*time.Second)
	if !strings.HasSuffix(second.hostname, "-inst-2") {
		t.Errorf("reconnect dialled as %q, want the tunnel's own slot 2", second.hostname)
	}
	select {
	case <-gotCmd:
	case <-time.After(5 * time.Second):
		t.Fatal("reconnect never sent its tcp command")
	}

	if err := m.CloseTunnel(tunnel.ID); err != nil {
		t.Fatalf("CloseTunnel: %v", err)
	}
	second.waitGone(t, time.Second)

	select {
	case extra := <-d.conns:
		t.Fatalf("closed tunnel dialled again (%q)", extra.hostname)
	case <-time.After(200 * time.Millisecond):
	}
}

// A reconnect that finds its slot busy moves to the next one and records it.
func TestReconnectMovesOffBusySlot(t *testing.T) {
	d := newFakeTunnelDispatcher(t, func(n int, c *websocket.Conn) bool {
		switch n {
		case 0:
			return false // force a reconnect
		case 1:
			c.WriteMessage(websocket.TextMessage, []byte("can't have more than 2 peers"))
			return false
		}
		c.WriteMessage(websocket.TextMessage, []byte(clientIPMsg+"203.0.113.7"))
		c.ReadMessage() // the tcp/<target> command
		sendWrappedMessage(c, []byte("+++tcpSetupOK+++"), slotTestKey, websocket.TextMessage, false)
		return true
	})
	m := NewManager()
	m.reconnectDelayOverride = time.Millisecond
	tunnel, _, _ := openTestTunnel(t, m, d, 3)

	busy := d.next(t, 5*time.Second)
	if !strings.HasSuffix(busy.hostname, "-inst-3") {
		t.Errorf("first reconnect dialled as %q, want slot 3", busy.hostname)
	}
	next := d.next(t, 5*time.Second)
	if !strings.HasSuffix(next.hostname, "-inst-1") {
		t.Errorf("second reconnect dialled as %q, want slot 1 (wrapped past MaxInst)", next.hostname)
	}
	waitFor(t, 2*time.Second, "tunnel to record slot 1", func() bool { return tunnel.InstID() == 1 })

	m.CloseTunnel(tunnel.ID)
	next.waitGone(t, time.Second)
}

// CloseTunnel and FailTunnel racing each other, the reader, the keepalive and
// a busy local client must neither deadlock nor race (run with -race).
func TestTunnelCloseRacesAreSafe(t *testing.T) {
	d := newFakeTunnelDispatcher(t, nil)
	m := NewManager()
	tunnel, dc, addr := openTestTunnel(t, m, d, 1)

	client, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial local port: %v", err)
	}
	defer client.Close()
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { // keeps handleSharedTunnelConnection writing under wsMu
		defer wg.Done()
		buf := []byte("payload")
		for {
			select {
			case <-stop:
				return
			default:
			}
			if _, err := client.Write(buf); err != nil {
				return
			}
			time.Sleep(time.Millisecond)
		}
	}()
	time.Sleep(300 * time.Millisecond) // let the client attach and send

	var closers sync.WaitGroup
	for i := 0; i < 4; i++ {
		closers.Add(2)
		go func() { defer closers.Done(); m.CloseTunnel(tunnel.ID) }()
		go func() { defer closers.Done(); m.FailTunnel(tunnel.ID, errors.New("race")) }()
	}
	done := make(chan struct{})
	go func() { closers.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("concurrent CloseTunnel/FailTunnel deadlocked")
	}
	dc.waitGone(t, time.Second)
	close(stop)
	client.Close()
	wg.Wait()
}

func TestRotateInstStaysWithinRegisteredSlots(t *testing.T) {
	cases := []struct{ inst, offset, max, want int }{
		{1, 1, 3, 2}, {2, 1, 3, 3}, {3, 1, 3, 1}, // wraps to 1, never 0
		{1, 0, 3, 1}, {1, 2, 3, 3}, // raceBatch offsets reach slot MaxInst
		{0, 1, 3, 1},               // stray 0 still lands on a real slot
		{0, 1, 1, 0}, {0, 5, 0, 0}, // single-instance: only slot 0
	}
	for _, c := range cases {
		if got := rotateInst(c.inst, c.offset, c.max); got != c.want {
			t.Errorf("rotateInst(%d,%d,%d) = %d, want %d", c.inst, c.offset, c.max, got, c.want)
		}
	}
	// Visiting every offset from slot 1 covers exactly 1..MaxInst.
	seen := map[int]bool{}
	for i := 0; i < 5; i++ {
		seen[rotateInst(1, i, 5)] = true
	}
	for s := 1; s <= 5; s++ {
		if !seen[s] {
			t.Errorf("slot %d never visited", s)
		}
	}
	if seen[0] {
		t.Error("slot 0 visited in multi-instance mode")
	}
}

func TestNextSlotWraps(t *testing.T) {
	ids := []int{1, 2, 3}
	for _, c := range []struct{ in, want int }{{1, 2}, {2, 3}, {3, 1}, {0, 1}} {
		if got := nextSlot(ids, c.in); got != c.want {
			t.Errorf("nextSlot(%v, %d) = %d, want %d", ids, c.in, got, c.want)
		}
	}
	if got := nextSlot([]int{0}, 0); got != 0 {
		t.Errorf("single-instance nextSlot = %d, want 0", got)
	}
}

// A connect whose ctx is cancelled while waiting for the dispatcher's first
// message must close the websocket and return promptly.
func TestConnectToEdgeViewHonoursContextDuringInitialRead(t *testing.T) {
	d := newFakeTunnelDispatcher(t, nil) // never sends the IP message
	ctx, cancel := context.WithCancel(context.Background())
	errc := make(chan error, 1)
	go func() {
		cfg := &zededa.SessionConfig{URL: d.url, Token: "header.payload.signature"}
		_, _, err := NewManager().connectToEdgeView(ctx, cfg, "test")
		errc <- err
	}()
	dc := d.next(t, 2*time.Second)
	cancel()
	select {
	case err := <-errc:
		if !errors.Is(err, context.Canceled) {
			t.Errorf("connectToEdgeView err = %v, want context.Canceled", err)
		}
	case <-time.After(time.Second):
		t.Fatal("connectToEdgeView ignored the cancelled context")
	}
	dc.waitGone(t, time.Second)
}
