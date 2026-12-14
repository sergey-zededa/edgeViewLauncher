package session

import (
	"net"
	"sync"
	"testing"
	"time"

	"edgeViewLauncher/internal/zededa"

	"github.com/gorilla/websocket"
)

// openProtoTestTunnel is openTestTunnel for any proxy protocol ("ssh", "tcp",
// "vnc-tcp" use the TCP accept loop, "vnc" the websocket server).
func openProtoTestTunnel(t *testing.T, m *Manager, d *fakeTunnelDispatcher, protocol string, inst int) (*Tunnel, string) {
	t.Helper()
	ws, _, err := websocket.DefaultDialer.Dial(d.url, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	d.next(t, 2*time.Second)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	addr := listener.Addr().String()
	cfg := &zededa.SessionConfig{URL: d.url, Token: "header.payload.signature", Key: slotTestKey, MaxInst: 3, InstID: 1}
	_, id, err := m.finalizeTunnel(listener, ws, cfg, "n1", "10.0.0.5:5900", protocol, "203.0.113.7", inst)
	if err != nil {
		t.Fatalf("finalizeTunnel: %v", err)
	}
	tunnel, ok := m.GetTunnel(id)
	if !ok {
		t.Fatalf("tunnel %s not registered", id)
	}
	t.Cleanup(func() { _ = m.CloseTunnel(id) })
	return tunnel, addr
}

func waitClients(t *testing.T, tunnel *Tunnel, want int) {
	t.Helper()
	waitFor(t, 2*time.Second, "ActiveClients to settle", func() bool { return tunnel.ActiveClients() == want })
}

func TestTunnelCountsTCPClients(t *testing.T) {
	d := newFakeTunnelDispatcher(t, nil)
	m := NewManager()
	tunnel, addr := openProtoTestTunnel(t, m, d, "ssh", 2)
	if tunnel.token != "header.payload.signature" {
		t.Fatalf("tunnel token = %q, want the session token it was won under", tunnel.token)
	}
	if got := tunnel.ActiveClients(); got != 0 {
		t.Fatalf("new tunnel ActiveClients = %d, want 0", got)
	}

	c1, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	waitClients(t, tunnel, 1)
	c2, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	waitClients(t, tunnel, 2)

	c1.Close()
	waitClients(t, tunnel, 1)
	c2.Close()
	waitClients(t, tunnel, 0)
}

func TestTunnelCountsVNCWebsocketClients(t *testing.T) {
	d := newFakeTunnelDispatcher(t, nil)
	m := NewManager()
	tunnel, addr := openProtoTestTunnel(t, m, d, "vnc", 1)

	c, _, err := websocket.DefaultDialer.Dial("ws://"+addr+"/", nil)
	if err != nil {
		t.Fatalf("dial VNC websocket: %v", err)
	}
	waitClients(t, tunnel, 1)
	c.Close()
	waitClients(t, tunnel, 0)
}

func TestTunnelClientCounterIsConcurrencySafe(t *testing.T) {
	tun := &Tunnel{}
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tun.clientAttached()
			_ = tun.ActiveClients()
			tun.clientDetached()
		}()
	}
	wg.Wait()
	if got := tun.ActiveClients(); got != 0 {
		t.Fatalf("ActiveClients = %d, want 0", got)
	}
	// A stray detach never drives the count negative.
	tun.clientDetached()
	if got := tun.ActiveClients(); got != 0 {
		t.Fatalf("ActiveClients after extra detach = %d, want 0", got)
	}
}
