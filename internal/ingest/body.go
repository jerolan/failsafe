package ingest

import (
	"bufio"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"

	"github.com/andybalholm/brotli"
	"github.com/klauspost/compress/zstd"
)

const (
	// maxBody is the limit after decompression, the same as the reference.
	maxBody = 5 << 20
	// maxMemory limits the memory of all requests in progress. It allows
	// about 2,000 usual events, or 12 events of the maximum size.
	maxMemory = 64 << 20
	firstRead = 16 << 10
)

var (
	errTooLarge = errors.New("too large")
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

// readBody returns the decompressed body. It stops as soon as the body is over
// the limit, so a small request cannot expand without control.
func readBody(r *http.Request, c *claim) ([]byte, error) {
	reader, overhead, err := decoder(r, c)
	if err != nil {
		return nil, err
	}
	defer reader.Close()

	buffer := make([]byte, 0, firstRead)
	for {
		if len(buffer) == cap(buffer) {
			if len(buffer) > maxBody {
				return nil, errTooLarge
			}
			size := min(2*cap(buffer), maxBody+1)
			// The old and the new buffer exist together during the copy.
			if err := c.set(overhead + int64(size+cap(buffer))); err != nil {
				return nil, err
			}
			grown := make([]byte, len(buffer), size)
			copy(grown, buffer)
			buffer = grown
		}
		n, err := reader.Read(buffer[len(buffer):cap(buffer)])
		buffer = buffer[:len(buffer)+n]
		if err == io.EOF {
			if len(buffer) > maxBody {
				return nil, errTooLarge
			}
			return buffer, nil
		}
		if err != nil {
			if r.Header.Get("Content-Encoding") != "" && r.Context().Err() == nil {
				return nil, errEncoding
			}
			return nil, err
		}
	}
}

// decoder claims the memory that the decompression needs. As in the reference,
// an unknown encoding means that the body is not compressed.
func decoder(r *http.Request, c *claim) (io.ReadCloser, int64, error) {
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
		overhead = 2 * maxBody
		open = func(body io.Reader) (io.ReadCloser, error) {
			d, err := zstd.NewReader(body, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true), zstd.WithDecoderMaxWindow(8<<20))
			if err != nil {
				return nil, err
			}
			return d.IOReadCloser(), nil
		}
	}
	if err := c.set(overhead + firstRead); err != nil {
		return nil, 0, err
	}
	if open == nil {
		return r.Body, overhead, nil
	}
	reader, err := open(r.Body)
	if err != nil {
		return nil, 0, errEncoding
	}
	return reader, overhead, nil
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
