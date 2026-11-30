package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"edgeViewLauncher/internal/session"
	"edgeViewLauncher/internal/zededa"

	"github.com/gorilla/mux"
)

// newReuseApp returns an App on a real session.Manager with a cached session
// for node1 and an active VNC tunnel t1 (localhost:4242 -> 10.0.0.1:5900).
func newReuseApp(t *testing.T) (*App, *session.Manager, *fakeZededaClient) {
	t.Helper()
	mgr := session.NewManager()
	mgr.SetIdleTimeout(0)
	mgr.StoreCachedSession("node1", &zededa.SessionConfig{URL: "wss://x", Token: "tok"}, 0, "", time.Now().Add(time.Hour))
	mgr.RegisterTunnel(&session.Tunnel{
		ID: "t1", NodeID: "node1", TargetIP: "10.0.0.1:5900", TargetPort: 5900,
		Type: "VNC", Protocol: "vnc", Status: "active", LocalPort: 4242, CreatedAt: time.Now(),
	})
	t.Cleanup(func() {
		for _, tn := range mgr.GetAllTunnels() {
			_ = mgr.CloseTunnel(tn.ID)
		}
	})
	client := &fakeZededaClient{}
	return newTestApp(client, mgr), mgr, client
}

func TestStartTunnelOpts_ReusesExistingTunnelAndCancelsPendingClose(t *testing.T) {
	a, mgr, client := newReuseApp(t)
	mgr.SetAutoCloseTimings(time.Hour, 80*time.Millisecond)
	if err := a.SetTunnelAutoClose("t1", true); err != nil {
		t.Fatal(err)
	}
	tn, _ := mgr.GetTunnel("t1")
	first := tn.Lifecycle().CloseAt
	if first == nil {
		t.Fatal("expected a pending never-connected close")
	}

	time.Sleep(40 * time.Millisecond)
	on := true
	res, err := a.StartTunnelOpts("node1", "10.0.0.1", 5900, "", &on)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Reused || res.TunnelID != "t1" || res.Port != 4242 || !res.AutoClose {
		t.Fatalf("result = %+v, want reuse of t1", res)
	}
	if second := tn.Lifecycle().CloseAt; second == nil || !second.After(*first) {
		t.Fatalf("reuse must restart the never-connected window: before %v, after %v", first, second)
	}
	time.Sleep(60 * time.Millisecond) // past the original deadline
	if _, ok := mgr.GetTunnel("t1"); !ok {
		t.Fatal("reused tunnel was closed by the replaced timer")
	}
	if client.initSessionScript != "" || client.edgeStatusCalls != 0 {
		t.Fatal("reuse must not touch the controller")
	}

	// An explicit autoClose=false (non-window consumer) switches it off.
	off := false
	res, err = a.StartTunnelOpts("node1", "10.0.0.1", 5900, "vnc", &off)
	if err != nil || !res.Reused || res.AutoClose {
		t.Fatalf("result = %+v, err %v; want reuse with auto-close off", res, err)
	}
	if lc := tn.Lifecycle(); lc.AutoClose || lc.CloseAt != nil {
		t.Fatalf("lifecycle = %+v, want auto-close off and nothing scheduled", lc)
	}
}

// vnc (websocket) and vnc-tcp (raw TCP) tunnels serve different clients, so
// one is never handed out for the other: a vnc-tcp request next to an open
// vnc tunnel to the same target opens its own.
func TestStartTunnelOpts_VncTcpDoesNotReuseVnc(t *testing.T) {
	_, mgr, _ := newReuseApp(t)
	sess := &creatingSessions{Manager: mgr}
	a := newTestApp(&fakeZededaClient{}, sess)

	res, err := a.StartTunnelOpts("node1", "10.0.0.1", 5900, "vnc-tcp", nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Reused || res.TunnelID == "t1" || sess.created() != 1 {
		t.Fatalf("result = %+v (StartProxy calls %d), want a new vnc-tcp tunnel", res, sess.created())
	}
	// The vnc tunnel is still reused for vnc.
	if res, err := a.StartTunnelOpts("node1", "10.0.0.1", 5900, "vnc", nil); err != nil || !res.Reused || res.TunnelID != "t1" {
		t.Fatalf("vnc result = %+v, err %v; want reuse of t1", res, err)
	}
}

func TestStartTunnelOpts_ConcurrentRequestsShareOneTunnel(t *testing.T) {
	a, mgr, _ := newReuseApp(t)
	var wg sync.WaitGroup
	ids := make([]string, 8)
	for i := range ids {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			res, err := a.StartTunnelOpts("node1", "10.0.0.1", 5900, "vnc", nil)
			if err != nil {
				t.Error(err)
				return
			}
			ids[i] = res.TunnelID
		}(i)
	}
	wg.Wait()
	for _, id := range ids {
		if id != "t1" {
			t.Fatalf("got tunnel %q, want every request to reuse t1", id)
		}
	}
	if n := len(mgr.ListTunnels("node1")); n != 1 {
		t.Fatalf("%d tunnels, want 1", n)
	}
}

// Two concurrent starts for the same new target create exactly one tunnel:
// the per-target lock makes the second wait and then reuse the first's.
func TestStartTunnelOpts_ConcurrentNewTargetCreatesOneTunnel(t *testing.T) {
	mgr := session.NewManager()
	mgr.SetIdleTimeout(0)
	mgr.StoreCachedSession("node1", &zededa.SessionConfig{URL: "wss://x", Token: "tok"}, 0, "", time.Now().Add(time.Hour))
	t.Cleanup(func() {
		for _, tn := range mgr.GetAllTunnels() {
			_ = mgr.CloseTunnel(tn.ID)
		}
	})
	sess := &creatingSessions{Manager: mgr}
	a := newTestApp(&fakeZededaClient{}, sess)

	var wg sync.WaitGroup
	ids := make([]string, 6)
	for i := range ids {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			on := true
			res, err := a.StartTunnelOpts("node1", "10.0.0.9", 22, "ssh", &on)
			if err != nil {
				t.Error(err)
				return
			}
			ids[i] = res.TunnelID
		}(i)
	}
	wg.Wait()
	if n := sess.created(); n != 1 {
		t.Fatalf("StartProxy called %d times, want 1", n)
	}
	for _, id := range ids {
		if id != ids[0] || id == "" {
			t.Fatalf("tunnel ids = %v, want all the same", ids)
		}
	}
	if n := len(mgr.ListTunnels("node1")); n != 1 {
		t.Fatalf("%d tunnels, want 1", n)
	}
}

// creatingSessions is a real session.Manager whose StartProxy registers a
// websocket-less tunnel instead of dialling EdgeView.
type creatingSessions struct {
	*session.Manager
	mu    sync.Mutex
	calls int
}

func (c *creatingSessions) created() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.calls
}

func (c *creatingSessions) StartProxy(_ context.Context, cfg *zededa.SessionConfig, nodeID, target, protocol string, _ func(string)) (int, string, error) {
	c.mu.Lock()
	c.calls++
	n := c.calls
	c.mu.Unlock()
	time.Sleep(30 * time.Millisecond) // let the other requests pile up
	host, port := target, 0
	if i := strings.LastIndex(target, ":"); i >= 0 {
		host = target[:i]
		port, _ = strconv.Atoi(target[i+1:])
	}
	id := fmt.Sprintf("created-%d", n)
	c.Manager.RegisterTunnel(&session.Tunnel{
		ID: id, NodeID: nodeID, TargetIP: host + ":" + strconv.Itoa(port), TargetPort: port,
		Type: strings.ToUpper(protocol), Protocol: protocol, Status: "active", LocalPort: 6000 + n, CreatedAt: time.Now(),
	})
	return 6000 + n, id, nil
}

func TestStartTunnelOpts_NewTunnelGetsAutoClose(t *testing.T) {
	cfg := &zededa.SessionConfig{URL: "wss://example", Token: "tok"}
	fakeSess := &fakeSessionManager{
		cached:         map[string]*session.CachedSession{"nodeA": {Config: cfg, ExpiresAt: time.Now().Add(time.Hour)}},
		startProxyPort: 60001,
		startProxyID:   "tunnel-new",
	}
	a := newTestApp(&fakeZededaClient{}, fakeSess)

	on := true
	res, err := a.StartTunnelOpts("nodeA", "10.0.0.1", 5900, "", &on)
	if err != nil {
		t.Fatal(err)
	}
	if res.Reused || !res.AutoClose || res.TunnelID != "tunnel-new" {
		t.Fatalf("result = %+v", res)
	}
	if len(fakeSess.autoCloseSet) != 1 || fakeSess.autoCloseSet[0] != "tunnel-new=true" {
		t.Fatalf("auto-close calls = %v", fakeSess.autoCloseSet)
	}

	// Absent autoClose: a new tunnel stays without auto-close.
	fakeSess.autoCloseSet = nil
	res, err = a.StartTunnelOpts("nodeA", "10.0.0.1", 5900, "", nil)
	if err != nil || res.AutoClose || len(fakeSess.autoCloseSet) != 0 {
		t.Fatalf("result = %+v, err %v, calls %v", res, err, fakeSess.autoCloseSet)
	}
}

func TestConnectToNode_InAppTunnelAutoCloses(t *testing.T) {
	fakeSess := &fakeSessionManager{
		cached:         map[string]*session.CachedSession{"node1": {Config: &zededa.SessionConfig{URL: "wss://x"}, ExpiresAt: time.Now().Add(time.Hour)}},
		startProxyPort: 60010,
		startProxyID:   "tunnel-ssh",
	}
	a := newTestApp(&fakeZededaClient{}, fakeSess)

	res, err := a.ConnectToNodeOpts("node1", true, "")
	if err != nil {
		t.Fatal(err)
	}
	if !res.AutoClose || res.Reused || res.TunnelID != "tunnel-ssh" {
		t.Fatalf("in-app result = %+v", res)
	}

	fakeSess.autoCloseSet = nil
	if res, err = a.ConnectToNodeOpts("node1", false, ""); err != nil || res.AutoClose || len(fakeSess.autoCloseSet) != 0 {
		t.Fatalf("native result = %+v, err %v, calls %v", res, err, fakeSess.autoCloseSet)
	}
}

func TestConnectToNode_InAppReusesSSHTunnel(t *testing.T) {
	mgr := session.NewManager()
	mgr.SetIdleTimeout(0)
	mgr.StoreCachedSession("node1", &zededa.SessionConfig{URL: "wss://x", Token: "tok"}, 0, "", time.Now().Add(time.Hour))
	mgr.RegisterTunnel(&session.Tunnel{
		ID: "ssh1", NodeID: "node1", TargetIP: "192.168.1.10:22", TargetPort: 22,
		Type: "SSH", Protocol: "ssh", Status: "active", LocalPort: 9001, CreatedAt: time.Now(),
	})
	t.Cleanup(func() { _ = mgr.CloseTunnel("ssh1") })
	a := newTestApp(&fakeZededaClient{}, mgr)

	res, err := a.ConnectToNodeOpts("node1", true, "192.168.1.10")
	if err != nil {
		t.Fatal(err)
	}
	if !res.Reused || res.TunnelID != "ssh1" || res.Port != 9001 {
		t.Fatalf("result = %+v, want reuse of ssh1", res)
	}
	// The tunnel was a native one (auto-close off): an in-app consumer
	// doesn't switch it on.
	if res.AutoClose {
		t.Fatal("reuse with autoClose=true must not switch an existing false on")
	}
}

// TestConnectToNode_CachedTunnelClosingIsNotReused: a cached tunnel that is
// being closed (ReuseTunnel refuses it) must not be handed to the native
// terminal; a fresh proxy is started instead.
func TestConnectToNode_CachedTunnelClosingIsNotReused(t *testing.T) {
	fakeSess := &fakeSessionManager{
		cached: map[string]*session.CachedSession{
			"node1": {
				Config:    &zededa.SessionConfig{URL: "wss://example"},
				Port:      55780,
				TunnelID:  "tunnel-cached",
				ExpiresAt: time.Now().Add(time.Hour),
			},
		},
		tunnels: map[string]*session.Tunnel{
			"tunnel-cached": {ID: "tunnel-cached", NodeID: "node1", LocalPort: 55780, Status: "active"},
		},
		reuseRefused:   map[string]bool{"tunnel-cached": true},
		startProxyPort: 60000,
		startProxyID:   "tunnel-fresh",
	}
	a := newTestApp(&fakeZededaClient{}, fakeSess)

	port, tunnelID, err := a.ConnectToNode("node1", false, "")
	if err != nil {
		t.Fatalf("ConnectToNode: %v", err)
	}
	if port != 60000 || tunnelID != "tunnel-fresh" {
		t.Fatalf("got %d/%q, want the fresh proxy 60000/tunnel-fresh", port, tunnelID)
	}
}

// The cached-port path claims the tunnel on the real manager: a pending
// auto-close is pushed back and switched off for the native terminal.
func TestConnectToNode_CachedTunnelClaimedOnRealManager(t *testing.T) {
	mgr := session.NewManager()
	mgr.SetIdleTimeout(0)
	mgr.SetAutoCloseTimings(time.Hour, 50*time.Millisecond)
	mgr.RegisterTunnel(&session.Tunnel{
		ID: "ssh1", NodeID: "node1", TargetIP: "127.0.0.1:22", TargetPort: 22,
		Type: "SSH", Protocol: "ssh", Status: "active", LocalPort: 9002, CreatedAt: time.Now(),
	})
	t.Cleanup(func() { _ = mgr.CloseTunnel("ssh1") })
	if err := mgr.SetTunnelAutoClose("ssh1", true); err != nil {
		t.Fatal(err)
	}
	mgr.StoreCachedSession("node1", &zededa.SessionConfig{URL: "wss://x", Token: "tok"}, 9002, "ssh1", time.Now().Add(time.Hour))
	a := newTestApp(&fakeZededaClient{}, mgr)

	res, err := a.ConnectToNodeOpts("node1", false, "")
	if err != nil {
		t.Fatal(err)
	}
	if !res.Reused || res.TunnelID != "ssh1" || res.Port != 9002 || res.AutoClose {
		t.Fatalf("result = %+v, want ssh1 reused with auto-close off", res)
	}
	time.Sleep(100 * time.Millisecond)
	if _, ok := mgr.GetTunnel("ssh1"); !ok {
		t.Fatal("claimed tunnel was closed by its old never-connected timer")
	}
}

func TestHandleStartTunnel_ReuseResponse(t *testing.T) {
	a, _, _ := newReuseApp(t)
	hs := &HTTPServer{app: a}
	rr := httptest.NewRecorder()
	hs.handleStartTunnel(rr, httptest.NewRequest(http.MethodPost, "/api/start-tunnel",
		strings.NewReader(`{"nodeId":"node1","targetIP":"10.0.0.1","targetPort":5900,"protocol":"vnc","autoClose":true}`)))
	if rr.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rr.Code, rr.Body.String())
	}
	if want := `"data":{"port":4242,"tunnelId":"t1","reused":true,"autoClose":false}`; !strings.Contains(rr.Body.String(), want) {
		t.Fatalf("body %s, want %s", rr.Body.String(), want)
	}
}

func TestHandleSetTunnelAutoClose(t *testing.T) {
	a, mgr, _ := newReuseApp(t)
	mgr.SetAutoCloseTimings(time.Hour, time.Hour)
	hs := &HTTPServer{app: a}
	router := mux.NewRouter()
	router.NewRoute().Path("/api/tunnel/{id}/auto-close").Methods("POST").HandlerFunc(hs.handleSetTunnelAutoClose)

	do := func(id, body string) *httptest.ResponseRecorder {
		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/api/tunnel/"+id+"/auto-close", strings.NewReader(body)))
		return rr
	}

	rr := do("t1", `{"autoClose":true}`)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"data":{"autoClose":true,"tunnelId":"t1"}`) {
		t.Fatalf("enable: %d %s", rr.Code, rr.Body.String())
	}
	tn, _ := mgr.GetTunnel("t1")
	if lc := tn.Lifecycle(); !lc.AutoClose || lc.CloseAt == nil {
		t.Fatalf("lifecycle after enable = %+v", lc)
	}

	// "Close Window (Leave Tunnel Open)": switch it off, nothing scheduled.
	rr = do("t1", `{"autoClose":false}`)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"autoClose":false`) {
		t.Fatalf("disable: %d %s", rr.Code, rr.Body.String())
	}
	if lc := tn.Lifecycle(); lc.AutoClose || lc.CloseAt != nil {
		t.Fatalf("lifecycle after disable = %+v", lc)
	}

	for name, rr := range map[string]*httptest.ResponseRecorder{
		"unknown id":        do("nope", `{"autoClose":true}`),
		"missing autoClose": do("t1", `{}`),
	} {
		if rr.Code == http.StatusOK || !strings.Contains(rr.Body.String(), `"success":false`) {
			t.Errorf("%s: %d %s", name, rr.Code, rr.Body.String())
		}
	}
}

func TestHandleListTunnels_AutoCloseField(t *testing.T) {
	a, mgr, _ := newReuseApp(t)
	mgr.SetAutoCloseTimings(time.Hour, time.Hour)
	if err := a.SetTunnelAutoClose("t1", true); err != nil {
		t.Fatal(err)
	}
	hs := &HTTPServer{app: a}
	rr := httptest.NewRecorder()
	hs.handleListTunnels(rr, httptest.NewRequest(http.MethodGet, "/api/tunnels?nodeId=node1", nil))

	var resp struct {
		Data []map[string]interface{} `json:"data"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil || len(resp.Data) != 1 {
		t.Fatalf("body %s, err %v", rr.Body.String(), err)
	}
	got := resp.Data[0]
	if got["TargetPort"] != float64(5900) || got["AutoClose"] != true || got["ActiveClients"] != float64(0) {
		t.Fatalf("tunnel info = %v", got)
	}
}
