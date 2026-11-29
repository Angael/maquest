package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"time"

	_ "modernc.org/sqlite"
)

// FileEntry is one file of a project manifest.
type FileEntry struct {
	Hash string `json:"hash"`
	Size int64  `json:"size"`
}

// Project is a project row. Files is only loaded by GetProject.
type Project struct {
	ID        string
	Owner     string
	Name      string
	Rev       int64
	Size      int64
	FileCount int
	Files     map[string]FileEntry
	UpdatedAt time.Time
}

var (
	errNotFound = errors.New("not found")
	errConflict = errors.New("conflict")
	hashRe      = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// Store holds the SQLite database and the blob directory.
type Store struct {
	db  *sql.DB
	dir string
}

const schema = `
CREATE TABLE IF NOT EXISTS tokens (
	hash TEXT PRIMARY KEY,
	email TEXT NOT NULL,
	device TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	last_used_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
	id TEXT PRIMARY KEY,
	owner TEXT NOT NULL,
	name TEXT NOT NULL,
	rev INTEGER NOT NULL DEFAULT 0,
	size INTEGER NOT NULL DEFAULT 0,
	file_count INTEGER NOT NULL DEFAULT 0,
	manifest TEXT NOT NULL DEFAULT '{}',
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner);
`

func openStore(dir string) (*Store, error) {
	if err := os.MkdirAll(filepath.Join(dir, "projects"), 0o755); err != nil {
		return nil, err
	}
	dsn := "file:" + filepath.Join(dir, "maquest.db") +
		"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(ON)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("schema: %w", err)
	}
	return &Store{db: db, dir: dir}, nil
}

func (s *Store) Close() error { return s.db.Close() }

func randomHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// CreateToken mints a new bearer token for email.
func (s *Store) CreateToken(ctx context.Context, email, device string) (string, error) {
	b := make([]byte, 32)
	rand.Read(b)
	token := base64.RawURLEncoding.EncodeToString(b)
	now := time.Now().Unix()
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO tokens (hash, email, device, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)`,
		hashToken(token), email, device, now, now)
	return token, err
}

// TokenEmail resolves a token and bumps last_used_at (at most once a minute).
func (s *Store) TokenEmail(ctx context.Context, token string) (string, error) {
	h := hashToken(token)
	var email string
	var last int64
	err := s.db.QueryRowContext(ctx, `SELECT email, last_used_at FROM tokens WHERE hash = ?`, h).Scan(&email, &last)
	if errors.Is(err, sql.ErrNoRows) {
		return "", errNotFound
	}
	if err != nil {
		return "", err
	}
	if now := time.Now().Unix(); now-last >= 60 {
		s.db.ExecContext(ctx, `UPDATE tokens SET last_used_at = ? WHERE hash = ?`, now, h)
	}
	return email, nil
}

func (s *Store) DeleteToken(ctx context.Context, token string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM tokens WHERE hash = ?`, hashToken(token))
	return err
}

func (s *Store) CreateProject(ctx context.Context, owner, name string) (*Project, error) {
	p := &Project{ID: randomHex(16), Owner: owner, Name: name, Files: map[string]FileEntry{}, UpdatedAt: time.Now().UTC()}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO projects (id, owner, name, updated_at) VALUES (?, ?, ?, ?)`,
		p.ID, owner, name, p.UpdatedAt.UnixMilli())
	if err != nil {
		return nil, err
	}
	return p, nil
}

func (s *Store) ListProjects(ctx context.Context, owner string) ([]Project, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, name, rev, size, file_count, updated_at FROM projects WHERE owner = ? ORDER BY updated_at DESC`, owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Project{}
	for rows.Next() {
		p := Project{Owner: owner}
		var upd int64
		if err := rows.Scan(&p.ID, &p.Name, &p.Rev, &p.Size, &p.FileCount, &upd); err != nil {
			return nil, err
		}
		p.UpdatedAt = time.UnixMilli(upd).UTC()
		out = append(out, p)
	}
	return out, rows.Err()
}

// GetProject returns the owner's project with its manifest, or errNotFound.
func (s *Store) GetProject(ctx context.Context, owner, id string) (*Project, error) {
	p := &Project{ID: id, Owner: owner}
	var manifest string
	var upd int64
	err := s.db.QueryRowContext(ctx,
		`SELECT name, rev, size, file_count, manifest, updated_at FROM projects WHERE id = ? AND owner = ?`, id, owner).
		Scan(&p.Name, &p.Rev, &p.Size, &p.FileCount, &manifest, &upd)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errNotFound
	}
	if err != nil {
		return nil, err
	}
	p.UpdatedAt = time.UnixMilli(upd).UTC()
	if err := json.Unmarshal([]byte(manifest), &p.Files); err != nil {
		return nil, err
	}
	if p.Files == nil {
		p.Files = map[string]FileEntry{}
	}
	return p, nil
}

func (s *Store) DeleteProject(ctx context.Context, owner, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM projects WHERE id = ? AND owner = ?`, id, owner)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errNotFound
	}
	return os.RemoveAll(s.projectDir(id))
}

// Commit replaces the manifest if the project is still at baseRev. On a
// revision mismatch it returns errConflict and the current revision.
func (s *Store) Commit(ctx context.Context, owner, id string, baseRev int64, name *string, files map[string]FileEntry, size int64) (int64, time.Time, error) {
	manifest, err := json.Marshal(files)
	if err != nil {
		return 0, time.Time{}, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, time.Time{}, err
	}
	defer tx.Rollback()
	now := time.Now().UTC()
	res, err := tx.ExecContext(ctx,
		`UPDATE projects SET rev = rev + 1, size = ?, file_count = ?, manifest = ?, updated_at = ?, name = COALESCE(?, name)
		 WHERE id = ? AND owner = ? AND rev = ?`,
		size, len(files), string(manifest), now.UnixMilli(), name, id, owner, baseRev)
	if err != nil {
		return 0, time.Time{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		var cur int64
		err := tx.QueryRowContext(ctx, `SELECT rev FROM projects WHERE id = ? AND owner = ?`, id, owner).Scan(&cur)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, time.Time{}, errNotFound
		}
		if err != nil {
			return 0, time.Time{}, err
		}
		return cur, time.Time{}, errConflict
	}
	if err := tx.Commit(); err != nil {
		return 0, time.Time{}, err
	}
	return baseRev + 1, now, nil
}

// --- blobs ---

func (s *Store) projectDir(id string) string { return filepath.Join(s.dir, "projects", id) }

func (s *Store) blobPath(id, h string) string {
	return filepath.Join(s.projectDir(id), "blobs", h[:2], h)
}

// BlobSize returns the size of a stored blob, or false if missing.
func (s *Store) BlobSize(id, h string) (int64, bool) {
	fi, err := os.Stat(s.blobPath(id, h))
	if err != nil || !fi.Mode().IsRegular() {
		return 0, false
	}
	return fi.Size(), true
}

var errBadHash = errors.New("bad hash")

// PutBlob streams r to disk, verifying the sha256 before the final rename.
func (s *Store) PutBlob(id, h string, r io.Reader) error {
	final := s.blobPath(id, h)
	if err := os.MkdirAll(filepath.Dir(final), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(final), ".tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	var hs hash.Hash = sha256.New()
	_, err = io.Copy(io.MultiWriter(tmp, hs), r)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	if hex.EncodeToString(hs.Sum(nil)) != h {
		return errBadHash
	}
	return os.Rename(tmp.Name(), final)
}

// GCBlobs removes blobs not referenced by files and older than minAge.
func (s *Store) GCBlobs(id string, files map[string]FileEntry, minAge time.Duration) int {
	keep := make(map[string]bool, len(files))
	for _, f := range files {
		keep[f.Hash] = true
	}
	cutoff := time.Now().Add(-minAge)
	removed := 0
	root := filepath.Join(s.projectDir(id), "blobs")
	filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if keep[name] {
			return nil
		}
		if info, err := d.Info(); err == nil && info.ModTime().Before(cutoff) {
			if os.Remove(path) == nil {
				removed++
			}
		}
		return nil
	})
	return removed
}
