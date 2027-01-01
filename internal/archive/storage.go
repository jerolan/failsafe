// Package archive stores immutable event bodies. Configure runs once before
// serving requests. Only PostgreSQL decides which objects are visible.
package archive

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var storage struct {
	dir, address, region, access, secret string
	logs                                int
}

var invalid = errors.New("invalid event archive settings: check ARCHIVE_DAYS and either ARCHIVE_DIR or ARCHIVE_S3_* (see docs/archive.md)")

func Configure() (int, error) {
	get := os.Getenv
	if value := get("LOGS_ARCHIVE_DAYS"); value != "" {
		days, err := strconv.Atoi(value)
		if err != nil || days < 1 || days > 365 || get("ARCHIVE_DAYS") == "" {
			return 0, errors.New("LOGS_ARCHIVE_DAYS requires 1 to 365 days and configured event archive storage")
		}
		storage.logs = days
	}
	dir, bucket := get("ARCHIVE_DIR"), get("ARCHIVE_S3_BUCKET")
	if dir == "" && bucket == "" && get("ARCHIVE_DAYS") == "" {
		return 0, nil
	}
	days, err := strconv.Atoi(get("ARCHIVE_DAYS"))
	if err != nil || days < 1 || days > 365 || (dir == "") == (bucket == "") {
		return 0, invalid
	}
	if dir != "" {
		if !filepath.IsAbs(dir) {
			return 0, invalid
		}
		storage.dir = dir
		return days, nil
	}
	u, err := url.Parse(get("ARCHIVE_S3_ENDPOINT"))
	if err != nil || u.Hostname() == "" || u.User != nil || (u.Scheme != "https" && u.Scheme != "http") ||
		u.RawQuery != "" || u.Fragment != "" || strings.Trim(u.Path, "/") != "" || !regexp.MustCompile(`^[a-z0-9][a-z0-9.-]+$`).MatchString(bucket) {
		return 0, invalid
	}
	storage.region = get("ARCHIVE_S3_REGION")
	storage.access = get("ARCHIVE_S3_ACCESS_KEY")
	storage.secret = get("ARCHIVE_S3_SECRET_KEY")
	if storage.region == "" || storage.access == "" || storage.secret == "" {
		return 0, invalid
	}
	u.Path = "/"
	switch get("ARCHIVE_S3_PATH_STYLE") {
	case "true":
		u.Path += bucket + "/"
	case "false", "":
		u.Host = bucket + "." + u.Host
	default:
		return 0, invalid
	}
	if prefix := strings.Trim(get("ARCHIVE_S3_PREFIX"), "/"); prefix != "" {
		if !regexp.MustCompile(`^[a-zA-Z0-9_./~-]+$`).MatchString(prefix) || strings.Contains(prefix, "..") {
			return 0, invalid
		}
		u.Path += prefix + "/"
	}
	storage.address = u.String()
	return days, nil
}

const maxBody = 16 << 20

func object(ctx context.Context, method, name string, body []byte) ([]byte, error) {
	if storage.dir == "" {
		if storage.address == "" {
			return nil, invalid
		}
		return remote(ctx, method, name, body)
	}
	path := filepath.Join(storage.dir, name)
	switch method {
	case "GET":
		f, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		return io.ReadAll(io.LimitReader(f, maxBody+1))
	case "PUT":
		// A pending key is never readable through the application. A crash
		// leaves at most a partial file under its already registered name.
		f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
		if err != nil {
			return nil, err
		}
		_, err = f.Write(body)
		if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
			return nil, err
		}
	case "DELETE":
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	return nil, nil
}

// File contents are synced on write. Persist directory entries as a batch
// before publishing references or forgetting the keys of deleted objects.
func syncDirectory() error {
	if storage.dir == "" {
		return nil
	}
	d, err := os.Open(storage.dir)
	if err != nil {
		return err
	}
	return errors.Join(d.Sync(), d.Close())
}

var client = http.Client{
	Timeout: 20 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func mac(key []byte, text string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(text))
	return h.Sum(nil)
}

// Signature V4 for single-part objects only. Names and configured prefixes
// use URI unreserved characters, with no query parameters or redirects.
func remote(ctx context.Context, method, name string, body []byte) ([]byte, error) {
	r, err := http.NewRequestWithContext(ctx, method, storage.address+name, bytes.NewReader(body))
	if err != nil {
		return nil, invalid
	}
	stamp := time.Now().UTC().Format("20060102T150405Z")
	scope := stamp[:8] + "/" + storage.region + "/s3/aws4_request"
	digest := sha256.Sum256(body)
	hash := hex.EncodeToString(digest[:])
	const signed = "host;x-amz-content-sha256;x-amz-date"
	canonical := method + "\n" + r.URL.EscapedPath() + "\n\nhost:" + r.Host + "\nx-amz-content-sha256:" + hash + "\nx-amz-date:" + stamp + "\n\n" + signed + "\n" + hash
	text := fmt.Sprintf("AWS4-HMAC-SHA256\n%s\n%s\n%x", stamp, scope, sha256.Sum256([]byte(canonical)))
	key := []byte("AWS4" + storage.secret)
	for part := range strings.SplitSeq(scope, "/") {
		key = mac(key, part)
	}
	r.Header.Set("X-Amz-Date", stamp)
	r.Header.Set("X-Amz-Content-Sha256", hash)
	r.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+storage.access+"/"+scope+", SignedHeaders="+signed+", Signature="+hex.EncodeToString(mac(key, text)))
	resp, err := client.Do(r)
	if err != nil {
		return nil, errors.New("cannot reach S3 event archive")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 && !(method == "DELETE" && resp.StatusCode == 204) {
		return nil, fmt.Errorf("S3 archive %s: HTTP %d", method, resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
}
