package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	qrcode "github.com/skip2/go-qrcode"
)

type mobileServer struct {
	sync.Mutex
	server               *http.Server
	retry                *mobileRetry
	legacyCertificate    bool
	invite, problem, pin string
	expires              time.Time
	pending              *pendingPhone
	confirmationExpired  bool
}

// One receipt may be outstanding per invitation. It is not a device grant.
type pendingPhone struct {
	id, name string
	digest   [sha256.Size]byte
}

type mobileRetry struct {
	timer          *time.Timer
	missingAddress string // Only an absent IP can resume early on a status refresh.
}

var overlay = netip.MustParsePrefix("100.64.0.0/10")

func privateIP(ip netip.Addr) bool {
	return ip.Is4() && (ip.IsPrivate() || overlay.Contains(ip) || ip.IsLoopback())
}

// Only the IP identifies a listener. Adapter names are local display hints
// and more than one active interface can carry the same address.
type mobileAdapters map[string][]string

func mobileHosts() (mobileAdapters, error) {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil, errMobileListen
	}
	hosts := mobileAdapters{}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addresses, err := iface.Addrs()
		if err != nil {
			return nil, errMobileListen
		}
		for _, addr := range addresses {
			prefix, err := netip.ParsePrefix(addr.String())
			if err == nil && privateIP(prefix.Addr()) {
				ip := prefix.Addr().String()
				hosts[ip] = append(hosts[ip], iface.Name)
			}
		}
	}
	return hosts, nil
}

const mobileCertLifetime = 365 * 24 * time.Hour

// Existing phones pin the exact leaf. Keep a valid legacy identity until
// all devices have been unpaired, even when a newer client cannot parse it.
func identity(host string, saved []byte, paired bool) (tls.Certificate, []byte, error) {
	var der [2][]byte
	var leaf *x509.Certificate
	var err error
	now := time.Now()
	if len(saved) > 0 {
		if err := json.Unmarshal(saved, &der); err != nil {
			return tls.Certificate{}, nil, err
		}
		leaf, err = x509.ParseCertificate(der[0])
		if err != nil {
			return tls.Certificate{}, nil, err
		}
		if !now.Before(leaf.NotAfter) || (!paired && len(leaf.Issuer.Names) == 0) {
			saved = nil
		}
	}
	if len(saved) == 0 {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return tls.Certificate{}, nil, err
		}
		serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
		if err != nil {
			return tls.Certificate{}, nil, err
		}
		start := now.Add(-time.Hour)
		cert := &x509.Certificate{
			SerialNumber: serial,
			// The subject also supplies the issuer of a self-signed leaf.
			Subject:     pkix.Name{CommonName: "One IDE"},
			NotBefore:   start,
			NotAfter:    start.Add(mobileCertLifetime),
			IPAddresses: []net.IP{net.ParseIP(host)},
			KeyUsage:    x509.KeyUsageDigitalSignature,
			ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		}
		der[0], err = x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
		if err != nil {
			return tls.Certificate{}, nil, err
		}
		leaf, err = x509.ParseCertificate(der[0])
		if err != nil {
			return tls.Certificate{}, nil, err
		}
		der[1], err = x509.MarshalECPrivateKey(key)
		if err != nil {
			return tls.Certificate{}, nil, err
		}
		saved, err = json.Marshal(der)
		if err != nil {
			return tls.Certificate{}, nil, err
		}
	}
	key, err := x509.ParseECPrivateKey(der[1])
	return tls.Certificate{Certificate: [][]byte{der[0]}, PrivateKey: key, Leaf: leaf}, saved, err
}

var errMobileListen = errors.New("无法监听该地址，请检查网卡和端口")
var errMobileAddress = errors.New("当前网络没有此地址，请检查电脑的网络连接")

func (a *app) resumeMobile() {
	var addr string
	if a.db.QueryRow("SELECT address FROM mobile_listener WHERE enabled=1").Scan(&addr) == nil {
		m := &a.mobile
		m.Lock()
		defer m.Unlock()
		a.restoreMobile(addr, time.Second)
	}
}

// Wi-Fi and VPN addresses may appear after the desktop starts. Retry only
// the saved endpoint, never an alternate interface. Caller holds m.Lock().
func (a *app) restoreMobile(address string, delay time.Duration) {
	err := a.startMobile(address, "")
	if errors.Is(err, errMobileListen) || errors.Is(err, errMobileAddress) {
		a.retryMobile(address, delay, err)
	} else if err != nil {
		a.mobile.problem = err.Error()
	}
}

// Retire the old listener and invitation, keeping the original endpoint,
// identity and device grants. Caller holds m.Lock().
func (a *app) retryMobile(address string, delay time.Duration, cause error) {
	m := &a.mobile
	m.close()
	m.problem = cause.Error()
	retry := &mobileRetry{}
	if errors.Is(cause, errMobileAddress) {
		retry.missingAddress = address
	}
	retry.timer = time.AfterFunc(delay, func() {
		m.Lock()
		defer m.Unlock()
		// Stop may have raced a callback already waiting for the lock.
		if m.retry != retry || a.ctx.Err() != nil {
			return
		}
		m.retry = nil
		a.restoreMobile(address, min(2*delay, 30*time.Second))
	})
	m.retry = retry
}

func (a *app) stopMobile() {
	m := &a.mobile
	m.Lock()
	defer m.Unlock()
	m.close()
}

func (m *mobileServer) close() {
	if m.retry != nil {
		m.retry.timer.Stop()
		m.retry = nil
	}
	if m.server != nil {
		m.server.Close()
		m.server = nil
	}
	m.clearInvitation()
	m.problem = ""
	m.legacyCertificate = false
}

// Caller holds m.Lock().
func (a *app) startMobile(address, replaceAddress string) error {
	m := &a.mobile
	if m.server != nil || m.retry != nil {
		return errors.New("请先关闭当前连接")
	}
	endpoint, err := netip.ParseAddrPort(address)
	if err != nil || endpoint.Port() < 1024 || !privateIP(endpoint.Addr()) {
		return errors.New("请选择本机可用的内网地址和 1024 到 65535 的端口")
	}
	host := endpoint.Addr().String()
	hosts, err := mobileHosts()
	if err != nil {
		return err
	}
	if hosts[host] == nil {
		return errMobileAddress
	}
	var saved []byte
	var previous string
	var paired bool
	if err = a.db.QueryRow("SELECT address,identity,EXISTS(SELECT 1 FROM mobile_devices) FROM mobile_listener").Scan(&previous, &saved, &paired); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	// Compare endpoints by value so padding a port cannot rotate the identity.
	address = endpoint.String()
	old, _ := netip.ParseAddrPort(previous)
	changed := old != endpoint
	if changed {
		if paired && replaceAddress != previous {
			return errors.New("请确认更换原地址并移除所有手机的配对和授权")
		}
		saved = nil
	}
	cert, data, err := identity(host, saved, paired)
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp4", address)
	if err != nil {
		return fmt.Errorf("%w：%w", errMobileListen, err)
	}
	tx, err := a.db.Begin()
	if err != nil {
		ln.Close()
		return err
	}
	defer tx.Rollback()
	if changed || (len(saved) > 0 && !bytes.Equal(saved, data)) {
		_, err = tx.Exec("DELETE FROM mobile_devices")
	}
	if err == nil {
		_, err = tx.Exec("INSERT OR REPLACE INTO mobile_listener VALUES(1,?,1,?)", address, data)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		ln.Close()
		return err
	}
	pin := sha256.Sum256(cert.Certificate[0])
	m.pin = base64.RawURLEncoding.EncodeToString(pin[:])
	m.legacyCertificate = len(cert.Leaf.Issuer.Names) == 0
	m.problem = ""
	srv := &http.Server{Addr: address, ReadHeaderTimeout: 10 * time.Second, WriteTimeout: 120 * time.Second, IdleTimeout: 45 * time.Second, MaxHeaderBytes: 16384, ErrorLog: log.New(io.Discard, "", 0)}
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { a.mobileRequest(srv, w, r) })
	m.server = srv
	listener := tls.NewListener(ln, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS13})
	go func() {
		err := srv.Serve(listener)
		m.Lock()
		defer m.Unlock()
		if m.server == srv {
			a.retryMobile(address, time.Second, err)
		}
	}()
	return nil
}

// A socket can stay open after Wi-Fi or a VPN loses its address. Check at
// status refresh and before issuing a QR code, without a background poll.
// An enumeration failure alone must not tear down a working listener.
func (a *app) refreshMobileHosts() (mobileAdapters, error) {
	hosts, err := mobileHosts()
	if err != nil {
		return nil, err
	}
	m := &a.mobile
	if srv := m.server; srv != nil {
		host, _, _ := net.SplitHostPort(srv.Addr)
		if hosts[host] == nil {
			a.retryMobile(srv.Addr, time.Second, errMobileAddress)
		}
	} else if retry := m.retry; retry != nil && retry.missingAddress != "" && a.ctx.Err() == nil {
		host, _, _ := net.SplitHostPort(retry.missingAddress)
		if hosts[host] != nil {
			// The old IP returned. Retire the timer before rebinding. A
			// still-busy port falls back to the normal retry schedule.
			m.close()
			a.restoreMobile(retry.missingAddress, time.Second)
		}
	}
	return hosts, nil
}

// Caller holds m.Lock(). Honor the whole-second deadline shown by the desktop,
// and keep the elapsed-time limit if the wall clock moves backwards.
func (m *mobileServer) expireInvitation() {
	if m.invite == "" && m.pending == nil {
		return
	}
	now := time.Now()
	if now.Unix() >= m.expires.Unix() || !now.Before(m.expires) {
		wasConfirming := m.pending != nil
		m.clearInvitation()
		m.confirmationExpired = wasConfirming
	}
}

func (m *mobileServer) clearInvitation() {
	m.invite = ""
	m.pending = nil
	m.confirmationExpired = false
}

func (a *app) mobileStatus() (object, error) {
	m := &a.mobile
	m.Lock()
	defer m.Unlock()
	adapters, err := a.refreshMobileHosts()
	if err != nil {
		return nil, err
	}
	hosts := make([]string, 0, len(adapters))
	for ip, names := range adapters {
		hosts = append(hosts, ip)
		slices.Sort(names)
		adapters[ip] = slices.Compact(names)
	}
	slices.Sort(hosts)
	devices, err := a.rows("SELECT id,name,created," + mobileAccessColumns + " FROM mobile_devices ORDER BY created DESC")
	if err != nil {
		return nil, err
	}
	var address string
	_ = a.db.QueryRow("SELECT address FROM mobile_listener").Scan(&address)
	m.expireInvitation()
	return object{
		"hosts": hosts, "adapters": adapters, "address": address,
		"running": m.server != nil, "retrying": m.retry != nil,
		"problem": m.problem, "devices": devices, "legacyCertificate": m.legacyCertificate,
		"inviting": m.invite != "", "confirming": m.pending != nil,
		"confirmationExpired": m.confirmationExpired,
	}, nil
}

func (a *app) manageMobile(path string, p input) (any, error) {
	m := &a.mobile
	m.Lock()
	defer m.Unlock()
	switch path {
	case "/mobile/access":
		return nil, a.setMobileAccess(p)
	case "/mobile/start":
		return nil, a.startMobile(p.Path, p.ReplaceAddress)
	case "/mobile/stop":
		m.close()
		_, err := a.db.Exec("UPDATE mobile_listener SET enabled=0")
		return nil, err
	case "/mobile/revoke":
		_, err := a.db.Exec("DELETE FROM mobile_devices WHERE id=?", p.ID)
		return nil, err
	case "/mobile/cancel":
		m.clearInvitation()
	case "/mobile/invite":
		if _, err := a.refreshMobileHosts(); err != nil {
			return nil, err
		}
		if m.retry != nil {
			return nil, errMobileListen
		}
		if m.server == nil {
			return nil, errors.New("请先开启手机连接")
		}
		nonce := rand.Text()
		code := "oneide:1:" + m.server.Addr + ":" + m.pin + ":" + nonce
		// A negative size fixes the pixels per module, including the quiet zone.
		// The desktop displays the PNG at 2x density (four CSS pixels per module).
		png, err := qrcode.Encode(code, qrcode.Medium, -8)
		if err != nil {
			return nil, err
		}
		m.clearInvitation()
		m.invite = nonce
		m.expires = time.Now().Add(2 * time.Minute)
		return object{"code": code, "png": base64.StdEncoding.EncodeToString(png), "expires": m.expires.Unix()}, nil
	}
	return nil, nil
}

func (a *app) registerPhone(w http.ResponseWriter, phone *pendingPhone) bool {
	const insert = "INSERT INTO mobile_devices(id,name,digest) VALUES(?,?,?)"
	if _, err := a.db.Exec(insert, phone.id, phone.name, phone.digest[:]); err != nil {
		http.Error(w, "cannot save device", http.StatusInternalServerError)
		return false
	}
	return true
}

func (a *app) pair(srv *http.Server, w http.ResponseWriter, r *http.Request) {
	var req struct {
		Code, Name string
		Confirm    bool
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil || strings.TrimSpace(req.Name) == "" || len(req.Name) > 128 {
		http.Error(w, "invalid request", 400)
		return
	}
	m := &a.mobile
	m.Lock()
	defer m.Unlock()
	m.expireInvitation()
	if m.server != srv || m.invite == "" || subtle.ConstantTimeCompare([]byte(m.invite), []byte(req.Code)) != 1 {
		http.Error(w, "invalid invitation", 401)
		return
	}
	token := rand.Text() + rand.Text()
	phone := &pendingPhone{id: rand.Text(), name: req.Name, digest: sha256.Sum256([]byte(token))}
	if req.Confirm {
		// Consume the QR now but do not grant access until the phone proves
		// it received the response. Keep the original invitation deadline.
		m.pending = phone
	} else if !a.registerPhone(w, phone) {
		return
	}
	m.invite = ""
	w.Header().Set("Content-Type", "application/json")
	if req.Confirm {
		w.WriteHeader(http.StatusAccepted)
	}
	_ = json.NewEncoder(w).Encode(object{"token": token, "pairingRef": phone.id[:8]})
}

func (a *app) confirmPairing(srv *http.Server, w http.ResponseWriter, r *http.Request) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	digest := sha256.Sum256([]byte(token))
	m := &a.mobile
	m.Lock()
	defer m.Unlock()
	m.expireInvitation()
	if !ok || m.server != srv || m.pending == nil || subtle.ConstantTimeCompare(digest[:], m.pending.digest[:]) != 1 {
		http.Error(w, "invalid receipt", http.StatusUnauthorized)
		return
	}
	phone := m.pending
	m.pending = nil
	if a.registerPhone(w, phone) {
		w.WriteHeader(http.StatusNoContent)
	}
}

type mobileSnapshot struct {
	*workspaceSnapshot
	Mobile mobileAccess `json:"mobile"`
}

func (a *app) mobileState(r *http.Request, access mobileAccess) (*mobileSnapshot, error) {
	q := r.URL.Query()
	project := q.Get("project")
	overview := project == "" && q.Get("overview") == "1"
	// Read before the transaction. A concurrent write may cause one extra
	// refresh but cannot tag stale data with a newer revision.
	a.mu.Lock()
	revision := a.revision
	a.mu.Unlock()
	view := fmt.Sprintf("%s:%q:%t:%q:%q:%t", revision, project, overview, access.PairingRef, access.Root, access.Commands)
	digest := sha256.Sum256([]byte(view))
	access.Revision = base64.RawURLEncoding.EncodeToString(digest[:])
	access.Multipart = true
	if q.Get("since") == access.Revision {
		return nil, nil // JSON null keeps the phone's matching in-memory snapshot.
	}
	state, err := a.state(r.Context(), project, overview)
	if err != nil {
		return nil, err
	}
	// Only the mobile protocol uses slash-separated paths on Windows.
	// This snapshot belongs to this request alone.
	if filepath.Separator != '/' {
		access.Root = filepath.ToSlash(access.Root)
		for _, p := range state.Projects {
			p["path"] = filepath.ToSlash(p["path"].(string))
		}
		for _, g := range state.Goals {
			raw, ok := g["execution"].(json.RawMessage)
			if !ok { // The overview omits execution settings.
				continue
			}
			var config execution
			if err := json.Unmarshal(raw, &config); err != nil {
				return nil, err
			}
			config.Cwd = filepath.ToSlash(config.Cwd)
			g["execution"] = config
		}
	}
	return &mobileSnapshot{workspaceSnapshot: state, Mobile: access}, nil
}

func (a *app) mobileRequest(srv *http.Server, w http.ResponseWriter, r *http.Request) {
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil || !privateIP(peer.Addr()) || r.Host != srv.Addr || r.Header.Get("Origin") != "" {
		http.Error(w, "forbidden", 403)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	r.Body = http.MaxBytesReader(w, r.Body, requestBodyLimit(r))
	if r.Method == "POST" && r.URL.Path == "/pair" {
		a.pair(srv, w, r)
		return
	}
	if r.Method == "POST" && r.URL.Path == "/pair/confirm" {
		a.confirmPairing(srv, w, r)
		return
	}
	if phone := a.authorizeMobile(w, r); phone != nil {
		a.route(w, r, phone)
	}
}

// Use the same device and route checks before reading a request and before
// applying a phone action. Desktop and MCP credentials never grant phone access.
func (a *app) authorizeMobile(w http.ResponseWriter, r *http.Request) *mobileAccess {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || token == "" {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return nil
	}
	digest := sha256.Sum256([]byte(token))
	var phone mobileAccess
	const query = "SELECT " + mobileAccessColumns + " FROM mobile_devices WHERE digest=?"
	err := a.db.QueryRowContext(r.Context(), query, digest[:]).Scan(&phone.PairingRef, &phone.Root, &phone.Commands)
	if err != nil {
		// Phones treat a 401 as permanent revocation. A failed lookup is retryable.
		if errors.Is(err, sql.ErrNoRows) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		} else {
			http.Error(w, "device lookup unavailable", http.StatusServiceUnavailable)
		}
		return nil
	}
	switch r.Method + " " + r.URL.Path {
	case "GET /state", "GET /usage", "GET /turns/trace", "GET /attachments",
		"GET /agents/options", "POST /agents/options", "POST /permission",
		"POST /goals", "POST /goals/edit", "POST /goals/start", "POST /goals/pause",
		"POST /goals/archive", "POST /goals/unarchive", "POST /goals/delete",
		"POST /comments", "POST /comments/retry", "POST /comments/resolve", "POST /comments/reopen",
		"GET /projects/tree", "GET /projects/files", "GET /templates",
		"GET /projects/file", "HEAD /projects/file", "POST /artifacts/delete",
		"GET /projects/folders", "POST /projects/folders/create", "POST /projects/create", "POST /projects/open":
		return &phone
	case "GET /projects/tasks", "GET /projects/runs", "POST /projects/run", "POST /projects/stop":
		if phone.Commands {
			return &phone
		}
	}
	http.Error(w, "forbidden", http.StatusForbidden)
	return nil
}
