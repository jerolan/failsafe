package events

import "testing"

func FuzzBloomRetainsEveryAddedID(f *testing.F) {
	f.Add([]byte{}, uint16(0))
	f.Add(make([]byte, 32), uint16(1))
	f.Add([]byte("0123456789abcdef0123456789abcdeg"), uint16(2))
	f.Fuzz(func(t *testing.T, data []byte, estimate uint16) {
		b := newBloom(int(estimate))
		var ids [][16]byte
		for len(data) > 0 && len(ids) < 4096 {
			var id [16]byte
			data = data[copy(id[:], data):]
			ids = append(ids, id)
			b.add(id)
		}
		stored := append(bloom(nil), b...)
		for _, id := range ids {
			if !stored.maybe(id) {
				t.Fatalf("lost %x after adding %d IDs (estimate %d)", id, len(ids), estimate)
			}
		}
	})
}
