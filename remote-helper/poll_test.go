package main

import (
	"testing"
	"time"
)

// pollUntil is the one polling wait of the helper's tests: it checks ok, and while it does not hold sleeps
// `every` and checks again, failing the test with `failure` once `within` has passed. eventually and waitFor
// keep their own limits and messages on top of it.
func pollUntil(t *testing.T, within, every time.Duration, failure string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal(failure)
		}
		time.Sleep(every)
	}
}
