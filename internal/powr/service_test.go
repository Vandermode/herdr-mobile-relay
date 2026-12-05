//go:build linux

package powr

import (
	"context"
	"encoding/json"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/0cv/herdr-mobile-relay/internal/hc"
)

type testSpaces []hc.SharedSpace

func (s testSpaces) SharedSpaces(context.Context) ([]hc.SharedSpace, error) { return s, nil }

func TestScopedRemoteOperations(t *testing.T) {
	d, err := os.MkdirTemp("/tmp", "mobile-test-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(d)
	core := filepath.Join(d, "core.sock")
	listener, e := net.Listen("unix", core)
	if e != nil {
		t.Fatal(e)
	}
	defer listener.Close()
	coreInfo, _ := os.Stat(core)
	id := coreInfo.Sys().(*syscall.Stat_t)
	l, e := net.Listen("unix", filepath.Join(d, "t1.sock"))
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	gen := "first"
	pending := "test-permission"
	var mu sync.Mutex
	var sent []string
	go func() {
		for {
			c, e := l.Accept()
			if e != nil {
				return
			}
			func() {
				defer c.Close()
				mu.Lock()
				defer mu.Unlock()
				var r map[string]any
				if json.NewDecoder(c).Decode(&r) != nil {
					return
				}
				op := r["op"]
				ok := op == "info" || r["generation"] == gen
				out := frame{"ok": ok, "app": "codex", "core": core, "coreDev": id.Dev, "coreIno": id.Ino, "terminal": "t1", "generation": gen, "workspaceVersion": r["workspaceVersion"], "shareEpoch": r["shareEpoch"], "capabilities": map[string]bool{"send": true, "approve": true}}
				if op == "screen" {
					out["text"] = "synthetic"
					if pending != "" {
						out["approval"] = approval{pending, "Sample permission"}
					}
				}
				if op == "approve" {
					if pending == "" || r["approval_id"] != pending {
						out["ok"] = false
					} else {
						pending = ""
					}
				}
				if op == "send" && ok {
					sent = append(sent, r["text"].(string))
				}
				json.NewEncoder(c).Encode(out)
			}()
		}
	}()
	spaces := testSpaces{{ID: "a", Name: "Same", Version: 1, Terminals: map[string]string{"t1": "Codex", "t2": "shell"}}, {ID: "b", Name: "Same", Version: 1, Terminals: map[string]string{"t3": "secret"}}}
	pin, err := PinCore(core)
	if err != nil {
		t.Fatal(err)
	}
	defer pin.Close()
	s := Service{Spaces: spaces, Pin: pin, Workspace: "a", AdapterDir: d, Core: core, epoch: randomID(), Audit: NewAudit(filepath.Join(d, "audit"))}
	defer s.revokeAll()
	raw := func(f frame) frame { b, _ := json.Marshal(f); return s.HandleLocked(t.Context(), "phone", "device", b) }
	opened := func(g string) frame { return raw(frame{"type": "powr_open", "terminal": "t1", "generation": g}) }
	send := func(g, id string) frame {
		return raw(frame{"type": "powr_send", "terminal": "t1", "generation": g, "requestId": id, "text": "sample-private-message"})
	}
	list := raw(frame{"type": "powr_list"})["sessions"].([]agent)
	if len(list) != 1 || list[0].Terminal != "t1" {
		t.Fatal("unexpected scoped inventory", list)
	}
	if send(gen, "before")["ok"] != false {
		t.Fatal("write before selecting")
	}
	if raw(frame{"type": "powr_open", "terminal": "t3", "generation": gen})["ok"] != false {
		t.Fatal("other workspace")
	}
	if opened(gen)["text"] != "synthetic" || send(gen, "once")["ok"] != true || send(gen, "once")["ok"] != false {
		t.Fatal("wrong prompt delivery")
	}
	mu.Lock()
	pending = ""
	mu.Unlock() // the desktop resolved this exact request
	approve := func() frame {
		return raw(frame{"type": "powr_approve", "terminal": "t1", "generation": gen, "requestId": "approve", "approvalId": "test-permission", "decision": "allow-once"})
	}
	if approve()["ok"] != false {
		t.Fatal("stale desktop approval")
	}
	mu.Lock()
	gen = "second"
	mu.Unlock()
	if send("first", "stale")["ok"] != false || send("second", "no-view")["ok"] != false {
		t.Fatal("old view admitted after replacement")
	}
	if opened("second")["text"] != "synthetic" {
		t.Fatal("cannot re-open")
	}
	delete(spaces[0].Terminals, "t1")
	if send("second", "moved")["ok"] != false {
		t.Fatal("moved workspace still writable")
	}
	for _, op := range []string{"terminal.send", "launch", "revoke_device", "terminal.keys", "powr_revoke"} {
		if raw(frame{"type": op})["ok"] != false {
			t.Fatal(op)
		}
	}
	mu.Lock()
	if len(sent) != 1 {
		t.Fatal(sent)
	}
	mu.Unlock()
	a, _ := os.ReadFile(filepath.Join(d, "audit"))
	if strings.Contains(string(a), "sample-private-message") || !strings.Contains(string(a), "attempt") {
		t.Fatal("invalid audit content")
	}
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	replacement, err := net.Listen("unix", core)
	if err != nil {
		t.Fatal(err)
	}
	defer replacement.Close()
	if raw(frame{"type": "powr_list"})["ok"] != false {
		t.Fatal("share followed a replacement Core")
	}
}

func TestPublicEndpointIsolation(t *testing.T) {
	g, err := NewGateway(&Service{}, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close(t.Context())
	for _, path := range []string{"/", "/pair", "/status", "/revoke/phone", "/ws?token=secret", "/index.html"} {
		req := httptest.NewRequest("GET", path, nil)
		req.Header.Set("Origin", "https://vandermode.github.io")
		req.Header.Set("Upgrade", "websocket")
		w := httptest.NewRecorder()
		g.Public(w, req)
		if w.Code != 404 {
			t.Fatalf("%s = %d", path, w.Code)
		}
	}
	req := httptest.NewRequest("GET", "/ws", nil)
	req.Header.Set("Origin", "https://unknown.example")
	w := httptest.NewRecorder()
	g.Public(w, req)
	if w.Code != 404 {
		t.Fatal("untrusted browser origin")
	}
	if err := g.SetPublicURL("https://test.trycloudflare.com.evil.example"); err == nil {
		t.Fatal("wrong tunnel hostname")
	}
	for range cap(g.slots) {
		g.slots <- struct{}{}
	}
	for origin, expected := range map[string]int{
		"https://vandermode.github.io": 503, "herdr://remote-control": 503,
		"": 404, "https://remote-control": 404, "herdr://remote-control.evil": 404,
	} {
		req.Header.Set("Origin", origin)
		w = httptest.NewRecorder()
		g.Public(w, req)
		if w.Code != expected {
			t.Errorf("origin %q: got %d, want %d", origin, w.Code, expected)
		}
	}
}

func TestRevokeWaitsForAdapterSubmission(t *testing.T) {
	s := Service{AdapterDir: t.TempDir()}
	token, err := s.grantFor("device")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.AdapterDir, ".powr-grants", token)
	submission, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer submission.Close()
	if err := syscall.Flock(int(submission.Fd()), syscall.LOCK_SH); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.revokeAll() }()
	select {
	case <-done:
		t.Fatal("revocation acknowledged before provider submission")
	case <-time.After(30 * time.Millisecond):
	}
	if err := syscall.Flock(int(submission.Fd()), syscall.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatal("grant still available")
	}
	info, err := submission.Stat()
	if err != nil || info.Sys().(*syscall.Stat_t).Nlink != 0 {
		t.Fatal("queued descriptor still linked")
	}
}
