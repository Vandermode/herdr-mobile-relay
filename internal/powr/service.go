//go:build linux

// Package powr serves only explicitly shared, local agent instances. It does
// not register the upstream general-purpose relay's HTTP or WebSocket handlers.
package powr

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"

	"github.com/0cv/herdr-mobile-relay/internal/hc"
)

type Spaces interface {
	SharedSpaces(context.Context) ([]hc.SharedSpace, error)
}
type Target struct {
	Terminal   string `json:"terminal"`
	Generation string `json:"generation"`
}
type agent struct {
	Target
	App     string `json:"app"`
	Account string `json:"account,omitempty"`
	Name    string `json:"name"`
	Status  string `json:"status"`
}
type approval struct {
	ID      string `json:"id"`
	Summary string `json:"summary"`
}
type adapterReply struct {
	Target
	OK                                      bool `json:"ok"`
	Core, App, Account, Status, Text, Error string
	CoreDev, CoreIno                        uint64
	Capabilities                            map[string]bool
	Approval                                *approval
	WorkspaceVersion                        uint64
	ShareEpoch                              string
}
type request struct {
	Type string `json:"type"`
	Target
	Text       string `json:"text"`
	RequestID  string `json:"requestId"`
	ApprovalID string `json:"approvalId"`
	Decision   string `json:"decision"`
}
type frame = map[string]any
type view struct {
	target     Target
	approvalID string
}

type Service struct {
	Spaces                      Spaces
	Pin                         *CorePin
	coreChanged                 bool
	Core, AdapterDir, Workspace string
	WorkspaceName               string
	// Session operations and desktop revocation share this lock; a completed
	// revocation is a barrier for every subsequently dispatched operation.
	Mu     sync.Mutex
	views  map[string]view
	seen   map[string]map[string]bool
	epoch  string
	grants map[string]*os.File
	Audit  func(device, op string, target Target, outcome string) error
}

var bare = regexp.MustCompile(`^t[0-9a-z]{1,24}$`)
var requestID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)

func (s *Service) members(ctx context.Context) (hc.SharedSpace, error) {
	if !s.coreAvailable() {
		return hc.SharedSpace{}, errors.New("shared Core changed")
	}
	spaces, err := s.Spaces.SharedSpaces(ctx)
	if err != nil {
		return hc.SharedSpace{}, err
	}
	for _, space := range spaces {
		if space.ID == s.Workspace && space.Version > 0 {
			return space, nil
		}
	}
	return hc.SharedSpace{}, errors.New("workspace unavailable")
}

func (s *Service) call(ctx context.Context, version uint64, target Target, op string, args frame) (adapterReply, error) {
	var reply adapterReply
	if !bare.MatchString(target.Terminal) {
		return reply, errors.New("invalid terminal")
	}
	if !s.coreAvailable() {
		return reply, errors.New("Core unavailable")
	}
	identity := s.Pin.info.Sys().(*syscall.Stat_t)
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	c, err := (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(s.AdapterDir, target.Terminal+".sock"))
	if err != nil {
		return reply, err
	}
	defer c.Close()
	deadline, _ := ctx.Deadline()
	c.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	if args == nil {
		args = frame{}
	}
	args["op"] = op
	args["workspace"] = s.Workspace
	args["workspaceVersion"], args["shareEpoch"] = version, s.epoch
	args["core"] = s.Core
	args["coreDev"], args["coreIno"] = identity.Dev, identity.Ino
	if op != "info" {
		args["generation"] = target.Generation
	}
	if err = json.NewEncoder(c).Encode(args); err != nil {
		return reply, err
	}
	if err = json.NewDecoder(io.LimitReader(c, 512<<10)).Decode(&reply); err != nil {
		return reply, err
	}
	if !reply.OK || reply.ShareEpoch != s.epoch || reply.WorkspaceVersion != version || reply.Core != s.Core || reply.CoreDev != identity.Dev || reply.CoreIno != identity.Ino ||
		reply.Terminal != target.Terminal || reply.Generation == "" ||
		(op != "info" && reply.Generation != target.Generation) ||
		(reply.App != "codex" && reply.App != "claude" && reply.App != "agy") {
		return reply, errors.New("instance unavailable")
	}
	return reply, nil
}

func fail(req request, reason string) frame {
	return frame{"type": "powr_result", "requestId": req.RequestID, "ok": false, "error": reason, "terminal": req.Terminal, "generation": req.Generation}
}

func safeText(text string) bool {
	trimmed := strings.TrimSpace(text)
	return trimmed != "" && len(text) <= 8192 && !strings.HasPrefix(trimmed, "/") && !strings.HasPrefix(trimmed, "!") &&
		strings.IndexFunc(text, func(r rune) bool { return r != '\n' && unicode.In(r, unicode.Cc, unicode.Cf, unicode.Cs) }) < 0
}

// HandleLocked is called only after verifying the device credential inside Mu.
func (s *Service) HandleLocked(ctx context.Context, connection, device string, raw []byte) frame {
	var req request
	if len(raw) > 48<<10 || json.Unmarshal(raw, &req) != nil {
		return fail(req, "invalid_request")
	}
	if s.views == nil {
		s.views = make(map[string]view)
		s.seen = make(map[string]map[string]bool)
	}
	switch req.Type {
	case "powr_list", "powr_open", "powr_send", "powr_interrupt", "powr_approve":
	default:
		return fail(req, "unavailable")
	}
	members, err := s.members(ctx)
	if err != nil {
		delete(s.views, connection)
		return fail(req, "unavailable")
	}
	if req.Type == "powr_list" {
		items := make([]agent, 0)
		for t, name := range members.Terminals {
			r, e := s.call(ctx, members.Version, Target{Terminal: t}, "info", nil)
			if e != nil {
				continue
			}
			items = append(items, agent{r.Target, r.App, r.Account, name, r.Status})
		}
		current, e := s.members(ctx)
		if e != nil || current.Version != members.Version {
			delete(s.views, connection)
			return fail(req, "target_changed")
		}
		sort.Slice(items, func(i, j int) bool { return items[i].Terminal < items[j].Terminal })
		return frame{"type": "powr_list", "workspace": s.Workspace, "workspaceName": s.WorkspaceName, "sessions": items}
	}
	if _, ok := members.Terminals[req.Terminal]; !ok || req.Generation == "" {
		delete(s.views, connection)
		return fail(req, "target_changed")
	}
	info, err := s.call(ctx, members.Version, req.Target, "info", nil)
	if err != nil || info.Target != req.Target {
		delete(s.views, connection)
		return fail(req, "target_changed")
	}
	if req.Type == "powr_open" {
		r, e := s.call(ctx, members.Version, req.Target, "screen", nil)
		if e != nil {
			delete(s.views, connection)
			return fail(req, "target_changed")
		}
		current, e := s.members(ctx)
		if _, ok := current.Terminals[req.Terminal]; e != nil || !ok || current.Version != members.Version {
			delete(s.views, connection)
			return fail(req, "target_changed")
		}
		v := view{target: req.Target}
		if r.App == "agy" || !r.Capabilities["approve"] || r.Approval == nil || r.Approval.ID == "" || r.Approval.Summary == "" {
			r.Approval = nil
		} else {
			v.approvalID = r.Approval.ID
		}
		s.views[connection] = v
		return frame{"type": "powr_screen", "terminal": req.Terminal, "generation": req.Generation,
			"text": r.Text, "approval": r.Approval, "canSend": r.Capabilities["send"], "canInterrupt": r.Capabilities["interrupt"],
			"desktopRequired": r.Approval == nil && (r.Status == "blocked" || r.Status == "approval")}
	}
	v := s.views[connection]
	if v.target != req.Target {
		return fail(req, "target_changed")
	}
	if !requestID.MatchString(req.RequestID) {
		return fail(req, "invalid_request")
	}
	op := strings.TrimPrefix(req.Type, "powr_")
	args := frame{}
	if !info.Capabilities[op] {
		return fail(req, "desktop_required")
	}
	switch op {
	case "send":
		if !safeText(req.Text) {
			return fail(req, "invalid_request")
		}
		args["text"] = req.Text
	case "approve":
		if info.App == "agy" || req.ApprovalID == "" || req.ApprovalID != v.approvalID {
			return fail(req, "already_handled")
		}
		if req.Decision != "allow-once" && req.Decision != "deny" {
			return fail(req, "invalid_request")
		}
		args["approval_id"] = req.ApprovalID
		if req.Decision == "allow-once" {
			args["decision"] = "allow"
		} else {
			args["decision"] = "deny"
		}
	}
	seen := s.seen[connection]
	if seen == nil {
		seen = map[string]bool{}
		s.seen[connection] = seen
	}
	if seen[req.RequestID] {
		return fail(req, "already_handled")
	}
	if len(seen) >= 2048 {
		return fail(req, "reconnect_required")
	}
	if s.Audit == nil || s.Audit(device, op, req.Target, "attempt") != nil {
		return fail(req, "unavailable")
	}
	seen[req.RequestID] = true
	if op == "approve" {
		v.approvalID = ""
		s.views[connection] = v
	}
	grant, err := s.grantFor(device)
	if err == nil {
		args["grant"] = grant
		_, err = s.call(ctx, members.Version, req.Target, op, args)
	}
	outcome := "ok"
	if err != nil {
		outcome = "unconfirmed"
	}
	if e := s.Audit(device, op, req.Target, outcome); e != nil || err != nil {
		return fail(req, "unconfirmed")
	}
	return frame{"type": "powr_result", "requestId": req.RequestID, "ok": true}
}

func (s *Service) Forget(id string) {
	s.Mu.Lock()
	defer s.Mu.Unlock()
	delete(s.views, id)
	delete(s.seen, id)
}

func NewAudit(path string) func(string, string, Target, string) error {
	return func(device, op string, t Target, outcome string) error {
		f, e := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0600)
		if e != nil {
			return e
		}
		defer f.Close()
		row := frame{"time": time.Now().UTC(), "device": device, "action": op, "terminal": t.Terminal, "generation": t.Generation, "outcome": outcome}
		if e = json.NewEncoder(f).Encode(row); e != nil {
			return fmt.Errorf("audit write: %w", e)
		}
		return f.Sync()
	}
}
