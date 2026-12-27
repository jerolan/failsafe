package ingest

import (
	"bytes"
	"net/http"
	"testing"
)

func FuzzReadBody(f *testing.F) {
	encodings := []string{"", "gzip", "deflate", "br", "zstd"}
	f.Add(uint8(1), []byte("\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff\xaa\xae\x05\x04\x00\x00\xff\xff\x43\xbf\xa6\xa3\x02\x00\x00\x00"))
	f.Add(uint8(2), []byte("\x78\x9c\xab\xae\x05\x00\x01\x75\x00\xf9"))
	f.Add(uint8(3), []byte("\x0b\x00\x80{}\x03"))
	f.Add(uint8(4), []byte("\x28\xb5\x2f\xfd\x04\x00\x11\x00\x00{}\x00\x00\x00\x00"))
	f.Fuzz(func(t *testing.T, encoding uint8, data []byte) {
		r, _ := http.NewRequest(http.MethodPost, "/", bytes.NewReader(data))
		r.Header.Set("Content-Encoding", encodings[int(encoding)%len(encodings)])
		var used memory
		claimed := &claim{memory: &used}
		body, err := readBody(r, claimed)
		if err == nil && len(body) > maxBody {
			t.Fatalf("the body has %d bytes", len(body))
		}
		if err == nil {
			_, _ = parseEnvelope(body)
			_ = envelopeKey(body)
		}
		claimed.release()
		if used.used.Load() != 0 {
			t.Fatalf("%d bytes are still claimed", used.used.Load())
		}
	})
}
