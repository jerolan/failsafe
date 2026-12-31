package ingest

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"

	"github.com/andybalholm/brotli"
	"github.com/klauspost/compress/zstd"
)

const (
	// These limits are the same as in Sentry. maxBody is the limit after
	// decompression. Most of it is for attachments, which the server discards.
	maxBody  = 200 << 20
	maxEvent = 1 << 20
	// maxMemory limits the memory of all requests in progress. It allows
	// about 2,000 usual events, or 20 events of the maximum size.
	maxMemory = 64 << 20
	firstRead = 16 << 10
)

var (
	errTooLarge = errors.New("the request is larger than 200 MB, or its event is larger than 1 MB")
	errBusy     = errors.New("too many large requests")
	errEncoding = errors.New("cannot decompress")
)

// memory counts the bytes that requests in progress use.
type memory struct{ used atomic.Int64 }

// claim is the part of the memory that one request uses.
type claim struct {
	memory *memory
	size   int64
}

func (c *claim) set(size int64) error {
	if c.memory.used.Add(size-c.size) > maxMemory && size > c.size {
		c.memory.used.Add(c.size - size)
		return errBusy
	}
	c.size = size
	return nil
}

func (c *claim) release() { _ = c.set(0) }

// body reads a request in small pieces. Only the parts that take returns use
// memory for their contents.
type body struct {
	*bufio.Reader
	close     func() error
	claim     *claim
	trace     *claim
	discarded, transactions, spans int64
	logItems, logBytes int64
	hasLogs bool
}

// These lengths tell take where the data ends.
const (
	line = -1 // at the end of the line
	rest = -2 // at the end of the request
)

// openBody decompresses the body. The caller must close it.
func openBody(r *http.Request, c *claim) (*body, error) {
	reader, err := decoder(r, c)
	if err != nil {
		return nil, err
	}
	limited := &limited{reader: reader, left: maxBody, compressed: r.Header.Get("Content-Encoding") != "", request: r.Context()}
	return &body{Reader: bufio.NewReaderSize(limited, firstRead), close: reader.Close, claim: c}, nil
}

// limited stops as soon as the body is over the limit, so a small request
// cannot expand without control.
type limited struct {
	reader     io.Reader
	left       int64
	compressed bool
	request    context.Context
}

func (l *limited) Read(p []byte) (int, error) {
	n, err := l.reader.Read(p)
	if l.left -= int64(n); l.left < 0 {
		return 0, errTooLarge
	}
	if err != nil && err != io.EOF && l.compressed && l.request.Err() == nil {
		return n, errEncoding
	}
	return n, err
}

// take reads data with the given length. More than limit bytes are an error.
// It returns io.EOF if the body ends too early.
func (b *body) take(length, limit int) ([]byte, error) {
	if length > limit {
		return nil, errTooLarge
	}
	var data []byte
	for done := false; !done; {
		var piece []byte
		var err error
		if piece, done, err = b.piece(length-len(data), length); err != nil {
			return nil, err
		}
		size := len(data) + len(piece)
		if size > limit {
			return nil, errTooLarge
		}
		if size > cap(data) {
			// The old and the new buffer exist together during the copy.
			old := cap(data)
			grown := min(max(2*old, size), limit)
			if err := b.claim.set(b.claim.size + int64(grown)); err != nil {
				return nil, err
			}
			data = append(make([]byte, 0, grown), data...)
			_ = b.claim.set(b.claim.size - int64(old))
		}
		data = append(data, piece...)
	}
	return data, nil
}

// Once the header identifies tracing data, even a slow upload charges
// its growing payload to the tracing budget. Headers still use claim.
func (b *body) takeTrace(length, limit int) ([]byte, error) {
	if b.trace == nil {
		return b.take(length, limit)
	}
	b.claim, b.trace = b.trace, b.claim
	data, err := b.take(length, limit)
	b.claim, b.trace = b.trace, b.claim
	return data, err
}

// free gives back the memory of data from take.
func (b *body) free(data []byte) { _ = b.claim.set(b.claim.size - int64(cap(data))) }

// skip is take for data that nobody needs.
func (b *body) skip(length int) error {
	for left := length; ; {
		piece, done, err := b.piece(left, length)
		if done || err != nil {
			return err
		}
		left -= len(piece)
	}
}

// piece returns the next part of data that has left more bytes. The part is
// valid until the next read.
func (b *body) piece(left, length int) (data []byte, done bool, err error) {
	switch length {
	case line:
		data, err = b.ReadSlice('\n')
		if err == bufio.ErrBufferFull {
			return data, false, nil
		}
		if err != nil && err != io.EOF {
			return nil, false, err
		}
		return bytes.TrimSuffix(data, []byte("\n")), true, nil
	case rest:
		data, err = b.Peek(1)
		if err == io.EOF {
			return nil, true, nil
		}
		if err != nil {
			return nil, false, err
		}
		data, _ = b.Peek(b.Buffered())
	default:
		if data, err = b.Peek(min(left, firstRead)); err != nil {
			return nil, false, err
		}
		done = len(data) == left
	}
	_, _ = b.Discard(len(data))
	return data, done, nil
}

// decoder claims the memory that the decompression needs. As in the reference,
// an unknown encoding means that the body is not compressed.
func decoder(r *http.Request, c *claim) (io.ReadCloser, error) {
	var open func(io.Reader) (io.ReadCloser, error)
	var overhead int64
	switch strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Encoding"))) {
	case "gzip", "x-gzip":
		overhead = 64 << 10
		open = func(body io.Reader) (io.ReadCloser, error) { return gzip.NewReader(body) }
	case "deflate":
		overhead = 64 << 10
		open = inflate
	case "br":
		overhead = 16 << 20 // the largest window
		open = func(body io.Reader) (io.ReadCloser, error) { return io.NopCloser(brotli.NewReader(body)), nil }
	case "zstd":
		overhead = 10 << 20 // the largest window and its buffers
		open = func(body io.Reader) (io.ReadCloser, error) {
			d, err := zstd.NewReader(body, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true), zstd.WithDecoderMaxWindow(8<<20))
			if err != nil {
				return nil, err
			}
			return d.IOReadCloser(), nil
		}
	}
	if err := c.set(overhead + firstRead); err != nil {
		return nil, err
	}
	if open == nil {
		return r.Body, nil
	}
	reader, err := open(r.Body)
	if err != nil {
		return nil, errEncoding
	}
	return reader, nil
}

// inflate accepts the zlib format and the raw format, because clients use both
// under the name deflate.
func inflate(body io.Reader) (io.ReadCloser, error) {
	buffered := bufio.NewReader(body)
	head, err := buffered.Peek(2)
	if err != nil {
		return nil, err
	}
	if head[0]&0x0f == 8 && (int(head[0])<<8|int(head[1]))%31 == 0 {
		return zlib.NewReader(buffered)
	}
	return flate.NewReader(buffered), nil
}
