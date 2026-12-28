// Package email sends messages with the SMTP server of the operator.
package email

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Encryption is how the connection to the server is protected.
type Encryption string

// The kinds of encryption. StartTLS does not continue without encryption if
// the server does not offer it.
const (
	StartTLS Encryption = "starttls"
	TLS      Encryption = "tls"
	None     Encryption = "none"
)

const (
	timeout          = 15 * time.Second
	maxSubjectLength = 200
)

// Server is the SMTP server of the operator.
type Server struct {
	Host       string
	Port       int
	Encryption Encryption
	Username   string // empty if the server does not need a login
	Password   string
	From       mail.Address
}

// Message is one message to one person.
type Message struct {
	// BeforeData checks that the recipient still has access after SMTP negotiation.
	BeforeData func(context.Context) error
	// ID stays the same if the message is sent again.
	ID string
	// List identifies the source of the message, so that people can filter it.
	List                    string
	To, Subject, Text, HTML string
}

// ValidAddress returns the address without spaces around it. It accepts only
// an address that every server can use, without a name.
func ValidAddress(text string) (string, bool) {
	text = strings.TrimSpace(text)
	parsed, err := mail.ParseAddress(text)
	if err != nil || parsed.Address != text || len(text) > 254 {
		return "", false
	}
	for _, r := range text {
		if r <= ' ' || r > '~' {
			return "", false
		}
	}
	return text, true
}

// Send gives the message to the server. If it fails, again reports whether
// another attempt can succeed.
func (s *Server) Send(ctx context.Context, m Message) (again bool, err error) {
	content, err := s.content(m)
	if err != nil {
		return false, err
	}
	err = s.send(ctx, m, content)
	if err == nil {
		return false, nil
	}
	var answer *textproto.Error
	if errors.As(err, &answer) {
		return answer.Code < 500, fmt.Errorf("the email server answered %d %s", answer.Code, strings.Join(strings.Fields(answer.Msg), " "))
	}
	var network net.Error
	if errors.As(err, &network) && network.Timeout() {
		return true, errors.New("the email server did not answer in time")
	}
	var operation *net.OpError
	if errors.As(err, &operation) {
		err = operation.Err
	}
	return true, fmt.Errorf("cannot use the email server: %w", err)
}

func (s *Server) send(ctx context.Context, m Message, content []byte) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	conn, err := new(net.Dialer).DialContext(ctx, "tcp", net.JoinHostPort(s.Host, strconv.Itoa(s.Port)))
	if err != nil {
		return err
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return err
	}
	secure := &tls.Config{ServerName: s.Host}
	if s.Encryption == TLS {
		conn = tls.Client(conn, secure)
	}
	client, err := smtp.NewClient(conn, s.Host)
	if err != nil {
		return err
	}
	if err := client.Hello(s.domain()); err != nil {
		return err
	}
	if s.Encryption == StartTLS {
		if offered, _ := client.Extension("STARTTLS"); !offered {
			return errors.New("it does not offer STARTTLS")
		}
		if err := client.StartTLS(secure); err != nil {
			return err
		}
	}
	if s.Username != "" {
		if offered, _ := client.Extension("AUTH"); !offered {
			return errors.New("it does not offer a login")
		}
		if err := client.Auth(&login{username: s.Username, password: s.Password}); err != nil {
			return err
		}
	}
	if err := client.Mail(s.From.Address); err != nil {
		return err
	}
	if err := client.Rcpt(m.To); err != nil {
		return err
	}
	if m.BeforeData != nil {
		if err := m.BeforeData(ctx); err != nil {
			return err
		}
	}
	data, err := client.Data()
	if err != nil {
		return err
	}
	if _, err := data.Write(content); err != nil {
		return err
	}
	if err := data.Close(); err != nil {
		return err
	}
	_ = client.Quit() // The server already has the message.
	return nil
}

func (s *Server) domain() string {
	return s.From.Address[strings.LastIndexByte(s.From.Address, '@')+1:]
}

// login uses PLAIN, or LOGIN for servers that have only that one. Unlike
// smtp.PlainAuth, it permits a connection without encryption, because the
// operator must ask for that.
type login struct {
	username, password string
	answers            []string
}

func (l *login) Start(server *smtp.ServerInfo) (string, []byte, error) {
	switch {
	case slices.Contains(server.Auth, "PLAIN"):
		return "PLAIN", []byte("\x00" + l.username + "\x00" + l.password), nil
	case slices.Contains(server.Auth, "LOGIN"):
		l.answers = []string{l.username, l.password}
		return "LOGIN", nil, nil
	}
	return "", nil, errors.New("it does not offer the login methods PLAIN or LOGIN")
}

func (l *login) Next(_ []byte, more bool) ([]byte, error) {
	if !more {
		return nil, nil
	}
	if len(l.answers) == 0 {
		return nil, errors.New("it asked an unknown question during the login")
	}
	answer := l.answers[0]
	l.answers = l.answers[1:]
	return []byte(answer), nil
}

func (s *Server) content(m Message) ([]byte, error) {
	var parts bytes.Buffer
	body := multipart.NewWriter(&parts)
	for _, part := range []struct{ kind, text string }{{"text/plain", m.Text}, {"text/html", m.HTML}} {
		w, err := body.CreatePart(textproto.MIMEHeader{
			"Content-Type":              {part.kind + "; charset=utf-8"},
			"Content-Transfer-Encoding": {"quoted-printable"},
		})
		if err != nil {
			return nil, err
		}
		encoded := quotedprintable.NewWriter(w)
		if _, err := encoded.Write([]byte(part.text)); err != nil {
			return nil, err
		}
		if err := encoded.Close(); err != nil {
			return nil, err
		}
	}
	if err := body.Close(); err != nil {
		return nil, err
	}
	var all bytes.Buffer
	for _, header := range [][2]string{
		{"From", s.From.String()},
		{"To", (&mail.Address{Address: m.To}).String()},
		// Encoded words need one line each, because SMTP limits the length.
		{"Subject", strings.ReplaceAll(mime.QEncoding.Encode("utf-8", subject(m.Subject)), "?= =?", "?=\r\n =?")},
		{"Date", time.Now().Format(time.RFC1123Z)},
		{"Message-ID", "<" + m.ID + "@" + s.domain() + ">"},
		{"List-Id", "<" + m.List + ">"},
		{"Auto-Submitted", "auto-generated"},
		{"MIME-Version", "1.0"},
		{"Content-Type", "multipart/alternative; boundary=" + body.Boundary()},
	} {
		fmt.Fprintf(&all, "%s: %s\r\n", header[0], header[1])
	}
	all.WriteString("\r\n")
	all.Write(parts.Bytes())
	return all.Bytes(), nil
}

// subject is one line, because its text can come from an event.
func subject(text string) string {
	text = strings.Join(strings.Fields(strings.ToValidUTF8(text, "")), " ")
	if utf8.RuneCountInString(text) > maxSubjectLength {
		text = string([]rune(text)[:maxSubjectLength-1]) + "…"
	}
	return text
}
