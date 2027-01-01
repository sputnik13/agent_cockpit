package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func loginFixture(t *testing.T, response string, completion string) []byte {
	t.Helper()
	_, home := makeProfileHome(t)
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("OPENAI_API_KEY", "ambient-fixture")
	script := `#!/bin/sh
[ "$CODEX_HOME" = '` + home + `/.codex' ] || exit 2
[ -z "$OPENAI_API_KEY" ] || exit 3
read init
echo '{"id":1,"result":{}}'
read initialized
read login
case "$login" in *account/login/start*chatgptDeviceCode*) ;; *) exit 4 ;; esac
echo '` + response + `'
` + completion + `
while read line; do :; done
`
	if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	binding, err := resolveLaunchProfile(launchProfileLocation{Key: "CONTENT"})
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(binding)
	if err != nil {
		t.Fatal(err)
	}
	return append(data, '\n')
}

const fixtureChallenge = `{"id":2,"result":{"type":"chatgptDeviceCode","loginId":"fixture-login","userCode":"TEST-ONLY","verificationUrl":"https://auth.openai.com/codex/device","token":"fixture-private"}}`

func TestAgentProfileLoginCompletesOnlyForItsOwnChallenge(t *testing.T) {
	data := loginFixture(t, fixtureChallenge, `
echo '{"method":"account/login/completed","params":{"loginId":"other-login","success":false,"error":"fixture-private"}}'
echo '{"method":"account/login/completed","params":{"loginId":"fixture-login","success":true}}'`)
	in, request := io.Pipe()
	defer request.Close()
	defer in.Close()
	go func() { _, _ = request.Write(data) }()
	var out, stderr bytes.Buffer
	if code := runAgentProfileLogin(nil, in, &out, &stderr); code != 0 {
		t.Fatalf("login failed with code %d: %s", code, stderr.String())
	}
	if out.String() != "{\"code\":\"TEST-ONLY\",\"state\":\"pending\"}\n{\"state\":\"complete\"}\n" || stderr.Len() > 0 {
		t.Fatal("helper did not emit exactly the expected device challenge and terminal state")
	}
}

func TestAgentProfileLoginCancelsWhenItsChannelCloses(t *testing.T) {
	data := loginFixture(t, fixtureChallenge, "")
	var profile launchProfileHome
	if err := json.Unmarshal(data, &profile); err != nil {
		t.Fatal(err)
	}
	in, request := io.Pipe()
	defer request.Close()
	defer in.Close()
	output, out := io.Pipe()
	defer output.Close()
	defer out.Close()
	go func() { _, _ = request.Write(data) }()
	finished := make(chan int, 1)
	go func() {
		finished <- runAgentProfileLogin(nil, in, out, io.Discard)
		_ = out.Close()
	}()
	challenge := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(output).ReadString('\n')
		challenge <- line
	}()
	select {
	case line := <-challenge:
		if !strings.Contains(line, `"state":"pending"`) {
			t.Fatal("Codex did not issue a fixture device code")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Codex did not issue a fixture device code in time")
	}
	stateHome := filepath.Join(profile.Home, ".codex")
	if active, err := lockProfileCredentials(stateHome, syscall.LOCK_SH); err == nil {
		active.Close()
		t.Fatal("a scoped broker could start while sign-in holds the account lock")
	}
	_ = request.Close()
	select {
	case code := <-finished:
		if code == 0 {
			t.Fatal("closing the sign-in channel falsely completed the login")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("closing the sign-in channel did not end Codex")
	}
	running, err := lockProfileCredentials(stateHome, syscall.LOCK_SH)
	if err != nil {
		t.Fatal(err)
	}
	defer running.Close()
	if signIn, err := lockProfileCredentials(stateHome, syscall.LOCK_EX); err == nil {
		signIn.Close()
		t.Fatal("another sign-in could start while a scoped broker held the account lock")
	}
}
