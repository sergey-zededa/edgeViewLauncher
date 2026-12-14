package session

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func slotStates(sum *SlotSummary) map[int]SlotState {
	out := map[int]SlotState{}
	for _, s := range sum.Slots {
		out[s.Inst] = s.State
	}
	return out
}

func TestProbeSlotsMixedStatesFullHash(t *testing.T) {
	token := "header.payload.signature"
	d, cfg := newFakeDispatcher(t, map[string]string{
		tokenHash(token, 1, true): probeBusyMsg,
		tokenHash(token, 2, true): serverConnectedReply,
		// slot 3: not registered -> offline
	})
	cfg.MaxInst = 3
	m := NewManager()

	sum := m.ProbeSlots(context.Background(), cfg)
	if sum.MaxSessions != 3 || sum.InUse != 1 || sum.Free != 1 || sum.Offline != 1 || sum.Unknown != 0 {
		t.Fatalf("unexpected summary: %+v", sum)
	}
	want := []SlotInfo{{Inst: 1, State: SlotBusy}, {Inst: 2, State: SlotFree}, {Inst: 3, State: SlotOffline}}
	if len(sum.Slots) != len(want) {
		t.Fatalf("slots = %+v", sum.Slots)
	}
	for i, w := range want {
		got := sum.Slots[i]
		if got.Inst != w.Inst || got.State != w.State || got.Ours || got.Holders == nil || len(got.Holders) != 0 {
			t.Errorf("slot[%d] = %+v, want %+v with no holders", i, got, w)
		}
	}
	if sum.Ours != 0 {
		t.Errorf("Ours = %d, want 0 with no tunnels", sum.Ours)
	}
	if d.probeCount() == 0 {
		t.Fatal("expected probes")
	}
}

func TestProbeSlotsSingleInstanceUsesSlotZero(t *testing.T) {
	token := "header.payload.signature"
	_, cfg := newFakeDispatcher(t, map[string]string{
		tokenHash(token, 0, true): serverConnectedReply,
	})
	cfg.MaxInst = 1
	m := NewManager()

	sum := m.ProbeSlots(context.Background(), cfg)
	if sum.MaxSessions != 1 || sum.Free != 1 || sum.InUse != 0 {
		t.Fatalf("unexpected summary: %+v", sum)
	}
	if len(sum.Slots) != 1 || sum.Slots[0].Inst != 0 || sum.Slots[0].State != SlotFree {
		t.Fatalf("slots = %+v", sum.Slots)
	}

	// MaxInst unset behaves like a single instance too.
	cfg.MaxInst = 0
	if sum := NewManager().ProbeSlots(context.Background(), cfg); len(sum.Slots) != 1 || sum.Slots[0].Inst != 0 {
		t.Fatalf("MaxInst 0: slots = %+v", sum.Slots)
	}
}

func TestProbeSlotsShortHashDevice(t *testing.T) {
	token := "header.payload.signature"
	_, cfg := newFakeDispatcher(t, map[string]string{
		tokenHash(token, 1, false): probeBusyMsg,
		tokenHash(token, 2, false): serverConnectedReply,
	})
	cfg.MaxInst = 2
	m := NewManager()

	sum := m.ProbeSlots(context.Background(), cfg)
	st := slotStates(sum)
	if st[1] != SlotBusy || st[2] != SlotFree || sum.InUse != 1 || sum.Free != 1 {
		t.Fatalf("unexpected summary: %+v", sum)
	}
	if full, ok := m.hashForms.get(token); !ok || full {
		t.Fatalf("expected short form cached, got full=%v ok=%v", full, ok)
	}
}

func TestProbeSlotsWithoutProbeSupportIsAllUnknown(t *testing.T) {
	d, cfg := newFakeDispatcher(t, nil)
	d.noProbes = true
	cfg.MaxInst = 3
	m := NewManager()

	sum := m.ProbeSlots(context.Background(), cfg)
	if sum.Unknown != 3 || sum.InUse != 0 || sum.Free != 0 || sum.Offline != 0 {
		t.Fatalf("unexpected summary: %+v", sum)
	}
	for _, s := range sum.Slots {
		if s.State != SlotUnknown {
			t.Errorf("slot %d = %s, want unknown", s.Inst, s.State)
		}
	}
	if _, ok := m.hashForms.get(cfg.Token); ok {
		t.Fatal("unknown slots must not cache a hash form")
	}
}

func TestProbeSlotsCachesDiscoveredForm(t *testing.T) {
	token := "header.payload.signature"
	d, cfg := newFakeDispatcher(t, map[string]string{
		tokenHash(token, 2, true): serverConnectedReply,
	})
	cfg.MaxInst = 2
	m := NewManager()

	m.ProbeSlots(context.Background(), cfg)
	if full, ok := m.hashForms.get(token); !ok || !full {
		t.Fatalf("expected full form cached, got full=%v ok=%v", full, ok)
	}

	// A later dial reuses the discovered form without probing.
	before := d.probeCount()
	if got := m.sessionTokenHash(context.Background(), cfg, 1); got != tokenHash(token, 1, true) {
		t.Fatalf("sessionTokenHash = %q, want full hash", got)
	}
	if d.probeCount() != before {
		t.Fatal("expected cached form to be reused without probing")
	}
}

func TestProbeSlotsHonoursContext(t *testing.T) {
	_, cfg := newFakeDispatcher(t, nil)
	cfg.MaxInst = 2
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	sum := NewManager().ProbeSlots(ctx, cfg)
	if sum.Unknown != 2 {
		t.Fatalf("cancelled context: %+v", sum)
	}
}

// addSlotTunnel registers a tunnel holding instance slot inst under token,
// as finalizeTunnel would, with clients attached local clients.
func addSlotTunnel(m *Manager, id, typ, target, token, status string, inst, clients int, created time.Time) *Tunnel {
	tun := &Tunnel{ID: id, NodeID: "n1", Type: typ, TargetIP: target, Status: status, CreatedAt: created, token: token}
	tun.setInstID(inst)
	for i := 0; i < clients; i++ {
		tun.clientAttached()
	}
	m.RegisterTunnel(tun)
	return tun
}

func TestProbeSlotsListsOwnTunnelsAsHolders(t *testing.T) {
	token := "header.payload.signature"
	_, cfg := newFakeDispatcher(t, map[string]string{
		tokenHash(token, 1, true): probeBusyMsg,
		tokenHash(token, 2, true): probeBusyMsg,
		tokenHash(token, 3, true): probeBusyMsg,
	})
	cfg.MaxInst = 3
	m := NewManager()
	now := time.Now()

	// Slot 1: two of our tunnels under the current token (oldest first).
	addSlotTunnel(m, "t-vnc", "VNC", "10.1.2.3:5900", token, "active", 1, 1, now)
	addSlotTunnel(m, "t-ssh", "SSH", "10.1.2.4:22", token, "active", 1, 0, now.Add(-time.Minute))
	// Slot 2: a tunnel won under an older (re-minted) token: not ours.
	addSlotTunnel(m, "t-old", "SSH", "10.1.2.5:22", "older.token.sig", "active", 2, 0, now)
	// Slot 3: a failed tunnel no longer holds anything.
	addSlotTunnel(m, "t-failed", "TCP", "10.1.2.6:8080", token, "failed", 3, 0, now)

	sum := m.ProbeSlots(context.Background(), cfg)
	if sum.InUse != 3 || sum.Ours != 1 {
		t.Fatalf("summary = %+v, want 3 in use, 1 ours", sum)
	}
	s1, s2, s3 := sum.Slots[0], sum.Slots[1], sum.Slots[2]
	if !s1.Ours || len(s1.Holders) != 2 {
		t.Fatalf("slot 1 = %+v, want ours with 2 holders", s1)
	}
	if h := s1.Holders[0]; h.TunnelID != "t-ssh" || h.Type != "SSH" || h.TargetIP != "10.1.2.4" || h.TargetPort != 22 || h.ActiveClients != 0 {
		t.Errorf("slot 1 holder[0] = %+v", h)
	}
	if h := s1.Holders[1]; h.TunnelID != "t-vnc" || h.TargetIP != "10.1.2.3" || h.TargetPort != 5900 || h.ActiveClients != 1 {
		t.Errorf("slot 1 holder[1] = %+v", h)
	}
	for _, s := range []SlotInfo{s2, s3} {
		if s.Ours || s.Holders == nil || len(s.Holders) != 0 {
			t.Errorf("slot %d = %+v, want not ours with an empty holders list", s.Inst, s)
		}
	}

	raw, _ := json.Marshal(sum)
	for _, frag := range []string{`"ours":1`, `"holders":[{"tunnelId":"t-ssh","type":"SSH","targetIP":"10.1.2.4","targetPort":22,`, `"activeClients":1}`, `"holders":[]`} {
		if !strings.Contains(string(raw), frag) {
			t.Errorf("JSON %s missing %s", raw, frag)
		}
	}
}

func TestProbeSlotsSingleInstanceHolderOnSlotZero(t *testing.T) {
	token := "header.payload.signature"
	_, cfg := newFakeDispatcher(t, map[string]string{tokenHash(token, 0, true): probeBusyMsg})
	cfg.MaxInst = 1
	m := NewManager()
	addSlotTunnel(m, "t1", "SSH", "10.0.0.5:22", token, "active", 0, 0, time.Now())

	sum := m.ProbeSlots(context.Background(), cfg)
	if sum.Ours != 1 || len(sum.Slots) != 1 || !sum.Slots[0].Ours || sum.Slots[0].Holders[0].TunnelID != "t1" {
		t.Fatalf("summary = %+v", sum)
	}
}

func TestSlotHoldersEmptyTokenMatchesNothing(t *testing.T) {
	m := NewManager()
	addSlotTunnel(m, "t1", "SSH", "10.0.0.5:22", "", "active", 0, 0, time.Now())
	if got := m.slotHolders(""); len(got) != 0 {
		t.Fatalf("slotHolders(\"\") = %+v, want none", got)
	}
}

func TestTunnelTargetHostPort(t *testing.T) {
	cases := []struct {
		tun  *Tunnel
		host string
		port int
	}{
		{&Tunnel{TargetIP: "10.1.2.3:5900"}, "10.1.2.3", 5900},
		{&Tunnel{TargetIP: "fe80::1:22"}, "fe80::1", 22},
		{&Tunnel{TargetIP: "10.1.2.3"}, "10.1.2.3", 0},
		{&Tunnel{TargetIP: "10.1.2.3:22", TargetPort: 2222}, "10.1.2.3", 2222},
	}
	for _, c := range cases {
		if h, p := c.tun.TargetHostPort(); h != c.host || p != c.port {
			t.Errorf("%q: got %s %d, want %s %d", c.tun.TargetIP, h, p, c.host, c.port)
		}
	}
}
