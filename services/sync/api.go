package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	maxFiles      = 50000
	maxPathBytes  = 1024
	maxCommitBody = 32 << 20
	gcMinAge      = time.Hour
)

type ctxKey struct{}

// API serves /api/*.
type API struct {
	store    *Store
	maxBytes int64
	gcWait   func() // tests hook: called after GC finishes
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{"error": code, "message": message})
}

func internalError(w http.ResponseWriter, err error) {
	slog.Error("internal error", "err", err)
	writeError(w, http.StatusInternalServerError, "internal", "internal server error")
}

func notFound(w http.ResponseWriter) {
	writeError(w, http.StatusNotFound, "not_found", "project not found")
}

func bearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if len(h) > 7 && strings.EqualFold(h[:7], "bearer ") {
		return strings.TrimSpace(h[7:])
	}
	return ""
}

func emailOf(r *http.Request) string { return r.Context().Value(ctxKey{}).(string) }

// authed wraps a handler with bearer-token auth.
func (a *API) authed(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok := bearer(r)
		if tok == "" {
			writeError(w, http.StatusUnauthorized, "unauthorized", "missing bearer token")
			return
		}
		email, err := a.store.TokenEmail(r.Context(), tok)
		if errors.Is(err, errNotFound) {
			writeError(w, http.StatusUnauthorized, "unauthorized", "invalid token")
			return
		}
		if err != nil {
			internalError(w, err)
			return
		}
		h(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, email)))
	}
}

func (a *API) routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/me", a.authed(a.me))
	mux.HandleFunc("POST /api/logout", a.authed(a.logout))
	mux.HandleFunc("GET /api/projects", a.authed(a.listProjects))
	mux.HandleFunc("POST /api/projects", a.authed(a.createProject))
	mux.HandleFunc("GET /api/projects/{id}", a.authed(a.getProject))
	mux.HandleFunc("DELETE /api/projects/{id}", a.authed(a.deleteProject))
	mux.HandleFunc("POST /api/projects/{id}/missing", a.authed(a.missing))
	mux.HandleFunc("PUT /api/projects/{id}/blobs/{hash}", a.authed(a.putBlob))
	mux.HandleFunc("GET /api/projects/{id}/blobs/{hash}", a.authed(a.getBlob))
	mux.HandleFunc("PUT /api/projects/{id}/files", a.authed(a.commit))
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, "not_found", "no such endpoint")
	})
}

func (a *API) me(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"email": emailOf(r), "maxProjectBytes": a.maxBytes})
}

func (a *API) logout(w http.ResponseWriter, r *http.Request) {
	if err := a.store.DeleteToken(r.Context(), bearer(r)); err != nil {
		internalError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type projectSummary struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Rev       int64  `json:"rev"`
	Size      int64  `json:"size"`
	Files     int    `json:"files"`
	UpdatedAt string `json:"updatedAt"`
}

func isoTime(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func (a *API) listProjects(w http.ResponseWriter, r *http.Request) {
	ps, err := a.store.ListProjects(r.Context(), emailOf(r))
	if err != nil {
		internalError(w, err)
		return
	}
	out := make([]projectSummary, 0, len(ps))
	for _, p := range ps {
		out = append(out, projectSummary{p.ID, p.Name, p.Rev, p.Size, p.FileCount, isoTime(p.UpdatedAt)})
	}
	writeJSON(w, http.StatusOK, map[string]any{"projects": out})
}

func projectJSON(p *Project) map[string]any {
	return map[string]any{
		"id": p.ID, "name": p.Name, "rev": p.Rev, "size": p.Size,
		"updatedAt": isoTime(p.UpdatedAt), "files": p.Files,
	}
}

func validName(name string) bool {
	return strings.TrimSpace(name) != "" && len(name) <= 200
}

func (a *API) createProject(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "invalid JSON body")
		return
	}
	if !validName(body.Name) {
		writeError(w, http.StatusBadRequest, "bad_request", "name must be 1-200 characters")
		return
	}
	p, err := a.store.CreateProject(r.Context(), emailOf(r), body.Name)
	if err != nil {
		internalError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, projectJSON(p))
}

// project loads the owner's project or writes a 404/500.
func (a *API) project(w http.ResponseWriter, r *http.Request) *Project {
	p, err := a.store.GetProject(r.Context(), emailOf(r), r.PathValue("id"))
	if errors.Is(err, errNotFound) {
		notFound(w)
		return nil
	}
	if err != nil {
		internalError(w, err)
		return nil
	}
	return p
}

func (a *API) getProject(w http.ResponseWriter, r *http.Request) {
	p := a.project(w, r)
	if p == nil {
		return
	}
	w.Header().Set("ETag", `"`+strconv.FormatInt(p.Rev, 10)+`"`)
	writeJSON(w, http.StatusOK, projectJSON(p))
}

func (a *API) deleteProject(w http.ResponseWriter, r *http.Request) {
	err := a.store.DeleteProject(r.Context(), emailOf(r), r.PathValue("id"))
	if errors.Is(err, errNotFound) {
		notFound(w)
		return
	}
	if err != nil {
		internalError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *API) missing(w http.ResponseWriter, r *http.Request) {
	p := a.project(w, r)
	if p == nil {
		return
	}
	var body struct {
		Hashes []string `json:"hashes"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxCommitBody)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "invalid JSON body")
		return
	}
	missing := []string{}
	seen := map[string]bool{}
	for _, h := range body.Hashes {
		if !hashRe.MatchString(h) {
			writeError(w, http.StatusBadRequest, "bad_hash", "hashes must be lowercase hex sha256")
			return
		}
		if seen[h] {
			continue
		}
		seen[h] = true
		if _, ok := a.store.BlobSize(p.ID, h); !ok {
			missing = append(missing, h)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"missing": missing})
}

func (a *API) putBlob(w http.ResponseWriter, r *http.Request) {
	h := r.PathValue("hash")
	if !hashRe.MatchString(h) {
		writeError(w, http.StatusBadRequest, "bad_hash", "hash must be lowercase hex sha256")
		return
	}
	p := a.project(w, r)
	if p == nil {
		return
	}
	if r.ContentLength > a.maxBytes {
		a.tooBig(w, r.ContentLength)
		return
	}
	if _, ok := a.store.BlobSize(p.ID, h); ok {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	err := a.store.PutBlob(p.ID, h, http.MaxBytesReader(w, r.Body, a.maxBytes))
	var mbe *http.MaxBytesError
	switch {
	case errors.As(err, &mbe):
		a.tooBig(w, -1)
	case errors.Is(err, errBadHash):
		writeError(w, http.StatusBadRequest, "bad_hash", "body does not match the sha256 in the URL")
	case err != nil:
		internalError(w, err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (a *API) tooBig(w http.ResponseWriter, size int64) {
	body := map[string]any{"error": "too_big", "message": "project exceeds the size limit", "limit": a.maxBytes}
	if size >= 0 {
		body["size"] = size
	}
	writeJSON(w, http.StatusRequestEntityTooLarge, body)
}

func (a *API) getBlob(w http.ResponseWriter, r *http.Request) {
	h := r.PathValue("hash")
	if !hashRe.MatchString(h) {
		writeError(w, http.StatusBadRequest, "bad_hash", "hash must be lowercase hex sha256")
		return
	}
	p := a.project(w, r)
	if p == nil {
		return
	}
	f, err := os.Open(a.store.blobPath(p.ID, h))
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "blob not found")
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	http.ServeContent(w, r, "", time.Time{}, f)
}

// validPath reports whether p is a clean relative '/'-separated path.
func validPath(p string) bool {
	if p == "" || len(p) > maxPathBytes || strings.ContainsAny(p, "\\\x00") || strings.HasPrefix(p, "/") {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

func parseIfMatch(v string) (int64, bool) {
	v = strings.TrimSpace(v)
	v = strings.TrimPrefix(v, "W/")
	v = strings.Trim(v, `"`)
	n, err := strconv.ParseInt(v, 10, 64)
	return n, err == nil && n >= 0
}

func (a *API) commit(w http.ResponseWriter, r *http.Request) {
	baseRev, ok := parseIfMatch(r.Header.Get("If-Match"))
	if !ok {
		writeError(w, http.StatusPreconditionRequired, "precondition_required", `If-Match: "<rev>" is required`)
		return
	}
	p := a.project(w, r)
	if p == nil {
		return
	}
	var body struct {
		Name  *string              `json:"name"`
		Files map[string]FileEntry `json:"files"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxCommitBody)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "invalid JSON body")
		return
	}
	if body.Files == nil {
		writeError(w, http.StatusBadRequest, "bad_request", "files is required")
		return
	}
	if body.Name != nil && !validName(*body.Name) {
		writeError(w, http.StatusBadRequest, "bad_request", "name must be 1-200 characters")
		return
	}
	if len(body.Files) > maxFiles {
		writeError(w, http.StatusBadRequest, "too_many_files", "at most 50000 files per project")
		return
	}
	if baseRev != p.Rev { // fast path; the CAS below is authoritative
		writeJSON(w, http.StatusPreconditionFailed, map[string]any{"error": "conflict", "message": "project revision moved", "rev": p.Rev})
		return
	}
	var size int64
	missing := []string{}
	for path, f := range body.Files {
		if !validPath(path) {
			writeError(w, http.StatusBadRequest, "bad_path", "invalid path: "+path)
			return
		}
		if !hashRe.MatchString(f.Hash) {
			writeError(w, http.StatusBadRequest, "bad_hash", "invalid hash for "+path)
			return
		}
		if f.Size < 0 {
			writeError(w, http.StatusBadRequest, "bad_request", "negative size for "+path)
			return
		}
		size += f.Size
		stored, ok := a.store.BlobSize(p.ID, f.Hash)
		if !ok {
			missing = append(missing, f.Hash)
			continue
		}
		if stored != f.Size {
			writeError(w, http.StatusBadRequest, "bad_size", "size does not match the stored blob for "+path)
			return
		}
	}
	if size > a.maxBytes {
		a.tooBig(w, size)
		return
	}
	if len(missing) > 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing_blobs", "message": "upload these blobs first", "missing": dedupe(missing)})
		return
	}
	rev, updated, err := a.store.Commit(r.Context(), emailOf(r), p.ID, baseRev, body.Name, body.Files, size)
	switch {
	case errors.Is(err, errConflict):
		writeJSON(w, http.StatusPreconditionFailed, map[string]any{"error": "conflict", "message": "project revision moved", "rev": rev})
		return
	case errors.Is(err, errNotFound):
		notFound(w)
		return
	case err != nil:
		internalError(w, err)
		return
	}
	go func() {
		if n := a.store.GCBlobs(p.ID, body.Files, gcMinAge); n > 0 {
			slog.Info("gc blobs", "project", p.ID, "removed", n)
		}
		if a.gcWait != nil {
			a.gcWait()
		}
	}()
	w.Header().Set("ETag", `"`+strconv.FormatInt(rev, 10)+`"`)
	writeJSON(w, http.StatusOK, map[string]any{"rev": rev, "updatedAt": isoTime(updated)})
}

func dedupe(xs []string) []string {
	seen := map[string]bool{}
	out := xs[:0]
	for _, x := range xs {
		if !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	return out
}
