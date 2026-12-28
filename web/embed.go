// Package web embeds the built user interface.
package web

import (
	"embed"
	"io/fs"
	"net/http"
	"strings"
)

//go:embed all:dist
var dist embed.FS

const contentSecurityPolicy = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

// Handler serves the built files, and the application page for each route that
// the browser handles.
func Handler(theme func(*http.Request) string) http.Handler {
	files, err := fs.Sub(dist, "dist")
	if err != nil {
		panic(err)
	}
	index, err := fs.ReadFile(files, "index.html")
	if err != nil {
		panic(err)
	}
	static := http.FileServerFS(files)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		header := w.Header()
		header.Set("Content-Security-Policy", contentSecurityPolicy)
		header.Set("X-Content-Type-Options", "nosniff")
		header.Set("Referrer-Policy", "same-origin")
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			// Vite puts a content hash in these names.
			header.Set("Cache-Control", "public, max-age=31536000, immutable")
			if _, err := fs.Stat(files, strings.TrimPrefix(r.URL.Path, "/")); err != nil {
				header.Set("Cache-Control", "no-store")
			}
			static.ServeHTTP(w, r)
			return
		}
		header.Set("Cache-Control", "no-cache")
		name := strings.TrimPrefix(r.URL.Path, "/")
		if info, err := fs.Stat(files, name); name != "" && err == nil && !info.IsDir() {
			static.ServeHTTP(w, r)
			return
		}
		header.Set("Content-Type", "text/html; charset=utf-8")
		header.Set("Cache-Control", "private, no-cache")
		if name == "reset-password" || name == "accept" {
			header.Set("Referrer-Policy", "no-referrer")
			header.Set("Cache-Control", "no-store")
		}
		page := string(index)
		if color := theme(r); color == "light" || color == "dark" {
			page = strings.Replace(page, `content="light dark"`, `content="`+color+`"`, 1)
			page = strings.Replace(page, `<html `, `<html data-theme="`+color+`" `, 1)
		}
		_, _ = w.Write([]byte(page))
	})
}
