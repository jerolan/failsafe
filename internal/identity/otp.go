package identity

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

var keyProblem = httpapi.Fail(503, "Authenticator unavailable. Use a recovery code or ask the operator to check FAILSAFE_MFA_KEY on every server")

func mfaCipher(encoded string) cipher.AEAD {
	key, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(key) != 32 {
		return nil
	}
	block, _ := aes.NewCipher(key)
	aead, _ := cipher.NewGCMWithRandomNonce(block)
	return aead
}

func binding(id int64) []byte {
	return []byte("failsafe:totp:" + strconv.FormatInt(id, 10))
}

// RFC 4226 dynamic truncation. Authenticator apps default to HMAC-SHA1.
func hotp(secret []byte, step int64) int {
	mac := hmac.New(sha1.New, secret)
	mac.Write(binary.BigEndian.AppendUint64(nil, uint64(step)))
	sum := mac.Sum(nil)
	return int(binary.BigEndian.Uint32(sum[sum[19]&15:]) & 0x7fffffff)
}

func (s *Service) checkApp(id int64, encrypted []byte, code string, now int64, used []int64) ([]int64, error) {
	if s.cipher == nil {
		return nil, keyProblem
	}
	secret, err := s.cipher.Open(nil, nil, encrypted, binding(id))
	if err != nil {
		return nil, keyProblem
	}
	// Accept out-of-order steps, but remember every matching counter in
	// the window, including the enrollment code and any collisions.
	matched := false
	for step := now - 2; step <= now+2; step++ {
		want := fmt.Sprintf("%06d", hotp(secret, step)%1000000)
		if subtle.ConstantTimeCompare([]byte(code), []byte(want)) == 1 {
			if slices.Contains(used, step) {
				return nil, nil
			}
			used = append(used, step)
			matched = true
		}
	}
	if !matched {
		return nil, nil
	}
	return slices.DeleteFunc(used, func(step int64) bool { return step < now-2 }), nil
}

func cleanCode(code string) string {
	return strings.ToUpper(strings.NewReplacer("-", "", " ", "").Replace(strings.TrimSpace(code)))
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}

// A single random salt per set lets us check all ten codes with one Argon2
// derivation. Recovery must still work if the operator loses the AES key.
func replaceCodes(ctx context.Context, tx pgx.Tx, id int64) ([]string, error) {
	if _, err := tx.Exec(ctx, "delete from recovery_codes where user_id=$1", id); err != nil {
		return nil, err
	}
	salt := randomBytes(16)
	codes := make([]string, 10)
	for i := range codes {
		code := base32.StdEncoding.EncodeToString(randomBytes(5))
		digest, err := derive(ctx, code, salt, argonMemory, argonTime, argonThreads)
		if err != nil {
			return nil, err
		}
		if _, err := tx.Exec(ctx, "insert into recovery_codes(user_id,salt,digest) values ($1,$2,$3)", id, salt, digest); err != nil {
			return nil, err
		}
		codes[i] = code[:4] + "-" + code[4:]
	}
	return codes, nil
}

func redeem(ctx context.Context, tx pgx.Tx, id int64, code string) (bool, error) {
	var salt []byte
	err := tx.QueryRow(ctx, "select salt from recovery_codes where user_id=$1 limit 1", id).Scan(&salt)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	digest, err := derive(ctx, code, salt, argonMemory, argonTime, argonThreads)
	if err != nil {
		return false, err
	}
	tag, err := tx.Exec(ctx, "delete from recovery_codes where user_id=$1 and digest=$2", id, digest)
	return tag.RowsAffected() == 1, err
}
