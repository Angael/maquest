package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type env struct {
	t     *testing.T
	srv   *httptest.Server
	store *Store
	api   *API
	gc    chan struct{}
}

func newEnv(t *testing.T, maxBytes int64) *env {
	t.Helper()
	store, err := openStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	h, api := newHandler(Config{DevEmail: "dev@example.com", MaxProjectBytes: maxBytes}, store)
	e := &env{t: t, store: store, api: api, gc: make(chan struct{}, 16)}
	api.gcWait = func() { e.gc <- struct{}{} }
	e.srv = httptest.NewServer(h)
	t.Cleanup(e.srv.Close)
	return e
}

func (e *env) token(email string) string {
	tok, err := e.store.CreateToken(context.Background(), email, "test")
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

// do sends a request and decodes a JSON response into out (if non-nil).
func (e *env) do(method, path, tok string, body any, hdr map[string]string, out any) int {
	e.t.Helper()
	var r io.Reader
	switch b := body.(type) {
	case nil:
	case []byte:
		r = bytes.NewReader(b)
	default:
		j, _ := json.Marshal(b)
		r = bytes.NewReader(j)
	}
	req, _ := http.NewRequest(method, e.srv.URL+path, r)
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if out != nil && len(data) > 0 {
		if err := json.Unmarshal(data, out); err != nil {
			e.t.Fatalf("%s %s: decode %q: %v", method, path, data, err)
		}
	}
	return resp.StatusCode
}

func sha(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func (e *env) create(tok, name string) string {
	var p map[string]any
	if code := e.do("POST", "/api/projects", tok, map[string]string{"name": name}, nil, &p); code != 201 {
		e.t.Fatalf("create: %d", code)
	}
	return p["id"].(string)
}

func (e *env) upload(tok, id string, data []byte) string {
	h := sha(data)
	if code := e.do("PUT", "/api/projects/"+id+"/blobs/"+h, tok, data, nil, nil); code != 204 {
		e.t.Fatalf("upload: %d", code)
	}
	return h
}

func ifMatch(rev string) map[string]string { return map[string]string{"If-Match": rev} }

func TestDevLoginFlow(t *testing.T) {
	e := newEnv(t, 1<<20)
	verifier := "a-very-long-random-verifier-string-for-pkce-tests-0123456789"
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])

	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	start := func() *url.URL {
		resp, err := client.Get(e.srv.URL + "/auth/start?port=43210&state=xyz&challenge=" + challenge)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 302 {
			t.Fatalf("start: %d", resp.StatusCode)
		}
		loc, _ := url.Parse(resp.Header.Get("Location"))
		if loc.Host != "127.0.0.1:43210" || loc.Path != "/callback" || loc.Query().Get("state") != "xyz" {
			t.Fatalf("bad redirect %s", loc)
		}
		return loc
	}

	// PKCE mismatch is rejected and burns the code.
	code := start().Query().Get("code")
	if c := e.do("POST", "/auth/token", "", map[string]string{"code": code, "verifier": "wrong", "device": "d"}, nil, nil); c != 400 {
		t.Fatalf("mismatch: %d", c)
	}
	if c := e.do("POST", "/auth/token", "", map[string]string{"code": code, "verifier": verifier}, nil, nil); c != 400 {
		t.Fatalf("reused code: %d", c)
	}

	code = start().Query().Get("code")
	var out struct{ Token, Email string }
	if c := e.do("POST", "/auth/token", "", map[string]string{"code": code, "verifier": verifier, "device": "laptop"}, nil, &out); c != 200 {
		t.Fatalf("token: %d", c)
	}
	if out.Email != "dev@example.com" || out.Token == "" {
		t.Fatalf("bad token response %+v", out)
	}
	var me map[string]any
	if c := e.do("GET", "/api/me", out.Token, nil, nil, &me); c != 200 || me["email"] != "dev@example.com" || me["maxProjectBytes"].(float64) != 1<<20 {
		t.Fatalf("me: %d %v", c, me)
	}
	if c := e.do("POST", "/api/logout", out.Token, nil, nil, nil); c != 204 {
		t.Fatalf("logout: %d", c)
	}
	if c := e.do("GET", "/api/me", out.Token, nil, nil, nil); c != 401 {
		t.Fatalf("after logout: %d", c)
	}

	for _, q := range []string{"port=80&state=x&challenge=" + challenge, "port=4000&state=&challenge=" + challenge, "port=4000&state=x&challenge=short"} {
		if c := e.do("GET", "/auth/start?"+q, "", nil, nil, nil); c != 400 {
			t.Fatalf("start %s: %d", q, c)
		}
	}
}

func TestProjectsScopedToOwner(t *testing.T) {
	e := newEnv(t, 1<<20)
	a, b := e.token("a@example.com"), e.token("b@example.com")
	id := e.create(a, "Novel")

	var list struct{ Projects []projectSummary }
	e.do("GET", "/api/projects", a, nil, nil, &list)
	if len(list.Projects) != 1 || list.Projects[0].Name != "Novel" || list.Projects[0].Rev != 0 {
		t.Fatalf("a list: %+v", list)
	}
	list.Projects = nil
	e.do("GET", "/api/projects", b, nil, nil, &list)
	if len(list.Projects) != 0 {
		t.Fatalf("b sees a's project: %+v", list)
	}
	var errBody map[string]any
	if c := e.do("GET", "/api/projects/"+id, b, nil, nil, &errBody); c != 404 || errBody["error"] != "not_found" {
		t.Fatalf("b get: %d %v", c, errBody)
	}
	if c := e.do("DELETE", "/api/projects/"+id, b, nil, nil, nil); c != 404 {
		t.Fatalf("b delete: %d", c)
	}
	if c := e.do("PUT", "/api/projects/"+id+"/blobs/"+sha(nil), b, []byte{}, nil, nil); c != 404 {
		t.Fatalf("b upload: %d", c)
	}

	req, _ := http.NewRequest("GET", e.srv.URL+"/api/projects/"+id, nil)
	req.Header.Set("Authorization", "Bearer "+a)
	resp, _ := http.DefaultClient.Do(req)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Header.Get("ETag") != `"0"` || !strings.Contains(string(body), `"files":{}`) {
		t.Fatalf("get: etag %q body %s", resp.Header.Get("ETag"), body)
	}
	if c := e.do("GET", "/api/projects", "", nil, nil, nil); c != 401 {
		t.Fatalf("no token: %d", c)
	}
}

func TestBlobsAndCommit(t *testing.T) {
	e := newEnv(t, 1<<20)
	tok := e.token("a@example.com")
	id := e.create(tok, "Book")

	var errBody map[string]any
	if c := e.do("PUT", "/api/projects/"+id+"/blobs/"+sha([]byte("x")), tok, []byte("y"), nil, &errBody); c != 400 || errBody["error"] != "bad_hash" {
		t.Fatalf("bad hash: %d %v", c, errBody)
	}
	if c := e.do("PUT", "/api/projects/"+id+"/blobs/ABC", tok, []byte("y"), nil, nil); c != 400 {
		t.Fatalf("invalid hash: %d", c)
	}
	empty := e.upload(tok, id, nil)
	if empty != "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" {
		t.Fatal(empty)
	}
	h := e.upload(tok, id, []byte("hello"))
	e.upload(tok, id, []byte("hello")) // idempotent

	var miss struct{ Missing []string }
	other := sha([]byte("other"))
	e.do("POST", "/api/projects/"+id+"/missing", tok, map[string]any{"hashes": []string{h, other}}, nil, &miss)
	if len(miss.Missing) != 1 || miss.Missing[0] != other {
		t.Fatalf("missing: %v", miss)
	}

	files := map[string]FileEntry{"a.md": {h, 5}, "empty.md": {empty, 0}, "x/b.md": {other, 5}}
	var mb struct {
		Error   string
		Missing []string
	}
	if c := e.do("PUT", "/api/projects/"+id+"/files", tok, map[string]any{"files": files}, ifMatch(`"0"`), &mb); c != 400 || mb.Error != "missing_blobs" || len(mb.Missing) != 1 {
		t.Fatalf("missing blobs: %d %+v", c, mb)
	}
	files["x/b.md"] = FileEntry{h, 4}
	if c := e.do("PUT", "/api/projects/"+id+"/files", tok, map[string]any{"files": files}, ifMatch(`"0"`), &errBody); c != 400 || errBody["error"] != "bad_size" {
		t.Fatalf("size mismatch: %d %v", c, errBody)
	}
	files["x/b.md"] = FileEntry{h, 5}
	if c := e.do("PUT", "/api/projects/"+id+"/files", tok, map[string]any{"files": files}, nil, nil); c != 428 {
		t.Fatalf("no if-match: %d", c)
	}
	var res struct {
		Rev       int64
		UpdatedAt string
	}
	if c := e.do("PUT", "/api/projects/"+id+"/files", tok, map[string]any{"files": files, "name": "Renamed"}, ifMatch(`"0"`), &res); c != 200 || res.Rev != 1 {
		t.Fatalf("commit: %d %+v", c, res)
	}
	<-e.gc
	if _, err := time.Parse(time.RFC3339, res.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	var stale map[string]any
	if c := e.do("PUT", "/api/projects/"+id+"/files", tok, map[string]any{"files": files}, ifMatch("0"), &stale); c != 412 || stale["error"] != "conflict" || stale["rev"].(float64) != 1 {
		t.Fatalf("stale: %d %v", c, stale)
	}
	var p struct {
		Name  string
		Rev   int64
		Size  int64
		Files map[string]FileEntry
	}
	e.do("GET", "/api/projects/"+id, tok, nil, nil, &p)
	if p.Name != "Renamed" || p.Rev != 1 || p.Size != 10 || len(p.Files) != 3 {
		t.Fatalf("get: %+v", p)
	}

	// Concurrent-writer CAS in the store itself.
	if _, _, err := e.store.Commit(context.Background(), "a@example.com", id, 0, nil, files, 10); err != errConflict {
		t.Fatalf("store CAS: %v", err)
	}

	// Blob download.
	req, _ := http.NewRequest("GET", e.srv.URL+"/api/projects/"+id+"/blobs/"+h, nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, _ := http.DefaultClient.Do(req)
	data, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(data) != "hello" {
		t.Fatalf("blob: %q", data)
	}

	// Delete removes the blob dir.
	if c := e.do("DELETE", "/api/projects/"+id, tok, nil, nil, nil); c != 204 {
		t.Fatalf("delete: %d", c)
	}
	if _, err := os.Stat(e.store.projectDir(id)); !os.IsNotExist(err) {
		t.Fatalf("project dir still there: %v", err)
	}
}

func TestTooBig(t *testing.T) {
	e := newEnv(t, 10)
	tok := e.token("a@example.com")
	id := e.create(tok, "Big")
	big := bytes.Repeat([]byte("z"), 11)
	var body map[string]any
	if c := e.do("PUT", "/api/projects/"+id+"/blobs/"+sha(big), tok, big, nil, &body); c != 413 || body["error"] != "too_big" {
		t.Fatalf("blob: %d %v", c, body)
	}
	h := e.upload(tok, id, []byte("123456"))
	files := map[string]FileEntry{"a": {h, 6}, "b": {h, 6}}
	if c := e.do("PUT", "/api/projects/"+id+"/files", tok, map[string]any{"files": files}, ifMatch(`"0"`), &body); c != 413 || body["size"].(float64) != 12 || body["limit"].(float64) != 10 {
		t.Fatalf("commit: %d %v", c, body)
	}
}

func TestPathValidation(t *testing.T) {
	good := []string{"a.md", "notes/x y.md", "media/img.png", ".maquest/config.json"}
	bad := []string{"", "/abs", "a/../b", "..", "./a", "a/./b", "a//b", "a/", `a\b`, "a\x00b", strings.Repeat("a", 1025)}
	for _, p := range good {
		if !validPath(p) {
			t.Errorf("%q should be valid", p)
		}
	}
	for _, p := range bad {
		if validPath(p) {
			t.Errorf("%q should be invalid", p)
		}
	}
	e := newEnv(t, 1<<20)
	tok := e.token("a@example.com")
	id := e.create(tok, "P")
	h := e.upload(tok, id, []byte("x"))
	var body map[string]any
	if c := e.do("PUT", "/api/projects/"+id+"/files", tok, map[string]any{"files": map[string]FileEntry{"../x": {h, 1}}}, ifMatch(`"0"`), &body); c != 400 || body["error"] != "bad_path" {
		t.Fatalf("bad path commit: %d %v", c, body)
	}
}

func TestGCKeepsReferencedBlobs(t *testing.T) {
	e := newEnv(t, 1<<20)
	tok := e.token("a@example.com")
	id := e.create(tok, "GC")
	keep := e.upload(tok, id, []byte("keep"))
	oldOrphan := e.upload(tok, id, []byte("old orphan"))
	freshOrphan := e.upload(tok, id, []byte("fresh orphan"))
	old := time.Now().Add(-2 * time.Hour)
	for _, h := range []string{keep, oldOrphan} {
		os.Chtimes(e.store.blobPath(id, h), old, old)
	}
	if c := e.do("PUT", "/api/projects/"+id+"/files", tok, map[string]any{"files": map[string]FileEntry{"k.md": {keep, 4}}}, ifMatch(`"0"`), nil); c != 200 {
		t.Fatalf("commit: %d", c)
	}
	<-e.gc
	exists := func(h string) bool { _, ok := e.store.BlobSize(id, h); return ok }
	if !exists(keep) || exists(oldOrphan) || !exists(freshOrphan) {
		t.Fatalf("gc: keep=%v old=%v fresh=%v", exists(keep), exists(oldOrphan), exists(freshOrphan))
	}
	if _, err := os.Stat(filepath.Dir(e.store.blobPath(id, keep))); err != nil {
		t.Fatal(err)
	}
}

func TestConfigRequiresAuth(t *testing.T) {
	for _, k := range []string{"DEV_EMAIL", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "PUBLIC_URL", "ALLOWED_EMAILS"} {
		t.Setenv(k, "")
	}
	if _, err := loadConfig(); err == nil {
		t.Fatal("expected error without auth config")
	}
	t.Setenv("DEV_EMAIL", "Dev@Example.com")
	c, err := loadConfig()
	if err != nil || c.DevEmail != "dev@example.com" {
		t.Fatalf("%v %+v", err, c)
	}
	t.Setenv("DEV_EMAIL", "")
	t.Setenv("GOOGLE_CLIENT_ID", "id")
	t.Setenv("GOOGLE_CLIENT_SECRET", "s")
	t.Setenv("PUBLIC_URL", "https://x")
	t.Setenv("ALLOWED_EMAILS", " A@x.com , b@x.com,")
	c, err = loadConfig()
	if err != nil || len(c.AllowedEmails) != 2 || c.AllowedEmails[0] != "a@x.com" {
		t.Fatalf("%v %+v", err, c)
	}
}
