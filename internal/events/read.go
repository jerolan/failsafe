package events

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/klauspost/compress/zstd"

	"github.com/jerolan/failsafe/internal/archive"
)

// Position is the place of an event in its issue. The order is the time when
// the server received the event. Events of one commit have the same time, so
// the ID decides between them. Previous and Next are empty at the ends.
type Position struct {
	ID         string    `json:"id"`
	ReceivedAt time.Time `json:"received_at"`
	First      string    `json:"first"`
	Previous   string    `json:"previous"`
	Next       string    `json:"next"`
	Last       string    `json:"last"`
}

var decoder, _ = zstd.NewReader(nil)

// Find returns an event of an issue: its JSON, and the JSON of its original
// places. Without an ID, it returns the last event. The error is pgx.ErrNoRows
// if the event does not exist.
func Find(ctx context.Context, db *pgxpool.Pool, project, issue int64, id *[16]byte) (p Position, data, originals []byte, err error) {
	const query = "select event_id, received_at, data, originals from events where issue_id = $1 "
	var row pgx.Row
	if id == nil {
		row = db.QueryRow(ctx, query+"order by received_at desc, event_id desc limit 1", issue)
	} else {
		row = db.QueryRow(ctx, query+"and project_id = $2 and event_id = $3", issue, project, *id)
	}
	var current, first, previous, next, last pgtype.UUID
	var compressed, compressedOriginals []byte
	if err := row.Scan(&current, &p.ReceivedAt, &compressed, &compressedOriginals); err != nil {
		return p, nil, nil, err
	}
	compressed, compressedOriginals, err = archive.Resolve(ctx, compressed, compressedOriginals)
	if err != nil {
		return p, nil, nil, err
	}
	if data, err = decoder.DecodeAll(compressed, nil); err != nil {
		return p, nil, nil, err
	}
	if originals, err = decoder.DecodeAll(compressedOriginals, nil); err != nil {
		return p, nil, nil, err
	}
	err = db.QueryRow(ctx, `select
		(select event_id from events where issue_id = $1 order by received_at, event_id limit 1),
		(select event_id from events where issue_id = $1 and (received_at, event_id) < ($2, $3) order by received_at desc, event_id desc limit 1),
		(select event_id from events where issue_id = $1 and (received_at, event_id) > ($2, $3) order by received_at, event_id limit 1),
		(select event_id from events where issue_id = $1 order by received_at desc, event_id desc limit 1)`,
		issue, p.ReceivedAt, current).Scan(&first, &previous, &next, &last)
	p.ID, p.First, p.Previous, p.Next, p.Last = text32(current), text32(first), text32(previous), text32(next), text32(last)
	return p, data, originals, err
}

// text32 returns the form of an event ID that SDKs use.
func text32(id pgtype.UUID) string {
	if !id.Valid {
		return ""
	}
	return hex.EncodeToString(id.Bytes[:])
}

// TagReader reuses the expansion buffer for a single history request. Reading
// only labels skips exception stacks, source context, breadcrumbs and extras.
type TagReader struct{ plain []byte }

func (r *TagReader) Read(ctx context.Context, data []byte) ([]Field, error) {
	data, _, err := archive.Resolve(ctx, data, nil)
	if err != nil {
		return nil, err
	}
	r.plain, err = decoder.DecodeAll(data, r.plain[:0])
	if err != nil {
		return nil, err
	}
	var l labels
	var wrongType *json.UnmarshalTypeError
	if err := json.Unmarshal(r.plain, &l); err != nil && !errors.As(err, &wrongType) {
		return nil, err
	}
	return (Payload{labels: l}).SearchTags(), nil
}

// StoredDetail reads one row of the event list.
func StoredDetail(ctx context.Context, data, originals []byte) (Detail, error) {
	data, originals, err := archive.Resolve(ctx, data, originals)
	if err != nil {
		return Detail{}, err
	}
	plain, err := decoder.DecodeAll(data, nil)
	if err != nil {
		return Detail{}, err
	}
	places, err := decoder.DecodeAll(originals, nil)
	if err != nil {
		return Detail{}, err
	}
	return ReadDetail(plain, places)
}

// Stored restores the payload used for search and the issue summary.
func Stored(ctx context.Context, data, originals []byte) (Payload, error) {
	data, originals, err := archive.Resolve(ctx, data, originals)
	if err != nil {
		return Payload{}, err
	}
	raw, err := decoder.DecodeAll(data, nil)
	if err != nil {
		return Payload{}, err
	}
	p, err := Read(raw)
	if err != nil || len(originals) == 0 {
		return p, err
	}
	raw, err = decoder.DecodeAll(originals, nil)
	if err != nil {
		return p, err
	}
	var places Originals
	if err := json.Unmarshal(raw, &places); err != nil {
		return p, err
	}
	p.Apply(places)
	return p, nil
}
