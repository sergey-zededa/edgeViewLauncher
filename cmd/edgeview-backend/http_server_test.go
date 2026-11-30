package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"edgeViewLauncher/internal/config"
	"edgeViewLauncher/internal/session"
	"edgeViewLauncher/internal/zededa"
)

// newTestServer constructs an HTTPServer with a minimally configured App
// suitable for handler-level tests without any external ZEDEDA/EdgeView calls.
func newTestServer(t *testing.T) *HTTPServer {
	// Ensure any implicit config.Save calls write into a temporary HOME.
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)

	a := &App{
		config: &config.Config{
			Clusters: []config.ClusterConfig{
				{Name: "Second Foundation", BaseURL: "https://zedcontrol.hummingbird.zededa.net", APIToken: "sf-enterprise:abc123"},
			},
			ActiveCluster: "Second Foundation",
		},
		sessionManager: session.NewManager(),
		// enrichmentCache and ctx are not needed for these tests
		enrichmentCache: make(map[string]AppEnrichment),
	}

	// Prime one cached session used by the session-status handler.
	expiresAt := time.Now().Add(time.Hour)
	a.sessionManager.StoreCachedSession("node-1", &zededa.SessionConfig{URL: "wss://example"}, 55780, "tunnel-test", expiresAt)

	return &HTTPServer{app: a, port: 0}
}

func TestHandleGetUserInfo(t *testing.T) {
	srv := newTestServer(t)

	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/user-info", nil)

	srv.handleGetUserInfo(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d", rr.Code)
	}

	var resp APIResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("failed to unmarshal response: %v", err)
	}
	if !resp.Success {
		t.Fatalf("expected success=true, got false (error=%s)", resp.Error)
	}

	data, ok := resp.Data.(map[string]interface{})
	if !ok {
		// If json package decoded into map[string]interface{}, perform second marshal/unmarshal.
		raw, _ := json.Marshal(resp.Data)
		if err := json.Unmarshal(raw, &data); err != nil {
			t.Fatalf("failed to coerce data into map: %v", err)
		}
	}

	if data["clusterName"] != "Second Foundation" {
		t.Fatalf("expected clusterName 'Second Foundation', got %v", data["clusterName"])
	}
}

func TestHandleGetSessionStatus(t *testing.T) {
	srv := newTestServer(t)

	body, err := json.Marshal(NodeIDRequest{NodeID: "node-1"})
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}

	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/session-status", bytes.NewReader(body))

	srv.handleGetSessionStatus(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d", rr.Code)
	}

	var resp APIResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if !resp.Success {
		t.Fatalf("expected success=true, got false (error=%s)", resp.Error)
	}

	// Coerce Data into a map to inspect fields.
	raw, err := json.Marshal(resp.Data)
	if err != nil {
		t.Fatalf("re-marshal data: %v", err)
	}
	var status map[string]interface{}
	if err := json.Unmarshal(raw, &status); err != nil {
		t.Fatalf("unmarshal status: %v", err)
	}

	if active, _ := status["active"].(bool); !active {
		t.Fatalf("expected active=true in session status")
	}
}

func TestHandleConnect(t *testing.T) {
	// Setup mocks
	fakeClient := &fakeZededaClient{
		initSessionScript: "edgeview -token tok",
		parseCfg:          &zededa.SessionConfig{URL: "wss://example", Token: "tok"},
	}
	fakeSess := &fakeSessionManager{
		startProxyPort: 9002,
		startProxyID:   "tunnel-connect-test",
	}

	// Create app with mocks
	app := newTestApp(fakeClient, fakeSess)
	srv := &HTTPServer{app: app, port: 0}

	// Create request
	reqBody := ConnectRequest{
		NodeID:           "node-test",
		UseInAppTerminal: true,
	}
	bodyBytes, _ := json.Marshal(reqBody)
	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/connect", bytes.NewReader(bodyBytes))

	// Execute handler
	srv.handleConnect(rr, req)

	// Verify status code
	if rr.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d. Body: %s", rr.Code, rr.Body.String())
	}

	// Verify response body
	var resp APIResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("failed to unmarshal response: %v", err)
	}
	if !resp.Success {
		t.Fatalf("expected success=true, got false (error=%s)", resp.Error)
	}

	// Check data structure
	data, ok := resp.Data.(map[string]interface{})
	if !ok {
		// Try re-marshaling if needed
		raw, _ := json.Marshal(resp.Data)
		if err := json.Unmarshal(raw, &data); err != nil {
			t.Fatalf("failed to coerce data into map: %v", err)
		}
	}

	if port, ok := data["port"].(float64); !ok || int(port) != 9002 {
		t.Errorf("expected port 9002, got %v", data["port"])
	}
	if tid, ok := data["tunnelId"].(string); !ok || tid != "tunnel-connect-test" {
		t.Errorf("expected tunnelId 'tunnel-connect-test', got %v", data["tunnelId"])
	}
}

func TestHandleAddRecentDevice(t *testing.T) {
	srv := newTestServer(t)

	body, err := json.Marshal(NodeIDRequest{NodeID: "node-xyz"})
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}

	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/recent-device", bytes.NewReader(body))

	// HOME is already redirected in newTestServer; just invoke the handler.
	srv.handleAddRecentDevice(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d", rr.Code)
	}

	// Ensure the device ID was added to in-memory config.
	found := false
	for _, id := range srv.app.config.RecentDevices {
		if id == "node-xyz" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected node-xyz to be present in RecentDevices")
	}
}

// TestSendError_UnauthorizedCode verifies that an error wrapping
// zededa.ErrUnauthorized is reported with a stable "UNAUTHORIZED" code, a 401
// status, and a clean message — so the frontend can prompt the user to update
// the token instead of rendering the raw ZEDEDA error envelope.
func TestSendError_UnauthorizedCode(t *testing.T) {
	srv := newTestServer(t)

	rr := httptest.NewRecorder()
	// Wrap like the real call chain does (fmt.Errorf("...: %w", err)).
	srv.sendError(rr, fmt.Errorf("failed to get app instances: %w", zededa.ErrUnauthorized))

	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("expected status 401, got %d", rr.Code)
	}
	var resp APIResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if resp.Success {
		t.Fatalf("expected success=false")
	}
	if resp.Code != "UNAUTHORIZED" {
		t.Fatalf("expected code UNAUTHORIZED, got %q", resp.Code)
	}
	if strings.Contains(resp.Error, "Session Cache miss") || strings.Contains(resp.Error, "%w") {
		t.Fatalf("expected a clean message, got %q", resp.Error)
	}
}

// TestSendError_ForbiddenCode verifies that a 403 from ZEDEDA is reported
// with a stable "FORBIDDEN" code, a 403 status, the missing permission, and a
// readable message — not the raw envelope, and not the UNAUTHORIZED path
// (re-pasting the token would not fix a role that lacks the permission).
func TestSendError_ForbiddenCode(t *testing.T) {
	srv := newTestServer(t)

	rr := httptest.NewRecorder()
	fe := &zededa.ForbiddenError{
		Permission: "PermissionAccessUpdate",
		Message:    "user someone@example.com does not have permission PermissionAccessUpdate",
	}
	srv.sendError(rr, fmt.Errorf("failed to start EdgeView: edgeview enable failed: %w", fe))

	if rr.Code != http.StatusForbidden {
		t.Fatalf("expected status 403, got %d", rr.Code)
	}
	var resp APIResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if resp.Code != "FORBIDDEN" {
		t.Fatalf("expected code FORBIDDEN, got %q", resp.Code)
	}
	if resp.Permission != "PermissionAccessUpdate" {
		t.Fatalf("expected permission PermissionAccessUpdate, got %q", resp.Permission)
	}
	if !strings.Contains(resp.Error, "PermissionAccessUpdate") || !strings.Contains(resp.Error, "admin") {
		t.Fatalf("expected a message naming the permission and who can fix it, got %q", resp.Error)
	}
	if strings.Contains(resp.Error, "failed to start EdgeView") || strings.Contains(resp.Error, "{") {
		t.Fatalf("expected a clean message without the wrap chain or JSON, got %q", resp.Error)
	}
}

// TestSendError_ForbiddenWithoutPermission covers a 403 whose body named no
// permission: still FORBIDDEN, with a generic but actionable message.
func TestSendError_ForbiddenWithoutPermission(t *testing.T) {
	srv := newTestServer(t)

	rr := httptest.NewRecorder()
	srv.sendError(rr, fmt.Errorf("wrapped: %w", &zededa.ForbiddenError{}))

	var resp APIResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if rr.Code != http.StatusForbidden || resp.Code != "FORBIDDEN" || resp.Permission != "" {
		t.Fatalf("got status %d, code %q, permission %q", rr.Code, resp.Code, resp.Permission)
	}
	if !strings.Contains(resp.Error, "admin") {
		t.Fatalf("expected an actionable message, got %q", resp.Error)
	}
}

// TestSendError_ExtPolicyDeniedCode verifies that a (possibly wrapped)
// session.ErrExternalPolicyDenied is reported with a stable
// "EXT_POLICY_DENIED" code so the frontend can offer a one-click
// "Enable Ext. Policy" fix instead of substring-matching the message.
func TestSendError_ExtPolicyDeniedCode(t *testing.T) {
	srv := newTestServer(t)

	rr := httptest.NewRecorder()
	srv.sendError(rr, fmt.Errorf("start tunnel: %w", session.ErrExternalPolicyDenied))

	if rr.Code != http.StatusConflict {
		t.Fatalf("expected status 409, got %d", rr.Code)
	}
	var resp APIResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if resp.Success {
		t.Fatalf("expected success=false")
	}
	if resp.Code != "EXT_POLICY_DENIED" {
		t.Fatalf("expected code EXT_POLICY_DENIED, got %q", resp.Code)
	}
	if resp.Error != session.ErrExternalPolicyDenied.Error() {
		t.Fatalf("expected the sentinel's message without the wrap chain, got %q", resp.Error)
	}
	// The message text is also the frontend's fallback detector for older
	// backends; keep the phrase it matches on.
	if !strings.Contains(resp.Error, "External Connection Policy is disabled") {
		t.Fatalf("expected message to keep the fallback phrase, got %q", resp.Error)
	}
}

// TestSendError_GenericUnchanged verifies non-auth errors keep the existing
// 500 + raw-message behavior (no UNAUTHORIZED code).
func TestSendError_GenericUnchanged(t *testing.T) {
	srv := newTestServer(t)

	rr := httptest.NewRecorder()
	srv.sendError(rr, errors.New("some other failure"))

	if rr.Code != http.StatusInternalServerError {
		t.Fatalf("expected status 500, got %d", rr.Code)
	}
	var resp APIResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if resp.Code != "" {
		t.Fatalf("expected empty code for generic error, got %q", resp.Code)
	}
	if resp.Error != "some other failure" {
		t.Fatalf("expected raw error message, got %q", resp.Error)
	}
}

// TestHandleRemoveSSHKey checks the request contract: exactly one of
// fingerprint/raw (else 400, with no controller call), and the
// {removed, remaining} result on success.
func TestHandleRemoveSSHKey(t *testing.T) {
	srv := newTestServer(t)
	fake := &fakeZededaClient{removeKeyRemoved: false, removeKeyRemaining: 3}
	srv.app.zededaClient = fake

	post := func(body string) (*httptest.ResponseRecorder, APIResponse) {
		rr := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/remove-ssh-key", strings.NewReader(body))
		srv.handleRemoveSSHKey(rr, req)
		var resp APIResponse
		if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response %q: %v", rr.Body.String(), err)
		}
		return rr, resp
	}

	for _, body := range []string{
		`{"nodeId":"n1"}`,
		`{"nodeId":"n1","fingerprint":"SHA256:a","raw":"x"}`,
		`{"fingerprint":"SHA256:a"}`,
	} {
		if rr, resp := post(body); rr.Code != http.StatusBadRequest || resp.Success {
			t.Fatalf("%s: expected 400, got %d %+v", body, rr.Code, resp)
		}
	}
	if len(fake.removeKeyCalls) != 0 {
		t.Fatalf("invalid requests reached the client: %v", fake.removeKeyCalls)
	}

	rr, resp := post(`{"nodeId":"n1","raw":"junk"}`)
	if rr.Code != http.StatusOK || !resp.Success {
		t.Fatalf("expected success, got %d %+v", rr.Code, resp)
	}
	data, _ := resp.Data.(map[string]interface{})
	if data["removed"] != false || data["remaining"] != float64(3) {
		t.Fatalf("unexpected data: %v", resp.Data)
	}
	if want := [3]string{"n1", "", "junk"}; len(fake.removeKeyCalls) != 1 || fake.removeKeyCalls[0] != want {
		t.Fatalf("unexpected client calls: %v", fake.removeKeyCalls)
	}
}

// TestSendError_E2EUnsupportedCode verifies that session.ErrE2EUnsupported is
// reported with a stable "E2E_UNSUPPORTED" code.
func TestSendError_E2EUnsupportedCode(t *testing.T) {
	srv := newTestServer(t)

	rr := httptest.NewRecorder()
	srv.sendError(rr, fmt.Errorf("start tunnel: %w", session.ErrE2EUnsupported))

	if rr.Code != http.StatusConflict {
		t.Fatalf("expected status 409, got %d", rr.Code)
	}
	var resp APIResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if resp.Code != "E2E_UNSUPPORTED" {
		t.Fatalf("expected code E2E_UNSUPPORTED, got %q", resp.Code)
	}
	if resp.Error != session.ErrE2EUnsupported.Error() {
		t.Fatalf("expected the sentinel's message without the wrap chain, got %q", resp.Error)
	}
}

// TestHandleListTunnels_SlotAndClientFields checks /api/tunnels carries each
// tunnel's target port, attached client count and instance slot.
func TestHandleListTunnels_SlotAndClientFields(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	mgr := session.NewManager()
	srv := &HTTPServer{app: newTestApp(&fakeZededaClient{}, mgr)}
	mgr.RegisterTunnel(&session.Tunnel{ID: "t1", NodeID: "node1", Type: "VNC", TargetIP: "10.1.2.3:5900", Status: "active", CreatedAt: time.Now()})

	rr := httptest.NewRecorder()
	srv.handleListTunnels(rr, httptest.NewRequest(http.MethodGet, "/api/tunnels", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rr.Code, rr.Body.String())
	}
	var resp struct {
		Data []TunnelInfo `json:"data"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Data) != 1 {
		t.Fatalf("tunnels = %s", rr.Body.String())
	}
	if got := resp.Data[0]; got.TargetPort != 5900 || got.ActiveClients != 0 || got.InstID != 0 {
		t.Errorf("tunnel = %+v, want TargetPort 5900, 0 clients, slot 0", got)
	}
	for _, frag := range []string{`"TargetPort":5900`, `"ActiveClients":0`, `"InstID":0`} {
		if !strings.Contains(rr.Body.String(), frag) {
			t.Errorf("JSON %s missing %s", rr.Body.String(), frag)
		}
	}
}
