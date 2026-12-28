package archive

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func FuzzUnpack(f *testing.F) {
	f.Add([]byte{0, 0, 0, 1, 42, 43})
	f.Add([]byte{255, 255, 255, 255})
	f.Fuzz(func(t *testing.T, body []byte) {
		data, originals, err := unpack(body)
		if err == nil {
			out := binary.BigEndian.AppendUint32(nil, uint32(len(data)))
			if !bytes.Equal(append(append(out, data...), originals...), body) {
				t.Fatal("archive body did not round trip")
			}
		}
	})
}
