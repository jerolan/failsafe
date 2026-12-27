package ingest

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/url"
)

// envelope is a request with several items. See
// https://develop.sentry.dev/sdk/foundations/transport/envelopes/.
type envelope struct {
	EventID string
	Items   []item
}

type item struct {
	Type    string
	Payload []byte
}

var errEnvelope = errors.New("the envelope header is not a JSON object")

// parseEnvelope reads the items until the end or until the first item that has
// no readable header, because nothing shows where the next item starts.
func parseEnvelope(body []byte) (envelope, error) {
	line, rest, _ := bytes.Cut(body, []byte("\n"))
	var header struct {
		EventID any `json:"event_id"`
	}
	if !object(line) || json.Unmarshal(line, &header) != nil {
		return envelope{}, errEnvelope
	}
	id, _ := header.EventID.(string)
	result := envelope{EventID: id}
	for len(rest) > 0 {
		line, rest, _ = bytes.Cut(rest, []byte("\n"))
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var header struct {
			Type   string `json:"type"`
			Length *int   `json:"length"`
		}
		if !object(line) || json.Unmarshal(line, &header) != nil {
			break
		}
		next := item{Type: header.Type}
		if header.Length != nil {
			if *header.Length < 0 || *header.Length > len(rest) {
				// The payload is incomplete. The caller sees that it is not valid.
				result.Items = append(result.Items, next)
				break
			}
			next.Payload, rest = rest[:*header.Length], rest[*header.Length:]
			rest = bytes.TrimPrefix(rest, []byte("\n"))
		} else {
			next.Payload, rest, _ = bytes.Cut(rest, []byte("\n"))
		}
		result.Items = append(result.Items, next)
	}
	return result, nil
}

// envelopeKey finds the key in the DSN of the envelope header. Proxies that
// forward envelopes can leave out the other places.
func envelopeKey(body []byte) string {
	line, _, _ := bytes.Cut(body, []byte("\n"))
	var header struct {
		DSN string `json:"dsn"`
	}
	_ = json.Unmarshal(line, &header)
	dsn, err := url.Parse(header.DSN)
	if err != nil {
		return ""
	}
	return dsn.User.Username()
}

func object(text []byte) bool {
	return bytes.HasPrefix(bytes.TrimLeft(text, " \t\r\n"), []byte("{"))
}
