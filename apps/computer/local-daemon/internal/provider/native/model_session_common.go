package native

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
)

// ErrModelSessionMismatch reports that a call required a specific live
// resident session instance via ExpectedSessionInstanceID, but that instance is
// no longer active (for example after idle expiry, LRU eviction, crash,
// signature change, or Daemon restart).
var ErrModelSessionMismatch = errors.New("resident model session instance mismatch")

func newModelSessionInstanceID() string {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return ""
	}
	return hex.EncodeToString(raw[:])
}
