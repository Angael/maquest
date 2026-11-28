package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"
)

const (
	pendingTTL  = 10 * time.Minute
	codeTTL     = 5 * time.Minute
	userinfoURL = "https://openidconnect.googleapis.com/v1/userinfo"
)

var challengeRe = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// pending is an /auth/start request waiting for Google's callback.
type pending struct {
	port      int
	state     string
	challenge string
	expires   time.Time
}

// grant is a one-time code waiting to be exchanged at /auth/token.
type grant struct {
	email     string
	challenge string
	expires   time.Time
}

// Auth implements the browser + loopback sign-in flow.
type Auth struct {
	store    *Store
	oauth    *oauth2.Config // nil in dev mode
	allowed  map[string]bool
	devEmail string
	userinfo string // overridable in tests

	mu      sync.Mutex
	pending map[string]pending // keyed by our own Google state
	codes   map[string]grant
}

func newAuth(cfg Config, store *Store) *Auth {
	a := &Auth{
		store:    store,
		allowed:  map[string]bool{},
		devEmail: cfg.DevEmail,
		userinfo: userinfoURL,
		pending:  map[string]pending{},
		codes:    map[string]grant{},
	}
	for _, e := range cfg.AllowedEmails {
		a.allowed[e] = true
	}
	if cfg.DevEmail == "" {
		a.oauth = &oauth2.Config{
			ClientID:     cfg.GoogleClientID,
			ClientSecret: cfg.GoogleClientSecret,
			RedirectURL:  strings.TrimRight(cfg.PublicURL, "/") + "/auth/callback",
			Scopes:       []string{"openid", "email"},
			Endpoint:     google.Endpoint,
		}
	}
	return a
}

func (a *Auth) routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /auth/start", a.start)
	mux.HandleFunc("GET /auth/callback", a.callback)
	mux.HandleFunc("POST /auth/token", a.token)
}

func loopback(port int, state string, params url.Values) string {
	params.Set("state", state)
	return fmt.Sprintf("http://127.0.0.1:%d/callback?%s", port, params.Encode())
}

func (a *Auth) start(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	port, err := strconv.Atoi(q.Get("port"))
	if err != nil || port < 1024 || port > 65535 {
		writeError(w, http.StatusBadRequest, "bad_request", "port must be an integer in 1024-65535")
		return
	}
	state := q.Get("state")
	if state == "" || len(state) > 200 {
		writeError(w, http.StatusBadRequest, "bad_request", "state must be 1-200 characters")
		return
	}
	challenge := q.Get("challenge")
	if !challengeRe.MatchString(challenge) {
		writeError(w, http.StatusBadRequest, "bad_request", "challenge must be 43 base64url characters")
		return
	}
	if a.devEmail != "" {
		code := a.issueCode(a.devEmail, challenge)
		http.Redirect(w, r, loopback(port, state, url.Values{"code": {code}}), http.StatusFound)
		return
	}
	key := randomHex(16)
	a.mu.Lock()
	a.sweep()
	a.pending[key] = pending{port: port, state: state, challenge: challenge, expires: time.Now().Add(pendingTTL)}
	a.mu.Unlock()
	http.Redirect(w, r, a.oauth.AuthCodeURL(key, oauth2.SetAuthURLParam("prompt", "select_account")), http.StatusFound)
}

func (a *Auth) callback(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	a.mu.Lock()
	p, ok := a.pending[q.Get("state")]
	delete(a.pending, q.Get("state"))
	a.mu.Unlock()
	if !ok || time.Now().After(p.expires) {
		writeError(w, http.StatusBadRequest, "bad_state", "sign-in expired or unknown; start again from the app")
		return
	}
	fail := func(reason string) {
		http.Redirect(w, r, loopback(p.port, p.state, url.Values{"error": {reason}}), http.StatusFound)
	}
	if q.Get("error") != "" || q.Get("code") == "" {
		fail("denied")
		return
	}
	email, err := a.googleEmail(r.Context(), q.Get("code"))
	if err != nil {
		slog.Warn("google sign-in failed", "err", err)
		fail("failed")
		return
	}
	if !a.allowed[email] {
		slog.Warn("sign-in not allowed", "email", email)
		fail("not_allowed")
		return
	}
	code := a.issueCode(email, p.challenge)
	http.Redirect(w, r, loopback(p.port, p.state, url.Values{"code": {code}}), http.StatusFound)
}

func (a *Auth) googleEmail(ctx context.Context, code string) (string, error) {
	tok, err := a.oauth.Exchange(ctx, code)
	if err != nil {
		return "", fmt.Errorf("exchange: %w", err)
	}
	resp, err := a.oauth.Client(ctx, tok).Get(a.userinfo)
	if err != nil {
		return "", fmt.Errorf("userinfo: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("userinfo: status %d", resp.StatusCode)
	}
	var info struct {
		Email         string `json:"email"`
		EmailVerified bool   `json:"email_verified"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return "", fmt.Errorf("userinfo: %w", err)
	}
	if info.Email == "" || !info.EmailVerified {
		return "", fmt.Errorf("email missing or not verified")
	}
	return strings.ToLower(info.Email), nil
}

func (a *Auth) issueCode(email, challenge string) string {
	code := randomHex(24)
	a.mu.Lock()
	a.sweep()
	a.codes[code] = grant{email: email, challenge: challenge, expires: time.Now().Add(codeTTL)}
	a.mu.Unlock()
	return code
}

// sweep drops expired entries; caller holds a.mu.
func (a *Auth) sweep() {
	now := time.Now()
	for k, p := range a.pending {
		if now.After(p.expires) {
			delete(a.pending, k)
		}
	}
	for k, g := range a.codes {
		if now.After(g.expires) {
			delete(a.codes, k)
		}
	}
}

func (a *Auth) token(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Code     string `json:"code"`
		Verifier string `json:"verifier"`
		Device   string `json:"device"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "invalid JSON body")
		return
	}
	a.mu.Lock()
	g, ok := a.codes[body.Code]
	delete(a.codes, body.Code) // single use, even on a failed verifier
	a.mu.Unlock()
	if !ok || time.Now().After(g.expires) {
		writeError(w, http.StatusBadRequest, "invalid_code", "code is unknown, used or expired")
		return
	}
	sum := sha256.Sum256([]byte(body.Verifier))
	if subtle.ConstantTimeCompare([]byte(base64.RawURLEncoding.EncodeToString(sum[:])), []byte(g.challenge)) != 1 {
		writeError(w, http.StatusBadRequest, "invalid_verifier", "verifier does not match the challenge")
		return
	}
	device := body.Device
	if len(device) > 200 {
		device = device[:200]
	}
	token, err := a.store.CreateToken(r.Context(), g.email, device)
	if err != nil {
		internalError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"token": token, "email": g.email})
}
