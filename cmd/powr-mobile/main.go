//go:build linux

// powr-mobile is the desktop control program for the restricted mobile relay.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/0cv/herdr-mobile-relay/internal/hc"
	"github.com/0cv/herdr-mobile-relay/internal/powr"
)

type installation struct{ Core, Adapters, Cloudflared string }
type local struct{ dir, socket, config string }

func privateDir(dir string) error {
	if !filepath.IsAbs(dir) {
		return errors.New("absolute runtime directory required")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	st, err := os.Lstat(dir)
	if err != nil || !st.IsDir() || st.Mode().Perm()&0077 != 0 || st.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		return errors.New("insecure runtime directory")
	}
	return nil
}
func paths() (local, error) {
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if runtime == "" {
		runtime = fmt.Sprintf("/run/user/%d", os.Getuid())
	}
	cache, err := os.UserConfigDir()
	if err != nil {
		return local{}, err
	}
	p := local{dir: filepath.Join(runtime, "powr-mobile"), config: filepath.Join(cache, "powr-mobile")}
	p.socket = filepath.Join(p.dir, "desktop.sock")
	if err = privateDir(p.dir); err != nil {
		return p, err
	}
	return p, privateDir(p.config)
}
func (p local) readConfig() (installation, error) {
	var cfg installation
	b, err := os.ReadFile(filepath.Join(p.config, "install.json"))
	if err != nil {
		return cfg, errors.New("configure this machine's approved local Core first")
	}
	if json.Unmarshal(b, &cfg) != nil {
		return cfg, errors.New("invalid installation")
	}
	st, err := os.Lstat(cfg.Core)
	if err != nil || st.Mode()&os.ModeSocket == 0 || st.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		return cfg, errors.New("local Core socket unavailable")
	}
	return cfg, nil
}
func client(p local) *http.Client {
	return &http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", p.socket)
	}}}
}
func request(p local, method, path string) ([]byte, error) {
	req, _ := http.NewRequest(method, "http://desktop"+path, nil)
	r, err := client(p).Do(req)
	if err != nil {
		return nil, err
	}
	defer r.Body.Close()
	b, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if r.StatusCode != 200 {
		return nil, fmt.Errorf("desktop control: %s", strings.TrimSpace(string(b)))
	}
	return b, nil
}

var tunnelURL = regexp.MustCompile(`https://[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com`)

func serve(ctx context.Context, p local, cfg installation, workspace, label string) error {
	lock, err := os.OpenFile(filepath.Join(p.dir, "owner.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return errors.New("another workspace is already shared")
	}
	pin, err := powr.PinCore(cfg.Core)
	if err != nil {
		return err
	}
	defer pin.Close()
	core := hc.NewGuarded(pin.Socket())
	spaces, err := core.SharedSpaces(ctx)
	if err != nil {
		return err
	}
	found := false
	var name string
	for _, s := range spaces {
		if s.ID == workspace {
			found = true
			name = s.Name
		}
	}
	if !found {
		return errors.New("select a workspace on the configured local Core")
	}
	if name == "" {
		name = label
	}
	if err = privateDir(cfg.Adapters); err != nil {
		return err
	}
	runtime, err := os.MkdirTemp(p.dir, "session-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(runtime) // private session state created by this process
	svc := &powr.Service{Spaces: core, Pin: pin, Core: cfg.Core, AdapterDir: cfg.Adapters, Workspace: workspace, WorkspaceName: name, Audit: powr.NewAudit(filepath.Join(p.config, "activity.jsonl"))}
	g, err := powr.NewGateway(svc, runtime)
	if err != nil {
		return err
	}
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		g.Close(shutdown)
	}()
	public, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer public.Close()
	// Holding the exclusive lock proves an old socket is not a live owner.
	if err = os.Remove(p.socket); err != nil && !os.IsNotExist(err) {
		return err
	}
	admin, err := net.Listen("unix", p.socket)
	if err != nil {
		return err
	}
	defer admin.Close()
	if err = os.Chmod(p.socket, 0600); err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	privateServer := &http.Server{Handler: g.Local(cancel), ReadHeaderTimeout: 3 * time.Second}
	publicServer := &http.Server{Handler: http.HandlerFunc(g.Public), ReadHeaderTimeout: 3 * time.Second, MaxHeaderBytes: 8192}
	defer privateServer.Close()
	defer publicServer.Close()
	go func() { privateServer.Serve(admin); cancel() }()
	go func() { publicServer.Serve(public); cancel() }()
	tunnel := exec.CommandContext(ctx, cfg.Cloudflared, "tunnel", "--config", "/dev/null", "--no-autoupdate", "--protocol", "http2", "--url", "http://"+public.Addr().String())
	tunnel.Env = []string{"HOME=" + runtime, "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C"}
	out, err := tunnel.StderrPipe()
	if err != nil {
		return err
	}
	tunnel.Stdout = io.Discard
	tunnel.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM}
	if err = tunnel.Start(); err != nil {
		return err
	}
	ready := make(chan struct{})
	defer cancel()
	go func() {
		scanner := bufio.NewScanner(out)
		found := false
		for scanner.Scan() {
			if !found {
				if u := tunnelURL.FindString(scanner.Text()); u != "" && g.SetPublicURL(u) == nil {
					found = true
					close(ready)
				}
			}
		}
		tunnel.Wait()
		cancel()
	}()
	select {
	case <-ctx.Done():
	case <-time.After(90 * time.Second):
		return errors.New("temporary tunnel did not become ready")
	case <-ready:
		<-ctx.Done()
	}
	// Flush the Unix HTTP response before closing the local socket.
	shutdown, done := context.WithTimeout(context.Background(), 2*time.Second)
	defer done()
	return privateServer.Shutdown(shutdown)
}

func run(args []string) error {
	if len(args) < 1 {
		return errors.New("commands: configure, spaces, status, start, pair, revoke, stop")
	}
	syscall.Umask(0077)
	p, err := paths()
	if err != nil {
		return err
	}
	b, err := runCommand(p, args)
	if err == nil && len(b) > 0 {
		_, err = os.Stdout.Write(b)
	}
	return err
}
func runCommand(p local, args []string) ([]byte, error) {
	switch args[0] {
	case "configure":
		if len(args) != 4 {
			return nil, errors.New("configure CORE_SOCKET ADAPTER_DIRECTORY CLOUDFLARED_BINARY")
		}
		for _, s := range args[1:] {
			if !filepath.IsAbs(s) {
				return nil, errors.New("all paths must be absolute")
			}
		}
		core, err := filepath.EvalSymlinks(args[1])
		if err != nil {
			return nil, err
		}
		if st, e := os.Stat(core); e != nil || st.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("expected local unix socket")
		}
		if err = privateDir(args[2]); err != nil {
			return nil, err
		}
		if st, e := os.Stat(args[3]); e != nil || !st.Mode().IsRegular() || st.Mode()&0111 == 0 {
			return nil, errors.New("cloudflared executable unavailable")
		}
		if _, e := request(p, "GET", "/status"); e == nil {
			return nil, errors.New("stop the current share before configuration")
		}
		cfg, _ := json.Marshal(installation{core, args[2], args[3]})
		f, err := os.CreateTemp(p.config, ".config-")
		if err != nil {
			return nil, err
		}
		defer os.Remove(f.Name())
		_, err = f.Write(cfg)
		ce := f.Close()
		if err != nil {
			return nil, err
		}
		if ce != nil {
			return nil, ce
		}
		return nil, os.Rename(f.Name(), filepath.Join(p.config, "install.json"))
	case "status":
		b, e := request(p, "GET", "/status")
		if e != nil && (errors.Is(e, syscall.ENOENT) || errors.Is(e, syscall.ECONNREFUSED)) {
			return []byte(`{"active":false,"ready":false,"devices":[]}`), nil
		}
		return b, e
	case "pair":
		return request(p, "POST", "/pair")
	case "stop":
		return request(p, "POST", "/stop")
	case "revoke":
		if len(args) != 2 || !regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`).MatchString(args[1]) {
			return nil, errors.New("invalid credential identifier")
		}
		return request(p, "POST", "/revoke/"+args[1])
	}
	cfg, err := p.readConfig()
	if err != nil {
		return nil, err
	}
	if args[0] == "spaces" {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		spaces, e := hc.NewGuarded(cfg.Core).SharedSpaces(ctx)
		if e != nil {
			return nil, e
		}
		return json.Marshal(spaces)
	}
	if (len(args) != 2 && len(args) != 3) || (args[0] != "serve" && args[0] != "start") {
		return nil, errors.New("expected start WORKSPACE [DISPLAY_NAME]")
	}
	var label string
	if len(args) == 3 {
		label = strings.TrimSpace(args[2])
		if len(label) > 200 || !utf8.ValidString(label) || strings.IndexFunc(label, func(r rune) bool { return !unicode.IsPrint(r) }) >= 0 {
			return nil, errors.New("invalid workspace display name")
		}
	}
	if args[0] == "serve" {
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
		defer cancel()
		return nil, serve(ctx, p, cfg, args[1], label)
	}
	if _, e := request(p, "GET", "/status"); e == nil {
		return nil, errors.New("stop existing share first")
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(exe, "serve", args[1], label)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-exited:
			return nil, errors.New("share did not start on the configured Core")
		case <-timeout.C:
			cmd.Process.Kill()
			return nil, errors.New("local service timed out")
		case <-tick.C:
			if b, e := request(p, "GET", "/status"); e == nil {
				var st struct{ Workspace string }
				if json.Unmarshal(b, &st) == nil && st.Workspace == args[1] {
					return b, nil
				}
				return nil, errors.New("another workspace is active")
			}
		}
	}
}
func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
