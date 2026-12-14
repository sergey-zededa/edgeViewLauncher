package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"edgeViewLauncher/internal/config"
	"edgeViewLauncher/internal/security"
	"edgeViewLauncher/internal/session"
	sshInternal "edgeViewLauncher/internal/ssh"
	"edgeViewLauncher/internal/zededa"

	"github.com/gorilla/mux"
	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

type HTTPServer struct {
	app  *App
	port int
}

func NewHTTPServer(port int) *HTTPServer {
	return &HTTPServer{
		app:  NewApp(),
		port: port,
	}
}

// Request/Response types
type SearchNodesRequest struct {
	Query     string `json:"query"`
	Limit     int    `json:"limit,omitempty"`
	Skip      int    `json:"skip,omitempty"`      // Deprecated: kept for compatibility
	PageToken string `json:"pageToken,omitempty"` // Cursor for next page
	ProjectID string `json:"projectId,omitempty"`
	NodeID    string `json:"nodeId,omitempty"` // Fetch a specific node
}

type ConnectRequest struct {
	NodeID           string `json:"nodeId"`
	UseInAppTerminal bool   `json:"useInApp"`
	TargetIP         string `json:"targetIP,omitempty"`
}

type SaveSettingsRequest struct {
	Clusters      []config.ClusterConfig `json:"clusters"`
	ActiveCluster string                 `json:"activeCluster"`
}

type NodeIDRequest struct {
	NodeID   string `json:"nodeId"`
	NodeName string `json:"nodeName"` // Optional, used for some API calls
}

type SetVGAEnabledRequest struct {
	NodeID  string `json:"nodeId"`
	Enabled bool   `json:"enabled"`
}

type SetUSBEnabledRequest struct {
	NodeID  string `json:"nodeId"`
	Enabled bool   `json:"enabled"`
}

type EnableExternalPolicyRequest struct {
	NodeID string `json:"nodeId"`
	Enable bool   `json:"enable"`
}

type APIResponse struct {
	Success bool        `json:"success"`
	Data    interface{} `json:"data,omitempty"`
	Error   string      `json:"error,omitempty"`
	// Code is a stable, machine-readable classifier the frontend can branch on
	// without parsing the free-form Error string: "UNAUTHORIZED" (expired or
	// invalid API token) or "FORBIDDEN" (the user's role lacks a permission);
	// empty for generic errors.
	Code string `json:"code,omitempty"`
	// Permission is the ZEDEDA permission a FORBIDDEN request was missing
	// (e.g. "PermissionAccessUpdate"), when the controller named one.
	Permission string `json:"permission,omitempty"`
}

// ContainerShellRequest is the request body for /api/container-shell
type ContainerShellRequest struct {
	NodeID        string `json:"nodeId"`
	AppName       string `json:"appName"`
	ContainerName string `json:"containerName"`
	Shell         string `json:"shell,omitempty"` // Optional: default /bin/sh
	AppType       string `json:"appType,omitempty"`
	AppIP         string `json:"appIP,omitempty"`
	AppID         string `json:"appId,omitempty"` // Added for full container name resolution
	// AutoClose closes the shell's tunnel once its terminal window's
	// clients are gone (see handleStartTunnel).
	AutoClose *bool `json:"autoClose,omitempty"`
}

func (s *HTTPServer) handleSearchNodes(w http.ResponseWriter, r *http.Request) {
	var req SearchNodesRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	result, err := s.app.SearchNodes(req.Query, req.Limit, req.PageToken, req.ProjectID, req.NodeID)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, result)
}

func (s *HTTPServer) handleConnect(w http.ResponseWriter, r *http.Request) {
	var req ConnectRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	// An in-app terminal is window-backed: its tunnel auto-closes once the
	// window's clients are gone (see ConnectToNodeOpts).
	res, err := s.app.ConnectToNodeOpts(req.NodeID, req.UseInAppTerminal, req.TargetIP)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]interface{}{
		"port":      res.Port,
		"tunnelId":  res.TunnelID,
		"reused":    res.Reused,
		"autoClose": res.AutoClose,
		"message":   fmt.Sprintf("Session started on port %d", res.Port),
	})
}

func (s *HTTPServer) handleGetSettings(w http.ResponseWriter, _ *http.Request) {
	settings := s.app.GetSettings()
	s.sendSuccess(w, settings)
}

func (s *HTTPServer) handleGetUserInfo(w http.ResponseWriter, r *http.Request) {
	userInfo := s.app.GetUserInfo()
	s.sendSuccess(w, userInfo)
}

func (s *HTTPServer) handleGetEnterprise(w http.ResponseWriter, r *http.Request) {
	ent, err := s.app.GetEnterprise()
	if err != nil {
		s.sendError(w, err)
		return
	}
	s.sendSuccess(w, ent)
}

func (s *HTTPServer) handleGetProjects(w http.ResponseWriter, r *http.Request) {
	proj, err := s.app.GetProjects()
	if err != nil {
		s.sendError(w, err)
		return
	}
	s.sendSuccess(w, proj)
}

func (s *HTTPServer) handleSaveSettings(w http.ResponseWriter, r *http.Request) {
	var req SaveSettingsRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	err := s.app.SaveSettings(req.Clusters, req.ActiveCluster)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"saved": true})
}

func (s *HTTPServer) handleGetDeviceServices(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	// Use NodeName if provided, otherwise fallback to NodeID (though API likely needs Name)
	target := req.NodeName
	if target == "" {
		target = req.NodeID
	}

	services, err := s.app.GetDeviceServices(req.NodeID, target)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, services)
}

// handleGetDeviceInfo serves the details-page "Device" panel. Errors go
// through sendError so 401/403 map to UNAUTHORIZED/FORBIDDEN.
func (s *HTTPServer) handleGetDeviceInfo(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	info, err := s.app.GetDeviceInfo(req.NodeID, req.NodeName)
	if err != nil {
		s.sendError(w, err)
		return
	}
	s.sendSuccess(w, info)
}

func (s *HTTPServer) handleSetupSSH(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	err := s.app.SetupSSH(req.NodeID)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"setup": true})
}

func (s *HTTPServer) handleGetSSHStatus(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	status := s.app.GetSSHStatus(req.NodeID)
	s.sendSuccess(w, status)
}

// handleGetEdgeViewSessions reports how many EdgeView sessions a device has
// in use out of the total it allows. Read-only; works without connecting.
func (s *HTTPServer) handleGetEdgeViewSessions(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	info, err := s.app.GetEdgeViewSessions(r.Context(), req.NodeID)
	if err != nil {
		s.sendError(w, err)
		return
	}
	s.sendSuccess(w, info)
}

func (s *HTTPServer) handleDisableSSH(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	err := s.app.DisableSSH(req.NodeID)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"disabled": true})
}

// RemoveSSHKeyRequest names one authorized-key entry to remove: a valid key
// by Fingerprint, or an unparseable line by its exact Raw text. Exactly one
// must be set.
type RemoveSSHKeyRequest struct {
	NodeID      string `json:"nodeId"`
	Fingerprint string `json:"fingerprint,omitempty"`
	Raw         string `json:"raw,omitempty"`
}

func (s *HTTPServer) handleRemoveSSHKey(w http.ResponseWriter, r *http.Request) {
	var req RemoveSSHKeyRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	hasFP := strings.TrimSpace(req.Fingerprint) != ""
	hasRaw := strings.TrimSpace(req.Raw) != ""
	if req.NodeID == "" || hasFP == hasRaw {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(APIResponse{
			Success: false,
			Error:   "nodeId and exactly one of fingerprint or raw are required",
		})
		return
	}

	result, err := s.app.RemoveSSHKey(req.NodeID, req.Fingerprint, req.Raw)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, result)
}

func (s *HTTPServer) handleSetVGAEnabled(w http.ResponseWriter, r *http.Request) {
	var req SetVGAEnabledRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	err := s.app.SetVGAEnabled(req.NodeID, req.Enabled)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"vgaEnabled": req.Enabled})
}

func (s *HTTPServer) handleSetUSBEnabled(w http.ResponseWriter, r *http.Request) {
	var req SetUSBEnabledRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	err := s.app.SetUSBEnabled(req.NodeID, req.Enabled)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"usbEnabled": req.Enabled})
}

type SetConsoleEnabledRequest struct {
	NodeID  string `json:"nodeId"`
	Enabled bool   `json:"enabled"`
}

func (s *HTTPServer) handleSetConsoleEnabled(w http.ResponseWriter, r *http.Request) {
	var req SetConsoleEnabledRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	err := s.app.SetConsoleEnabled(req.NodeID, req.Enabled)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"consoleEnabled": req.Enabled})
}

func (s *HTTPServer) handleEnableExternalPolicy(w http.ResponseWriter, r *http.Request) {
	var req EnableExternalPolicyRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	err := s.app.EnableExternalPolicy(req.NodeID, req.Enable)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"externalPolicyEnabled": req.Enable})
}

func (s *HTTPServer) handleResetEdgeView(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	err := s.app.ResetEdgeView(req.NodeID)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"reset": true})
}

func (s *HTTPServer) handleDisconnectEdgeView(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	if err := s.app.DisconnectEdgeView(req.NodeID); err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"disconnected": true})
}

func (s *HTTPServer) handleStartEdgeView(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	if err := s.app.StartEdgeViewSession(req.NodeID); err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"started": true})
}

func (s *HTTPServer) handleVerifyTunnel(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	err := s.app.VerifyEdgeViewTunnel(req.NodeID)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"connected": true})
}

func (s *HTTPServer) handleAddRecentDevice(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	s.app.AddRecentDevice(req.NodeID)
	s.sendSuccess(w, map[string]bool{"added": true})
}

func (s *HTTPServer) handleGetSessionStatus(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	status := s.app.GetSessionStatus(req.NodeID)
	s.sendSuccess(w, status)
}

func (s *HTTPServer) handleGetAppInfo(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	appInfo, err := s.app.GetAppInfo(req.NodeID)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]string{"output": appInfo})
}

// handleContainerShell sets up an SSH tunnel and returns the exec command for container shell access
func (s *HTTPServer) handleContainerShell(w http.ResponseWriter, r *http.Request) {
	var req ContainerShellRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	if req.NodeID == "" || req.ContainerName == "" {
		s.sendError(w, fmt.Errorf("nodeId and containerName are required"))
		return
	}

	fmt.Printf("DEBUG-SHELL: Received ContainerShellRequest: NodeID=%s, AppName=%s, Container=%s, AppType=%s, AppIP=%s\n",
		req.NodeID, req.AppName, req.ContainerName, req.AppType, req.AppIP)

	// Determine target IP and port based on AppType
	targetIP := "127.0.0.1"
	targetPort := 22
	isDockerCompose := req.AppType == "APP_TYPE_DOCKER_COMPOSE"

	if isDockerCompose {
		if req.AppIP != "" {
			targetIP = req.AppIP
		}
		// Docker Compose apps usually run in a VM where we can SSH into port 22
		// of the VM itself (via AppIP), not localhost of EVE-OS.
	}

	// Start (or reuse) the SSH tunnel. The frontend opens a built-in
	// terminal window on it and asks for autoClose, so the tunnel closes
	// with that window instead of holding an EdgeView slot.
	res, err := s.app.StartTunnelOpts(req.NodeID, targetIP, targetPort, "ssh", req.AutoClose)
	if err != nil {
		s.sendError(w, err)
		return
	}
	port, tunnelID := res.Port, res.TunnelID

	// Generate the container exec command
	var execCommand string
	if isDockerCompose {
		execCommand = session.GetDockerExecCommand(req.ContainerName, req.Shell, req.AppID)
	} else {
		execCommand = session.GetContainerExecCommand(req.ContainerName, req.Shell)
	}

	s.sendSuccess(w, map[string]interface{}{
		"port":        port,
		"tunnelId":    tunnelID,
		"reused":      res.Reused,
		"autoClose":   res.AutoClose,
		"execCommand": execCommand,
	})
}

func (s *HTTPServer) handleGetDeviceCache(w http.ResponseWriter, r *http.Request) {
	cc := s.app.GetDeviceCache()

	type respDevice struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Project string `json:"project"`
		Status  string `json:"status"`
	}
	type respProject struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}

	// A failed refresh means the list below is the disk copy, not current.
	// authFailed: the token was rejected, so it stays stale until updated.
	refreshErr := s.app.DeviceCacheRefreshError()
	resp := map[string]interface{}{
		"devices":       []respDevice{},
		"projects":      []respProject{},
		"updatedAt":     nil,
		"isRefreshing":  s.app.IsDeviceCacheRefreshing(),
		"refreshFailed": refreshErr != nil,
		"authFailed":    errors.Is(refreshErr, zededa.ErrUnauthorized),
	}

	if cc != nil {
		devices := make([]respDevice, len(cc.Devices))
		for i, d := range cc.Devices {
			devices[i] = respDevice{ID: d.ID, Name: d.Name, Project: d.Project, Status: d.Status}
		}
		projects := make([]respProject, len(cc.Projects))
		for i, p := range cc.Projects {
			projects[i] = respProject{ID: p.ID, Name: p.Name}
		}
		resp["devices"] = devices
		resp["projects"] = projects
		resp["updatedAt"] = cc.UpdatedAt
	}

	s.sendSuccess(w, resp)
}

func (s *HTTPServer) handleRefreshDeviceCache(w http.ResponseWriter, r *http.Request) {
	s.app.RefreshDeviceCache()
	s.sendSuccess(w, map[string]bool{"started": true})
}

// Helper methods
func (s *HTTPServer) sendSuccess(w http.ResponseWriter, data interface{}) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(APIResponse{
		Success: true,
		Data:    data,
	})
}

// forbiddenMessage is the user-facing text for a 403: what is missing and who
// can fix it. The controller's raw message is left out — it only restates the
// user and permission.
func forbiddenMessage(fe *zededa.ForbiddenError) string {
	if fe.Permission != "" {
		return fmt.Sprintf("Your ZEDEDA account does not have the %s permission needed for this action. Ask an enterprise admin to grant it to your role for this device's project.", fe.Permission)
	}
	return "Your ZEDEDA account does not have permission for this action. Ask an enterprise admin to check your role for this device's project."
}

func (s *HTTPServer) sendError(w http.ResponseWriter, err error) {
	w.Header().Set("Content-Type", "application/json")

	// Expired/invalid API token: surface a stable code and a clean, actionable
	// message so the frontend can prompt the user to update the cluster token
	// instead of dumping the raw ZEDEDA error envelope into the UI.
	if errors.Is(err, zededa.ErrUnauthorized) {
		w.WriteHeader(http.StatusUnauthorized)
		json.NewEncoder(w).Encode(APIResponse{
			Success: false,
			Code:    "UNAUTHORIZED",
			Error:   "The ZEDEDA API token for this cluster is invalid or expired.",
		})
		return
	}

	// Valid token, but the user's ZEDEDA role lacks the permission. Same idea:
	// a stable code plus a readable message naming what is missing, instead
	// of the raw 403 envelope. Re-pasting the token would not help here.
	if errors.Is(err, zededa.ErrForbidden) {
		fe := &zededa.ForbiddenError{}
		errors.As(err, &fe)
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(APIResponse{
			Success:    false,
			Code:       "FORBIDDEN",
			Error:      forbiddenMessage(fe),
			Permission: fe.Permission,
		})
		return
	}

	// The device refused a tunnel to a non-internal IP because its External
	// Connection Policy is off. A stable code lets the frontend offer a
	// one-click "Enable Ext. Policy" fix instead of matching the message text.
	if errors.Is(err, session.ErrExternalPolicyDenied) {
		w.WriteHeader(http.StatusConflict)
		json.NewEncoder(w).Encode(APIResponse{
			Success: false,
			Code:    "EXT_POLICY_DENIED",
			Error:   session.ErrExternalPolicyDenied.Error(),
		})
		return
	}

	// The device speaks EVE 16.6+'s end-to-end scheme, which no client can
	// decrypt; only turning encryption off in the project policy helps.
	if errors.Is(err, session.ErrE2EUnsupported) {
		w.WriteHeader(http.StatusConflict)
		json.NewEncoder(w).Encode(APIResponse{
			Success: false,
			Code:    "E2E_UNSUPPORTED",
			Error:   session.ErrE2EUnsupported.Error(),
		})
		return
	}

	w.WriteHeader(http.StatusInternalServerError)
	json.NewEncoder(w).Encode(APIResponse{
		Success: false,
		Error:   err.Error(),
	})
}

// CORS middleware
func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")

		if r.Method == "OPTIONS" {
			w.WriteHeader(http.StatusOK)
			return
		}

		next.ServeHTTP(w, r)
	})
}

// GetFreePort asks the kernel for a free open port that is ready to use.
func GetFreePort() (int, error) {
	addr, err := net.ResolveTCPAddr("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}

	l, err := net.ListenTCP("tcp", addr)
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

var (
	// Version is set via ldflags during build
	Version = "dev"
)

// BufferedConn wraps net.Conn to allow peeking/buffering reads
type BufferedConn struct {
	net.Conn
	r io.Reader
}

func (b *BufferedConn) Read(p []byte) (n int, err error) {
	return b.r.Read(p)
}

func (s *HTTPServer) Start() {
	// Initialize app context
	s.app.startup(context.Background())

	// Log version to verify build update
	log.Printf("EdgeView Backend Version: %s", Version)

	router := mux.NewRouter()

	// Register routes
	router.HandleFunc("/api/search-nodes", s.handleSearchNodes)
	router.HandleFunc("/api/connect", s.handleConnect)
	router.HandleFunc("/api/settings", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			s.handleGetSettings(w, r)
		} else {
			s.handleSaveSettings(w, r)
		}
	})
	router.HandleFunc("/api/device-services", s.handleGetDeviceServices)
	router.HandleFunc("/api/device-info", s.handleGetDeviceInfo)
	router.HandleFunc("/api/setup-ssh", s.handleSetupSSH)
	router.HandleFunc("/api/ssh-status", s.handleGetSSHStatus)
	router.HandleFunc("/api/edgeview-sessions", s.handleGetEdgeViewSessions)
	router.HandleFunc("/api/disable-ssh", s.handleDisableSSH)
	router.HandleFunc("/api/remove-ssh-key", s.handleRemoveSSHKey)
	router.HandleFunc("/api/reset-edgeview", s.handleResetEdgeView)
	router.HandleFunc("/api/disconnect-edgeview", s.handleDisconnectEdgeView)
	router.HandleFunc("/api/start-edgeview", s.handleStartEdgeView)
	router.HandleFunc("/api/verify-tunnel", s.handleVerifyTunnel)
	router.HandleFunc("/api/recent-device", s.handleAddRecentDevice)
	router.HandleFunc("/api/user-info", s.handleGetUserInfo)
	router.HandleFunc("/api/enterprise", s.handleGetEnterprise)
	router.HandleFunc("/api/projects", s.handleGetProjects)
	router.HandleFunc("/api/session-status", s.handleGetSessionStatus)
	router.HandleFunc("/api/app-info", s.handleGetAppInfo)
	router.HandleFunc("/api/start-tunnel", s.handleStartTunnel)
	router.NewRoute().Path("/api/tunnel/{id}").Methods("DELETE").HandlerFunc(s.handleCloseTunnel)
	router.NewRoute().Path("/api/tunnel/{id}/auto-close").Methods("POST").HandlerFunc(s.handleSetTunnelAutoClose)
	router.HandleFunc("/api/tunnels", s.handleListTunnels)
	router.HandleFunc("/api/ssh/term", s.handleSSHTerminal)
	router.HandleFunc("/api/connection-progress", s.handleGetConnectionProgress)
	router.HandleFunc("/api/cancel-connection", s.handleCancelConnection).Methods("POST")
	router.HandleFunc("/api/verify-token", s.handleVerifyToken)
	router.HandleFunc("/api/probe-base-url", s.handleProbeBaseURL).Methods("POST")
	router.HandleFunc("/api/set-vga", s.handleSetVGAEnabled)
	router.HandleFunc("/api/set-usb", s.handleSetUSBEnabled)
	router.HandleFunc("/api/set-console", s.handleSetConsoleEnabled)
	router.HandleFunc("/api/enable-external-policy", s.handleEnableExternalPolicy).Methods("POST")
	router.HandleFunc("/api/collect-info/start", s.handleStartCollectInfo).Methods("POST")
	router.HandleFunc("/api/collect-info/status", s.handleGetCollectInfoStatus).Methods("GET")
	router.HandleFunc("/api/collect-info/download", s.handleDownloadCollectInfo).Methods("GET")
	router.HandleFunc("/api/compose-diagnostics/start", s.handleStartComposeDiagnostics).Methods("POST")
	router.HandleFunc("/api/compose-diagnostics/status", s.handleGetComposeDiagnosticsStatus).Methods("GET")
	router.HandleFunc("/api/compose-diagnostics/download", s.handleDownloadComposeDiagnostics).Methods("GET")
	router.HandleFunc("/api/container-shell", s.handleContainerShell).Methods("POST")
	router.HandleFunc("/api/device-cache", s.handleGetDeviceCache).Methods("GET")
	router.HandleFunc("/api/device-cache/refresh", s.handleRefreshDeviceCache).Methods("POST")

	// Health check
	router.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("OK"))
	})

	handler := corsMiddleware(router)

	// If port is 0, find a free port explicitly first
	// This avoids issues on some Windows systems where binding to "127.0.0.1:0"
	// returns 0 as the port number.
	if s.port == 0 {
		freePort, err := GetFreePort()
		if err != nil {
			log.Fatalf("Failed to find a free port: %v", err)
		}
		s.port = freePort
		log.Printf("Found free port: %d", s.port)
	}

	addr := fmt.Sprintf("127.0.0.1:%d", s.port)
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("Failed to listen on %s: %v", addr, err)
	}

	// Get the actual port to be sure
	actualAddr := listener.Addr().(*net.TCPAddr)
	actualPort := actualAddr.Port

	if actualPort == 0 {
		listener.Close()
		log.Fatalf("CRITICAL ERROR: Listener reported port 0 on %s. This is invalid.", addr)
	}

	// Use log.Printf (stderr) instead of fmt.Printf (stdout) for reliable
	// output on Windows where stdout may be buffered
	log.Printf("EdgeView HTTP Server starting on :%d", actualPort)

	log.Fatal(http.Serve(listener, handler))
}

// handleStartTunnel starts a tunnel to a target IP and port on a node, or
// reuses an active one to the same target (reused: true).
func (s *HTTPServer) handleStartTunnel(w http.ResponseWriter, r *http.Request) {
	var req struct {
		NodeID     string `json:"nodeId"`
		TargetIP   string `json:"targetIP"`
		TargetPort int    `json:"targetPort"`
		Protocol   string `json:"protocol"` // Optional: "vnc", "ssh", "tcp"
		// AutoClose closes the tunnel once its (window) clients are gone.
		// Absent means false for a new tunnel and leaves a reused one alone.
		AutoClose *bool `json:"autoClose,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	res, err := s.app.StartTunnelOpts(req.NodeID, req.TargetIP, req.TargetPort, req.Protocol, req.AutoClose)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, res)
}

// handleSetTunnelAutoClose switches a tunnel's auto-close on or off. The
// VNC / terminal window's "Close Window (Leave Tunnel Open)" button turns it
// off so the tunnel outlives the window.
func (s *HTTPServer) handleSetTunnelAutoClose(w http.ResponseWriter, r *http.Request) {
	tunnelID := mux.Vars(r)["id"]
	var req struct {
		AutoClose *bool `json:"autoClose"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}
	if tunnelID == "" || req.AutoClose == nil {
		s.sendError(w, fmt.Errorf("tunnel id and autoClose are required"))
		return
	}
	if err := s.app.SetTunnelAutoClose(tunnelID, *req.AutoClose); err != nil {
		s.sendError(w, err)
		return
	}
	s.sendSuccess(w, map[string]interface{}{
		"tunnelId":  tunnelID,
		"autoClose": *req.AutoClose,
	})
}

func (s *HTTPServer) handleCloseTunnel(w http.ResponseWriter, r *http.Request) {
	vars := mux.Vars(r)
	tunnelID := vars["id"]

	if tunnelID == "" {
		s.sendError(w, fmt.Errorf("missing tunnel ID"))
		return
	}

	if err := s.app.CloseTunnel(tunnelID); err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, map[string]bool{"closed": true})
}

// TunnelInfo is the JSON shape returned by /api/tunnels.
// NOTE: Field names are capitalized to match the existing
// frontend expectations (t.ID, t.NodeID, t.TargetIP, etc.).
type TunnelInfo struct {
	ID            string    `json:"ID"`
	NodeID        string    `json:"NodeID"`
	NodeName      string    `json:"NodeName,omitempty"`
	ProjectID     string    `json:"ProjectID,omitempty"`
	Type          string    `json:"Type"`
	Protocol      string    `json:"Protocol,omitempty"` // "vnc" (WebSocket) vs "vnc-tcp" (raw TCP), etc.
	TargetIP      string    `json:"TargetIP"`
	LocalPort     int       `json:"LocalPort"`
	CreatedAt     time.Time `json:"CreatedAt"`
	Status        string    `json:"Status,omitempty"`
	Error         string    `json:"Error,omitempty"`
	IsEncrypted   bool      `json:"IsEncrypted"`
	BytesSent     int64     `json:"BytesSent"`
	BytesReceived int64     `json:"BytesReceived"`
	LastActivity  time.Time `json:"LastActivity"`
	// LastRecovery is set when an in-flight client session on this tunnel
	// was unrecoverably severed by a tunnel WS reconnect. Frontend uses it
	// to surface an activity-log message and (for built-in terminals) drive
	// auto-recovery.
	LastRecovery *session.RecoveryEvent `json:"LastRecovery,omitempty"`
	// TargetPort is the port of TargetIP ("host:port").
	TargetPort int `json:"TargetPort"`
	// AutoClose tunnels close shortly after their window's clients are gone.
	AutoClose bool `json:"AutoClose"`
	// ActiveClients is the number of local clients attached right now.
	ActiveClients int `json:"ActiveClients"`
	// InstID is the EdgeView instance slot the tunnel holds (0 in
	// single-instance mode).
	InstID int `json:"InstID"`
}

func (s *HTTPServer) handleListTunnels(w http.ResponseWriter, r *http.Request) {
	nodeID := r.URL.Query().Get("nodeId")
	tunnels := s.app.ListTunnels(nodeID)
	if tunnels == nil {
		// Always return [] instead of null for easier frontend handling
		tunnels = []*session.Tunnel{}
	}

	infos := make([]TunnelInfo, 0, len(tunnels))
	for _, t := range tunnels {
		name, projectID := s.app.GetNodeMeta(t.NodeID)
		sent, received, lastActivity := t.GetStats()
		_, targetPort := t.TargetHostPort()
		infos = append(infos, TunnelInfo{
			ID:            t.ID,
			NodeID:        t.NodeID,
			NodeName:      name,
			ProjectID:     projectID,
			Type:          t.Type,
			Protocol:      t.Protocol,
			TargetIP:      t.TargetIP,
			LocalPort:     t.LocalPort,
			CreatedAt:     t.CreatedAt,
			Status:        t.Status,
			Error:         t.Error,
			IsEncrypted:   t.IsEncrypted(), // Helper method we'll add to Tunnel
			BytesSent:     sent,
			BytesReceived: received,
			LastActivity:  lastActivity,
			LastRecovery:  t.GetLastRecovery(),
			TargetPort:    targetPort,
			AutoClose:     t.AutoClose(),
			ActiveClients: t.ActiveClients(),
			InstID:        t.InstID(),
		})
	}

	s.sendSuccess(w, infos)
}

// handleSSHTerminal upgrades the connection to WebSocket and proxies it to the local SSH port
func (s *HTTPServer) handleSSHTerminal(w http.ResponseWriter, r *http.Request) {
	// Upgrade to WebSocket
	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool { return true },
	}
	wsConn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("WebSocket upgrade failed: %v", err)
		return
	}
	defer wsConn.Close()

	// Get local proxy port from query param (default 55780)
	portStr := r.URL.Query().Get("port")
	port := 55780
	if portStr != "" {
		fmt.Sscanf(portStr, "%d", &port)
	}

	// Get SSH Key
	keyPath, _, err := sshInternal.EnsureSSHKey()
	if err != nil {
		wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\nError finding SSH key: %v\r\n", err)))
		return
	}

	key, err := os.ReadFile(keyPath)
	if err != nil {
		wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\nError reading SSH key: %v\r\n", err)))
		return
	}

	signer, err := ssh.ParsePrivateKey(key)
	if err != nil {
		wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\nError parsing SSH key: %v\r\n", err)))
		return
	}

	// Get username from query param (default "root")
	user := r.URL.Query().Get("user")
	if user == "" {
		user = "root"
	}

	// Get password from query param
	password := r.URL.Query().Get("password")

	// Get initial command to execute after shell start
	initialCommand := r.URL.Query().Get("command")

	// Channels for coordinating IO
	type resizeMsg struct {
		Cols int
		Rows int
	}

	// Buffered channels to prevent blocking the reader
	inputChan := make(chan []byte, 100)
	resizeChan := make(chan resizeMsg, 10)
	authResponseChan := make(chan string, 1) // Buffer 1 is fine if we block on send

	// Atomic flag to track if we are in auth phase or shell phase
	// 0 = Auth Phase, 1 = Shell Phase
	// We use a channel for synchronization instead of atomics for simpler logic
	isShellActive := make(chan struct{})

	// Start WebSocket Reader Loop IMMEDIATELY
	// This ensures we can receive password input while ssh.Dial is blocking
	go func() {
		defer close(inputChan)

		type WSMessage struct {
			Type string `json:"type"` // "input" or "resize"
			Data string `json:"data,omitempty"`
			Cols int    `json:"cols,omitempty"`
			Rows int    `json:"rows,omitempty"`
		}

		for {
			_, msg, err := wsConn.ReadMessage()
			if err != nil {
				return
			}

			var wsMsg WSMessage
			if err := json.Unmarshal(msg, &wsMsg); err != nil {
				// Raw input fallback
				select {
				case <-isShellActive:
					// Shell is active, send as raw input
					inputChan <- msg
				default:
					// Still in auth phase?
					// Block until auth consumer takes it or shell becomes active
					// Note: This blocks other messages (resize) but that is acceptable during auth.
					select {
					case authResponseChan <- string(msg):
					case <-isShellActive:
						// If shell became active while we were waiting, send to inputChan
						inputChan <- msg
					}
				}
				continue
			}

			switch wsMsg.Type {
			case "resize":
				resizeChan <- resizeMsg{Cols: wsMsg.Cols, Rows: wsMsg.Rows}
			case "input":
				data := []byte(wsMsg.Data)
				select {
				case <-isShellActive:
					// Normal shell input
					inputChan <- data
				default:
					// Auth input
					// Block until auth consumer takes it or shell becomes active
					select {
					case authResponseChan <- wsMsg.Data:
					case <-isShellActive:
						inputChan <- data
					}
				}
			}
		}
	}()

	// Build auth methods
	var authMethods []ssh.AuthMethod
	if password != "" {
		// Existing logic: Password provided upfront
		authMethods = append(authMethods, ssh.Password(password))
		authMethods = append(authMethods, ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) (answers []string, err error) {
			answers = make([]string, len(questions))
			for i := range questions {
				answers[i] = password
			}
			return answers, nil
		}))
		authMethods = append(authMethods, ssh.PublicKeys(signer))
	} else {
		// Helper to prompt user for input via WebSocket
		promptUser := func(prompt string) (string, error) {
			wsConn.WriteMessage(websocket.TextMessage, []byte(prompt))
			var answerBuf []rune
			for {
				select {
				case chunk := <-authResponseChan:
					for _, r := range chunk {
						switch r {
						case '\r', '\n':
							wsConn.WriteMessage(websocket.TextMessage, []byte("\r\n"))
							return string(answerBuf), nil
						case 127, 8: // Backspace (DEL) or BS
							if len(answerBuf) > 0 {
								answerBuf = answerBuf[:len(answerBuf)-1]
							}
						default:
							answerBuf = append(answerBuf, r)
						}
					}
				case <-time.After(60 * time.Second):
					log.Printf("SSH Auth: Timeout waiting for user input")
					return "", fmt.Errorf("authentication timed out")
				}
			}
		}

		// Auth order: try publickey first (EVE-OS SSH uses key-only auth),
		// then fall back to interactive methods for app containers.
		authMethods = []ssh.AuthMethod{
			ssh.PublicKeys(signer),
			ssh.PasswordCallback(func() (string, error) {
				log.Printf("SSH Auth: PasswordCallback called, prompting user")
				return promptUser("\r\nPassword: ")
			}),
			ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) (answers []string, err error) {
				log.Printf("SSH Auth: KeyboardInteractive called. Instruction: %q, Questions: %v", instruction, questions)
				if len(questions) == 0 {
					return nil, nil
				}
				answers = make([]string, len(questions))
				for i, question := range questions {
					prompt := fmt.Sprintf("\r\n%s", question)
					if instruction != "" {
						prompt = fmt.Sprintf("\r\n%s\r\n%s", instruction, question)
					}
					answers[i], err = promptUser(prompt)
					if err != nil {
						return nil, err
					}
					log.Printf("SSH Auth: Received answer length %d", len(answers[i]))
				}
				return answers, nil
			}),
		}
	}

	// Connect to local SSH proxy. Host-key pinning at build time is not
	// possible because each edge device has a unique key; instead we use
	// trust-on-first-use scoped to the local tunnel port, so a reconnect
	// against the same tunnel must see the same host key.
	config := &ssh.ClientConfig{
		User:            user,
		Auth:            authMethods,
		HostKeyCallback: security.TOFUHostKey(fmt.Sprintf("sshterm-%d", port)),
		Timeout:         30 * time.Second, // Increased timeout for interactive
	}

	// Dial raw TCP first to peek at the protocol header
	rawConn, err := net.DialTimeout("tcp", fmt.Sprintf("localhost:%d", port), 5*time.Second)
	if err != nil {
		wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\nFailed to connect to SSH proxy: %v\r\n", err)))
		return
	}
	defer rawConn.Close()

	// Peek at the first few bytes to check for SSH version string vs plaintext error.
	// The standard requires the server to send "SSH-2.0-...".
	// Use a generous timeout (30s) because for app containers, the EdgeView device
	// must first dial the target IP:port through container networking, which can
	// take several seconds (the device has a 30s dial timeout).
	peekBuf := make([]byte, 4)
	wsConn.WriteMessage(websocket.TextMessage, []byte("\r\nWaiting for remote SSH server...\r\n"))
	rawConn.SetReadDeadline(time.Now().Add(30 * time.Second))
	if _, err := io.ReadFull(rawConn, peekBuf); err != nil {
		rawConn.SetReadDeadline(time.Time{}) // Reset deadline
		wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\n\x1b[1;31mSSH server did not respond within 30s.\x1b[0m\r\nThe device may be unable to reach the target host.\r\nCheck that the application is running and its SSH service is accessible.\r\n")))
		return
	}
	rawConn.SetReadDeadline(time.Time{}) // Reset deadline

	// Check if it looks like SSH
	if string(peekBuf) != "SSH-" {
		// Not SSH - likely a plaintext error message from EdgeView device
		// Read the rest of the message to show the user
		restBuf := make([]byte, 1024)
		rawConn.SetReadDeadline(time.Now().Add(2 * time.Second))
		n2, _ := rawConn.Read(restBuf) // Ignore error, just get what we can

		fullMsg := string(peekBuf) + string(restBuf[:n2])
		cleanMsg := strings.TrimSpace(fullMsg)

		log.Printf("SSH: Protocol mismatch. Received: %q", cleanMsg)
		wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\n\x1b[1;31mConnection rejected by device:\x1b[0m %s\r\n", cleanMsg)))
		return
	}

	// It looks like SSH! Reconstruct the stream using a BufferedConn
	// This "puts back" the bytes we peeked so the SSH library can read them
	sshConn := &BufferedConn{
		Conn: rawConn,
		r:    io.MultiReader(bytes.NewReader(peekBuf), rawConn),
	}

	// Establish SSH connection on existing socket
	c, chans, reqs, err := ssh.NewClientConn(sshConn, fmt.Sprintf("localhost:%d", port), config)
	if err != nil {
		log.Printf("SSH: Authentication failed: %v", err)
		errMsg := err.Error()
		if strings.Contains(errMsg, "unexpected message type 51") || strings.Contains(errMsg, "handshake failed") {
			if password != "" {
				// Password was provided upfront - likely a key issue
				wsConn.WriteMessage(websocket.TextMessage, []byte("\r\n\x1b[1;33mAuthentication Failed: The device rejected the credentials.\x1b[0m\r\n"))
				wsConn.WriteMessage(websocket.TextMessage, []byte("Please check your password and try again.\r\n"))
			} else {
				// Interactive auth was attempted
				wsConn.WriteMessage(websocket.TextMessage, []byte("\r\n\x1b[1;33mAuthentication Failed: The device rejected all authentication methods.\x1b[0m\r\n"))
				wsConn.WriteMessage(websocket.TextMessage, []byte("The device may not support interactive login, or the credentials were incorrect.\r\n"))
				wsConn.WriteMessage(websocket.TextMessage, []byte("If using SSH key auth, the device may still be applying the configuration — wait 1-2 minutes and try again.\r\n"))
			}
		} else if strings.Contains(err.Error(), "unable to authenticate") {
			wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\n\x1b[1;31mAuthentication failed:\x1b[0m %v\r\n", err)))
		} else {
			wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\nFailed to connect: %v\r\n", err)))
		}
		return
	}
	client := ssh.NewClient(c, chans, reqs)
	defer client.Close()

	// Signal that shell phase is active
	close(isShellActive)

	log.Printf("SSH: Connected %s@localhost:%d", user, port)

	session, err := client.NewSession()
	if err != nil {
		wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\nFailed to create session: %v\r\n", err)))
		return
	}
	defer session.Close()

	// Set up PTY
	modes := ssh.TerminalModes{
		ssh.ECHO:          1,
		ssh.TTY_OP_ISPEED: 14400,
		ssh.TTY_OP_OSPEED: 14400,
	}

	// Default size
	cols := 80
	rows := 24
	if colsStr := r.URL.Query().Get("cols"); colsStr != "" {
		fmt.Sscanf(colsStr, "%d", &cols)
	}
	if rowsStr := r.URL.Query().Get("rows"); rowsStr != "" {
		fmt.Sscanf(rowsStr, "%d", &rows)
	}

	if err := session.RequestPty("xterm", rows, cols, modes); err != nil {
		wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\nFailed to request PTY: %v\r\n", err)))
		return
	}

	// Pipe Stdin/Stdout/Stderr
	stdin, _ := session.StdinPipe()
	stdout, _ := session.StdoutPipe()
	stderr, _ := session.StderrPipe()

	// Start shell
	if err := session.Shell(); err != nil {
		wsConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("\r\nFailed to start shell: %v\r\n", err)))
		return
	}

	// Execute initial command if provided
	if initialCommand != "" {
		log.Printf("SSH: Executing initial command: %s", initialCommand)
		// We send it to stdin followed by newline
		stdin.Write([]byte(initialCommand + "\n"))
	}

	// Handle Resizes
	go func() {
		for msg := range resizeChan {
			session.WindowChange(msg.Rows, msg.Cols)
		}
	}()

	// Mutex to protect concurrent WebSocket writes from stdout/stderr goroutines.
	// gorilla/websocket does not support concurrent writers.
	var wsMu sync.Mutex

	// SSH -> WebSocket (Stdout)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := stdout.Read(buf)
			if n > 0 {
				wsMu.Lock()
				wsConn.WriteMessage(websocket.BinaryMessage, buf[:n])
				wsMu.Unlock()
			}
			if err != nil {
				wsConn.Close()
				return
			}
		}
	}()

	// SSH -> WebSocket (Stderr)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := stderr.Read(buf)
			if n > 0 {
				wsMu.Lock()
				wsConn.WriteMessage(websocket.TextMessage, buf[:n])
				wsMu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()

	// WebSocket -> SSH (Stdin)
	for data := range inputChan {
		stdin.Write(data)
	}
}

func (s *HTTPServer) handleGetConnectionProgress(w http.ResponseWriter, r *http.Request) {
	nodeID := r.URL.Query().Get("nodeId")
	if nodeID == "" {
		s.sendError(w, fmt.Errorf("nodeId parameter is required"))
		return
	}

	status := s.app.GetConnectionProgress(nodeID)
	s.sendSuccess(w, map[string]string{"status": status})
}

func (s *HTTPServer) handleCancelConnection(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}
	if req.NodeID == "" {
		s.sendError(w, fmt.Errorf("nodeId is required"))
		return
	}
	s.app.CancelConnection(req.NodeID)
	s.sendSuccess(w, map[string]bool{"cancelled": true})
}

func (s *HTTPServer) handleStartCollectInfo(w http.ResponseWriter, r *http.Request) {
	var req NodeIDRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}
	jobID, err := s.app.StartCollectInfo(req.NodeID)
	if err != nil {
		s.sendError(w, err)
		return
	}
	s.sendSuccess(w, map[string]string{"jobId": jobID})
}

func (s *HTTPServer) handleGetCollectInfoStatus(w http.ResponseWriter, r *http.Request) {
	jobID := r.URL.Query().Get("jobId")
	if jobID == "" {
		s.sendError(w, fmt.Errorf("jobId required"))
		return
	}
	job := s.app.GetCollectInfoJob(jobID)
	if job == nil {
		s.sendError(w, fmt.Errorf("job not found"))
		return
	}
	s.sendSuccess(w, job)
}

func (s *HTTPServer) handleDownloadCollectInfo(w http.ResponseWriter, r *http.Request) {
	jobID := r.URL.Query().Get("jobId")
	if jobID == "" {
		http.Error(w, "jobId required", http.StatusBadRequest)
		return
	}
	job := s.app.GetCollectInfoJob(jobID)
	if job == nil {
		http.Error(w, "job not found", http.StatusNotFound)
		return
	}
	if job.Status != "completed" {
		http.Error(w, "job not completed", http.StatusBadRequest)
		return
	}

	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=\"%s\"", job.Filename))
	http.ServeFile(w, r, job.FilePath)
}

// ── Compose Diagnostics ──────────────────────────────────────────────────────

func (s *HTTPServer) handleStartComposeDiagnostics(w http.ResponseWriter, r *http.Request) {
	var req struct {
		NodeID   string `json:"nodeId"`
		AppName  string `json:"appName"`
		AppIP    string `json:"appIP"`
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}
	if req.NodeID == "" || req.AppIP == "" {
		s.sendError(w, fmt.Errorf("nodeId and appIP are required"))
		return
	}
	if req.Username == "" {
		req.Username = "root"
	}
	jobID, err := s.app.StartComposeDiagnostics(req.NodeID, req.AppName, req.AppIP, req.Username, req.Password)
	if err != nil {
		s.sendError(w, err)
		return
	}
	s.sendSuccess(w, map[string]string{"jobId": jobID})
}

func (s *HTTPServer) handleGetComposeDiagnosticsStatus(w http.ResponseWriter, r *http.Request) {
	jobID := r.URL.Query().Get("jobId")
	if jobID == "" {
		s.sendError(w, fmt.Errorf("jobId required"))
		return
	}
	job := s.app.GetComposeDiagnosticsJob(jobID)
	if job == nil {
		s.sendError(w, fmt.Errorf("job not found"))
		return
	}
	s.sendSuccess(w, job)
}

func (s *HTTPServer) handleDownloadComposeDiagnostics(w http.ResponseWriter, r *http.Request) {
	jobID := r.URL.Query().Get("jobId")
	if jobID == "" {
		http.Error(w, "jobId required", http.StatusBadRequest)
		return
	}
	job := s.app.GetComposeDiagnosticsJob(jobID)
	if job == nil {
		http.Error(w, "job not found", http.StatusNotFound)
		return
	}
	if job.Status != "completed" {
		http.Error(w, "job not completed", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=\"%s\"", job.Filename))
	http.ServeFile(w, r, job.FilePath)
}

func (s *HTTPServer) handleProbeBaseURL(w http.ResponseWriter, r *http.Request) {
	var req struct {
		BaseURL string `json:"baseUrl"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}
	s.sendSuccess(w, zededa.ProbeBaseURL(req.BaseURL))
}

func (s *HTTPServer) handleVerifyToken(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token   string `json:"token"`
		BaseURL string `json:"baseUrl"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.sendError(w, err)
		return
	}

	info, err := s.app.VerifyToken(req.Token, req.BaseURL)
	if err != nil {
		s.sendError(w, err)
		return
	}

	s.sendSuccess(w, info)
}

func main() {
	port := flag.Int("port", 8080, "HTTP server port")
	flag.Parse()

	server := NewHTTPServer(*port)
	server.Start()
}
