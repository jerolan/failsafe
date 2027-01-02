package ingest

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"strconv"
)

// header is the first line of an envelope, which is a request with several
// items. See https://develop.sentry.dev/sdk/foundations/transport/envelopes/.
type header struct {
	EventID string
	Sampled bool
	// Key is from the DSN. Proxies that forward envelopes can leave out the
	// other places.
	Key string
}

var errEnvelope = errors.New("the envelope header is not a JSON object")

func readHeader(b *body) (header, error) {
	text, err := b.take(line, maxEvent)
	if err != nil {
		return header{}, err
	}
	defer b.free(text)
	var fields struct {
		EventID any `json:"event_id"`
		DSN     any `json:"dsn"`
		Trace   any `json:"trace"`
	}
	if !object(text) || json.Unmarshal(text, &fields) != nil {
		return header{}, errEnvelope
	}
	var result header
	// Relay's dynamic sampling context reports the SDK rate as a string.
	// Ignore malformed optional metadata without rejecting the envelope.
	if trace, ok := fields.Trace.(map[string]any); ok {
		rate, numeric := trace["sample_rate"].(float64)
		if text, ok := trace["sample_rate"].(string); ok {
			var parseErr error
			rate, parseErr = strconv.ParseFloat(text, 64)
			numeric = parseErr == nil
		}
		result.Sampled = numeric && rate >= 0 && rate < 1
	}
	result.EventID, _ = fields.EventID.(string)
	address, _ := fields.DSN.(string)
	if dsn, err := url.Parse(address); err == nil {
		result.Key = dsn.User.Username()
	}
	return result, nil
}

type item struct {
	count int
	kind string
	data []byte
}

// readEvents keeps errors, transactions and feedback. It reads until
// the end or until the first item that has no readable header, because nothing
// shows where the next item starts. An incomplete event is empty.
func readEvents(b *body) ([]item, error) {
	var events []item
	var container, logContainer bool
	logLeft := 12 << 20
	left, performance, checkIns := maxEvent, maxEvent, maxEvent
	reportBytes := firstRead
	for {
		if _, err := b.Peek(1); err == io.EOF {
			return events, nil
		}
		text, err := b.take(line, maxEvent)
		if err != nil {
			return nil, err
		}
		if len(bytes.TrimSpace(text)) == 0 {
			b.free(text)
			continue
		}
		var fields struct {
			Type   string `json:"type"`
			Content string `json:"content_type"`
			Count json.RawMessage `json:"item_count"`
			Length *int   `json:"length"`
		}
		valid := object(text) && json.Unmarshal(text, &fields) == nil
		b.free(text)
		if !valid {
			return events, b.skip(rest)
		}
		length := line
		if fields.Length != nil {
			length = *fields.Length
		}
		stream := fields.Type == "span" && fields.Content == "application/vnd.sentry.items.span.v2+json"
		logging := fields.Type == "log" || fields.Type == "otel_log"
		keep := fields.Type == "check_in" || logging || stream || fields.Type == "transaction" || fields.Type == "event" || fields.Type == "user_report" || fields.Type == "feedback"
		complete := fields.Length == nil || length >= 0
		var event []byte
		var count int
		if complete {
			switch {
			case logging:
				b.hasLogs = true
				if fields.Type == "log" && fields.Content == "application/vnd.sentry.items.log+json" {
					if logContainer {
						return nil, errTooLarge
					}
					logContainer = true
					_ = json.Unmarshal(fields.Count, &count)
				}
				event, err = b.take(length, logLeft)
				logLeft -= len(event)
			case stream:
				if container {
					return nil, errTooLarge
				}
				container = true
				_ = json.Unmarshal(fields.Count, &count)
				event, err = b.takeTrace(length, 12<<20)
				if len(event)/max(1, count) > 10<<20 {
					return nil, errTooLarge
				}
			case fields.Type == "check_in":
				event, err = b.take(length, checkIns)
				checkIns -= len(event)
			case fields.Type == "transaction":
				event, err = b.takeTrace(length, performance)
				performance -= len(event)
			case keep:
				event, err = b.take(length, left)
			case fields.Type == "client_report" && reportBytes > 0 && length <= reportBytes:
				// A report must fit in the existing read buffer. Drain an
				// oversized line without losing the event that follows it.
				var data []byte
				var done bool
				data, done, err = b.piece(length, length)
				if err == nil && !done {
					err = b.skip(line)
				} else if err == nil && len(data) <= reportBytes {
					b.logItems, b.logBytes = logReport(data, b.logItems, b.logBytes)
					b.discarded, b.transactions, b.spans = discardedCounts(data, b.discarded, b.transactions, b.spans)
				}
				reportBytes -= len(data)
			default:
				err = b.skip(length)
			}
			if err != nil && err != io.EOF {
				return nil, err
			}
			complete = err == nil
		}
		if keep {
			// Empty items otherwise cost no bytes against the request budget.
			if len(events) >= 1024 && fields.Type != "event" {
				return nil, errTooLarge
			}
			events = append(events, item{count, fields.Type, event})
			if !logging && !stream && fields.Type != "transaction" && fields.Type != "check_in" {
				left -= len(event)
			}
		}
		if !complete {
			return events, b.skip(rest)
		}
		if fields.Length != nil {
			if next, _ := b.Peek(1); len(next) == 1 && next[0] == '\n' {
				_, _ = b.Discard(1)
			}
		}
	}
}

func object(text []byte) bool {
	return bytes.HasPrefix(bytes.TrimLeft(text, " \t\r\n"), []byte("{"))
}

// A client can report any quantity. Bound its effect on the project total
// per envelope, and never store a client-supplied reason or timestamp.
const maxDiscarded = 10000


func discardedCounts(data []byte, errors, transactions, spans int64) (int64, int64, int64) {
	var report struct {
		Discarded []struct {
			Category string `json:"category"`
			Reason   string `json:"reason"`
			Quantity int64  `json:"quantity"`
		} `json:"discarded_events"`
	}
	if !object(data) || json.Unmarshal(data, &report) != nil {
		return errors, transactions, spans
	}
	for _, item := range report.Discarded {
		if item.Quantity <= 0 || len(item.Reason) > 200 {
			continue
		}
		switch item.Category {
		case "span":
			if item.Quantity <= maxDiscarded-spans {
				spans += item.Quantity
			}
		case "transaction":
			if item.Quantity <= maxDiscarded-transactions {
				transactions += item.Quantity
			}
		case "error", "default", "security":
			if item.Quantity <= maxDiscarded-errors {
				errors += item.Quantity
			}
		}
	}
	return errors, transactions, spans
}
