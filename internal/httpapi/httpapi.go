// Package httpapi has the shared rules for JSON handlers.
package httpapi

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"unicode/utf8"
)

// Registrar accepts the method and path patterns used by http.ServeMux.
type Registrar interface {
	Handle(string, http.Handler)
}

const maxBody = 1 << 20

// Error is an error that the client can see.
type Error struct {
	Status int    `json:"-"`
	Detail string `json:"detail"`
	Field  string `json:"field,omitempty"`
}

func (e *Error) Error() string { return e.Detail }

// Fail creates an error that the client can see.
func Fail(status int, detail string) error { return &Error{Status: status, Detail: detail} }

// Invalid reports a problem with one input field.
func Invalid(field, detail string) error {
	return &Error{Status: http.StatusBadRequest, Detail: detail, Field: field}
}

// ErrNotFound hides whether an object exists from users without access.
var ErrNotFound = Fail(http.StatusNotFound, "Not found")

// Handler is a handler that returns its error.
type Handler func(w http.ResponseWriter, r *http.Request) error

func (h Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if err := h(w, r); err != nil {
		WriteError(w, r, err)
	}
}

// WriteError sends the error. It logs unexpected errors and hides their text.
func WriteError(w http.ResponseWriter, r *http.Request, err error) {
	var known *Error
	if !errors.As(err, &known) {
		if r.Context().Err() == nil {
			slog.Error("request failed", "method", r.Method, "path", r.URL.Path, "error", err)
		}
		known = &Error{Status: http.StatusInternalServerError, Detail: "The server had an unexpected problem"}
	}
	Write(w, known.Status, known)
}

// Write sends a JSON response.
func Write(w http.ResponseWriter, status int, value any) error {
	body, err := json.Marshal(value)
	if err != nil {
		slog.Error("cannot encode a response", "error", err)
		http.Error(w, `{"detail":"The server had an unexpected problem"}`, http.StatusInternalServerError)
		return nil
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(append(body, '\n'))
	return nil
}

// Read decodes a small JSON body.
func Read(w http.ResponseWriter, r *http.Request, into any) error {
	return ReadUpTo(maxBody, w, r, into)
}

// ReadUpTo decodes a JSON body with a size limit.
func ReadUpTo(limit int64, w http.ResponseWriter, r *http.Request, into any) error {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	if err := decoder.Decode(into); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return Fail(http.StatusRequestEntityTooLarge, "The request is too large")
		}
		var wrongType *json.UnmarshalTypeError
		if errors.As(err, &wrongType) && wrongType.Field != "" {
			return Invalid(wrongType.Field, "The type of "+wrongType.Field+" is not correct")
		}
		return Fail(http.StatusBadRequest, "The request is not valid JSON")
	}
	return nil
}

// IsText reports whether PostgreSQL can store the text.
func IsText(text string) bool { return utf8.ValidString(text) && !strings.Contains(text, "\x00") }

// Slug makes a URL-safe name from text.
func Slug(text string) string {
	var b strings.Builder
	dash := false
	for _, r := range strings.ToLower(text) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			if dash && b.Len() > 0 {
				b.WriteByte('-')
			}
			dash = false
			b.WriteRune(r)
		} else {
			dash = true
		}
		if b.Len() >= 48 {
			break
		}
	}
	return b.String()
}
