package events

import (
	"crypto/sha256"
	"encoding/binary"
)

// event_days stores 16 bits per ID. Saturation only adds exact probes.
// Keep the encoding stable across replicas and rolling upgrades.
type bloom []byte

func newBloom(count int) bloom {
	return make(bloom, 2*min(max(count, 1), 1<<20))
}

func (b bloom) add(id [16]byte) {
	b.visit(id, true)
}

func (b bloom) maybe(id [16]byte) bool {
	return b.visit(id, false)
}

func (b bloom) visit(id [16]byte, add bool) bool {
	h := sha256.Sum256(id[:])
	for i := 0; i < len(h); i += 4 {
		bit := binary.BigEndian.Uint32(h[i:]) % uint32(len(b)*8)
		mask := byte(1 << (bit % 8))
		if add {
			b[bit/8] |= mask
		} else if b[bit/8]&mask == 0 {
			return false
		}
	}
	return true
}
