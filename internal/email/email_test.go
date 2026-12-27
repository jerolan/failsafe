package email

import (
	"mime"
	"net/mail"
	"strings"
	"testing"
)

func TestValidAddress(t *testing.T) {
	for _, valid := range []string{"a@example.com", " o'neil+x@mail.example.com "} {
		if got, ok := ValidAddress(valid); !ok || got != strings.TrimSpace(valid) {
			t.Errorf("%q is not accepted", valid)
		}
	}
	for _, invalid := range []string{
		"", "a", "a@", "@b", "A <a@example.com>", "a@example.com, b@example.com", "a@example.com\r\nBcc: b@example.com",
		"a@example.com\nRCPT TO:<b@example.com>", "josé@example.com", "\"a b\"@example.com", "<a@example.com>", strings.Repeat("a", 250) + "@example.com",
	} {
		if got, ok := ValidAddress(invalid); ok {
			t.Errorf("%q is accepted as %q", invalid, got)
		}
	}
}

func FuzzContent(f *testing.F) {
	f.Add("Payment failed", "text")
	f.Add("a\r\nBcc: other@example.com\r\n\r\nbody", "b\r\n.\r\n")
	f.Add("ñ\x00\xff\u2028"+strings.Repeat("é", 300), "\r")
	server := Server{From: mail.Address{Name: "Failsafe", Address: "alerts@example.com"}}
	f.Fuzz(func(t *testing.T, title, text string) {
		content, err := server.content(Message{ID: "id", List: "api.example.com", To: "a@example.com", Subject: title, Text: text, HTML: text})
		if err != nil {
			t.Fatal(err)
		}
		message, err := mail.ReadMessage(strings.NewReader(string(content)))
		if err != nil {
			t.Fatal(err)
		}
		if len(message.Header) != 9 || message.Header.Get("Bcc") != "" {
			t.Fatalf("the title changed the headers: %v", message.Header)
		}
		got, err := new(mime.WordDecoder).DecodeHeader(message.Header.Get("Subject"))
		if err != nil || strings.ContainsAny(got, "\r\n") {
			t.Fatalf("unexpected subject %q: %v", got, err)
		}
		for line := range strings.SplitSeq(string(content), "\r\n") {
			if len(line) > 998 {
				t.Fatal("a line is too long for SMTP")
			}
		}
	})
}
