package session

import (
	"context"
	"sort"
	"sync"
	"time"

	"edgeViewLauncher/internal/zededa"
)

// SlotInfo is the dispatcher's view of one EdgeView instance slot.
type SlotInfo struct {
	Inst  int       `json:"inst"`
	State SlotState `json:"state"`
	// Ours marks a slot held by one of this launcher's own tunnels (Holders
	// is non-empty).
	Ours bool `json:"ours"`
	// Holders lists this launcher's active tunnels holding the slot under
	// the session's current token; never nil.
	Holders []SlotHolder `json:"holders"`
}

// SlotHolder is one of this launcher's tunnels holding an instance slot.
type SlotHolder struct {
	TunnelID      string    `json:"tunnelId"`
	Type          string    `json:"type"`
	TargetIP      string    `json:"targetIP"`
	TargetPort    int       `json:"targetPort"`
	CreatedAt     time.Time `json:"createdAt"`
	ActiveClients int       `json:"activeClients"`
}

// SlotSummary counts a device's EdgeView instance slots by state.
type SlotSummary struct {
	// MaxSessions is the number of slots the device allows (at least 1).
	MaxSessions int `json:"maxSessions"`
	// InUse is the number of busy slots.
	InUse   int `json:"inUse"`
	Free    int `json:"free"`
	Offline int `json:"offline"`
	Unknown int `json:"unknown"`
	// Ours is the number of slots held by this launcher's own tunnels.
	Ours  int        `json:"ours"`
	Slots []SlotInfo `json:"slots"`
}

// slotIDs lists the instance IDs of a session: 1..MaxInst in multi-instance
// mode, a single slot 0 otherwise (see initialInstIDFor).
func slotIDs(config *zededa.SessionConfig) []int {
	if config.MaxInst <= 1 {
		return []int{0}
	}
	ids := make([]int, config.MaxInst)
	for i := range ids {
		ids[i] = i + 1
	}
	return ids
}

// ProbeSlots asks the dispatcher about every instance slot of a session
// concurrently, without connecting, and summarizes the result. It is
// read-only (beyond remembering the discovered token-hash form) and bounded
// by ctx: slots whose probe doesn't finish in time come back as unknown.
// Each slot also lists the launcher's own tunnels holding it, matched on the
// instance slot the tunnel won and the session token it won it under.
func (m *Manager) ProbeSlots(ctx context.Context, config *zededa.SessionConfig) *SlotSummary {
	ids := slotIDs(config)
	slots := make([]SlotInfo, len(ids))

	var wg sync.WaitGroup
	for i, id := range ids {
		wg.Add(1)
		go func(i, id int) {
			defer wg.Done()
			state, _ := m.probeSlotAuto(ctx, config, id)
			slots[i] = SlotInfo{Inst: id, State: state, Holders: []SlotHolder{}}
		}(i, id)
	}
	wg.Wait()

	sort.Slice(slots, func(i, j int) bool { return slots[i].Inst < slots[j].Inst })
	sum := &SlotSummary{MaxSessions: len(ids), Slots: slots}
	holders := m.slotHolders(config.Token)
	for i := range slots {
		if hs := holders[slots[i].Inst]; len(hs) > 0 {
			slots[i].Holders = hs
			slots[i].Ours = true
			sum.Ours++
		}
	}
	for _, s := range slots {
		switch s.State {
		case SlotBusy:
			sum.InUse++
		case SlotFree:
			sum.Free++
		case SlotOffline:
			sum.Offline++
		default:
			sum.Unknown++
		}
	}
	return sum
}

// slotHolders maps instance slots to this launcher's active tunnels holding
// them under token. Tunnels won under another (older) token are left out, so
// a tunnel from a re-minted token never claims a slot of the current one.
func (m *Manager) slotHolders(token string) map[int][]SlotHolder {
	out := make(map[int][]SlotHolder)
	if token == "" {
		return out
	}
	m.tunnelMu.RLock()
	defer m.tunnelMu.RUnlock()
	for _, t := range m.tunnels {
		if t.Status != "active" || t.token != token {
			continue
		}
		host, port := t.TargetHostPort()
		inst := t.InstID()
		out[inst] = append(out[inst], SlotHolder{
			TunnelID:      t.ID,
			Type:          t.Type,
			TargetIP:      host,
			TargetPort:    port,
			CreatedAt:     t.CreatedAt,
			ActiveClients: t.ActiveClients(),
		})
	}
	for _, hs := range out {
		sort.Slice(hs, func(i, j int) bool { return hs[i].CreatedAt.Before(hs[j].CreatedAt) })
	}
	return out
}
