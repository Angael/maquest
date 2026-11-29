// Command sync is the Maquest cloud sync server. See README.md.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Config is read from the environment.
type Config struct {
	Port               string
	DataDir            string
	MaxProjectBytes    int64
	PublicURL          string
	GoogleClientID     string
	GoogleClientSecret string
	AllowedEmails      []string
	DevEmail           string
}

func loadConfig() (Config, error) {
	c := Config{
		Port:               envOr("PORT", "8080"),
		DataDir:            envOr("DATA_DIR", "./data"),
		PublicURL:          os.Getenv("PUBLIC_URL"),
		GoogleClientID:     os.Getenv("GOOGLE_CLIENT_ID"),
		GoogleClientSecret: os.Getenv("GOOGLE_CLIENT_SECRET"),
		DevEmail:           strings.ToLower(strings.TrimSpace(os.Getenv("DEV_EMAIL"))),
		MaxProjectBytes:    209715200,
	}
	if v := os.Getenv("MAX_PROJECT_BYTES"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n <= 0 {
			return c, fmt.Errorf("MAX_PROJECT_BYTES must be a positive integer")
		}
		c.MaxProjectBytes = n
	}
	for _, e := range strings.Split(os.Getenv("ALLOWED_EMAILS"), ",") {
		if e = strings.ToLower(strings.TrimSpace(e)); e != "" {
			c.AllowedEmails = append(c.AllowedEmails, e)
		}
	}
	if c.DevEmail == "" {
		if c.GoogleClientID == "" || c.GoogleClientSecret == "" || c.PublicURL == "" {
			return c, errors.New("set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and PUBLIC_URL (or DEV_EMAIL for local development)")
		}
		if len(c.AllowedEmails) == 0 {
			return c, errors.New("ALLOWED_EMAILS is empty; nobody could sign in")
		}
	}
	return c, nil
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func newHandler(cfg Config, store *Store) (http.Handler, *API) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Write([]byte("ok"))
	})
	newAuth(cfg, store).routes(mux)
	api := &API{store: store, maxBytes: cfg.MaxProjectBytes}
	api.routes(mux)
	return logRequests(mux), api
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (s *statusWriter) WriteHeader(code int) {
	if s.status == 0 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusWriter) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

// logRequests logs one line per request using the route pattern, so ids,
// codes and tokens in the URL never reach the log.
func logRequests(next *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		pattern := r.Pattern
		if pattern == "" {
			pattern = "(unmatched)"
		}
		if sw.status == 0 {
			sw.status = http.StatusOK
		}
		slog.Info("request", "method", r.Method, "pattern", pattern, "status", sw.status, "duration", time.Since(start))
	})
}

func main() {
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stdout, nil)))
	cfg, err := loadConfig()
	if err != nil {
		slog.Error("config", "err", err)
		os.Exit(1)
	}
	if cfg.DevEmail != "" {
		slog.Warn("!!! DEV_EMAIL IS SET: GOOGLE SIGN-IN IS DISABLED AND ANYONE CAN SIGN IN AS THIS EMAIL. NEVER USE IN PRODUCTION !!!", "email", cfg.DevEmail)
	}
	store, err := openStore(cfg.DataDir)
	if err != nil {
		slog.Error("open store", "err", err)
		os.Exit(1)
	}
	defer store.Close()

	handler, _ := newHandler(cfg, store)
	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	go func() {
		slog.Info("listening", "addr", srv.Addr, "dataDir", cfg.DataDir, "maxProjectBytes", cfg.MaxProjectBytes)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("listen", "err", err)
			os.Exit(1)
		}
	}()
	<-ctx.Done()
	slog.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		slog.Error("shutdown", "err", err)
	}
}
