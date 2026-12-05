//go:build linux

package powr

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/0cv/herdr-mobile-relay/internal/config"
	"github.com/0cv/herdr-mobile-relay/internal/deviceauth"
	"github.com/0cv/herdr-mobile-relay/internal/protocol"
	"github.com/0cv/herdr-mobile-relay/internal/transport"
	"github.com/skip2/go-qrcode"
)

const AppURL = "https://vandermode.github.io/herdr-mobile-relay/"

var tunnelHost = regexp.MustCompile(`^https://[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$`)

type Gateway struct {
	service *Service
	store   *deviceauth.Store
	hub     *transport.Hub
	address atomic.Value
	closed  atomic.Bool
	slots   chan struct{}
}

func NewGateway(s *Service, privateDir string) (*Gateway, error) {
	store, err := deviceauth.Open(filepath.Join(privateDir, "devices"), deviceauth.WithDesktopManagement())
	if err != nil {
		return nil, err
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	h := transport.NewHub(&config.Config{Token: base64.RawURLEncoding.EncodeToString(key)}, slog.Default())
	h.SetWebSocketReadLimits(8<<10, 96<<10)
	h.SetE2EEAuthResolver(store)
	s.epoch = randomID()
	g := &Gateway{service: s, store: store, hub: h, slots: make(chan struct{}, 16)}
	g.address.Store("")
	h.SetHandler(func(c *transport.ClientConn, m protocol.Inbound, admitted func()) {
		s.Mu.Lock()
		defer s.Mu.Unlock()
		id, ok := c.Identity()
		if !ok || g.closed.Load() || c.Context().Err() != nil {
			return
		}
		cred, live := store.AuthorizeCredential(id.CredentialID, id.CredentialVersion)
		if !live || cred.DeviceID != id.DeviceID || cred.Role != deviceauth.RoleController {
			return
		}
		// Do not release ordered admission until this operation has finished.
		ctx, cancel := context.WithTimeout(c.Context(), 5*time.Second)
		defer cancel()
		result := s.HandleLocked(ctx, c.ID(), id.DeviceID, m.Raw)
		h.Send(c, result)
	})
	h.SetOnDisconnect(func(c *transport.ClientConn) { go s.Forget(c.ID()) })
	return g, nil
}

func (g *Gateway) SetPublicURL(origin string) error {
	if !tunnelHost.MatchString(origin) {
		return errors.New("invalid temporary tunnel hostname")
	}
	g.address.Store(origin)
	return nil
}

func (g *Gateway) Public(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	origin := r.Header.Get("Origin")
	if g.closed.Load() || r.URL.Path != "/ws" || r.Method != http.MethodGet || r.URL.RawQuery != "" ||
		(origin != "https://vandermode.github.io" && origin != "herdr://remote-control") {
		http.NotFound(w, r)
		return
	}
	select {
	case g.slots <- struct{}{}:
		defer func() { <-g.slots }()
		g.hub.HandleWebSocket(w, r)
	default:
		http.Error(w, "busy", http.StatusServiceUnavailable)
	}
}

// Local is bound to a private Unix socket. None of these endpoints are mounted
// on the tunnel listener, including enrollment and device administration.
func (g *Gateway) Local(stop func()) http.Handler {
	m := http.NewServeMux()
	reply := func(w http.ResponseWriter, x any) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(x)
	}
	m.HandleFunc("GET /status", func(w http.ResponseWriter, r *http.Request) {
		reply(w, frame{"active": !g.closed.Load(), "workspace": g.service.Workspace, "workspaceName": g.service.WorkspaceName, "ready": g.address.Load().(string) != "", "devices": g.store.ListCredentials("")})
	})
	m.HandleFunc("POST /pair", func(w http.ResponseWriter, r *http.Request) {
		origin := g.address.Load().(string)
		if origin == "" || g.closed.Load() {
			http.Error(w, "tunnel unavailable", 409)
			return
		}
		i, err := g.store.CreateInvitation("Paired device", deviceauth.RoleController, "en")
		if err != nil {
			http.Error(w, "could not create invitation", 500)
			return
		}
		config, _ := json.Marshal(frame{"v": 1, "id": i.InvitationID, "url": "wss://" + strings.TrimPrefix(origin, "https://") + "/ws", "secret": i.Secret})
		link := AppURL + "#pair=" + base64.RawURLEncoding.EncodeToString(config)
		q, err := qrcode.New(link, qrcode.Medium)
		if err != nil {
			http.Error(w, "could not encode invitation", 500)
			return
		}
		var rows []string
		for _, bits := range q.Bitmap() {
			row := make([]byte, len(bits))
			for j, x := range bits {
				if x {
					row[j] = '1'
				} else {
					row[j] = '0'
				}
			}
			rows = append(rows, string(row))
		}
		reply(w, frame{"qr": rows, "expires": i.ExpiresAt, "pairing": link})
	})
	m.HandleFunc("POST /revoke/{id}", func(w http.ResponseWriter, r *http.Request) {
		g.service.Mu.Lock()
		cred, err := g.store.RevokeCredential(r.PathValue("id"))
		var drainErr error
		if err == nil {
			drainErr = g.service.revokeGrant(cred.DeviceID)
		}
		g.service.Mu.Unlock()
		if err != nil {
			http.Error(w, "device unavailable", 404)
			return
		}
		g.hub.DisconnectCredential(cred.CredentialID, cred.Version)
		if drainErr != nil {
			http.Error(w, "could not confirm pending operations", 500)
			return
		}
		reply(w, frame{"ok": true})
	})
	m.HandleFunc("POST /stop", func(w http.ResponseWriter, r *http.Request) {
		g.service.Mu.Lock()
		g.closed.Store(true)
		err := g.service.revokeAll()
		g.service.Mu.Unlock()
		if err != nil {
			http.Error(w, "could not confirm pending operations", 500)
			return
		}
		reply(w, frame{"ok": true})
		stop()
	})
	return m
}

func (g *Gateway) Close(ctx context.Context) error {
	g.closed.Store(true)
	g.service.Mu.Lock()
	err := g.service.revokeAll()
	g.service.Mu.Unlock()
	return errors.Join(err, g.hub.Shutdown(ctx))
}
