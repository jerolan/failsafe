package identity

import "testing"

func TestRFC4226(t *testing.T) {
	for i, want := range []int{755224, 287082, 359152, 969429, 338314, 254676, 287922, 162583, 399871, 520489} {
		if got := hotp([]byte("12345678901234567890"), int64(i)) % 1000000; got != want {
			t.Errorf("counter %d: got %d, want %d", i, got, want)
		}
	}
}

func TestRFC6238(t *testing.T) {
	for seconds, want := range map[int64]int{59: 94287082, 1111111109: 7081804, 1111111111: 14050471, 1234567890: 89005924, 2000000000: 69279037, 20000000000: 65353130} {
		if got := hotp([]byte("12345678901234567890"), seconds/30) % 100000000; got != want {
			t.Errorf("time %d: got %d, want %d", seconds, got, want)
		}
	}
}

func TestAppWindowAndBinding(t *testing.T) {
	s := Service{cipher: mfaCipher("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")}
	sealed := s.cipher.Seal(nil, nil, []byte("12345678901234567890"), binding(1))
	for _, step := range []int64{1, 5} {
		used, err := s.checkApp(1, sealed, "969429", step, nil)
		if err != nil || len(used) != 1 || used[0] != 3 {
			t.Errorf("step %d: expected counter 3, got %v (%v)", step, used, err)
		}
	}
	for _, step := range []int64{0, 6} {
		if used, err := s.checkApp(1, sealed, "969429", step, nil); err != nil || used != nil {
			t.Errorf("step %d: accepted outside window or failed: %v (%v)", step, used, err)
		}
	}
	if _, err := s.checkApp(2, sealed, "969429", 3, nil); err != keyProblem {
		t.Error("accepted another user's ciphertext")
	}
}
