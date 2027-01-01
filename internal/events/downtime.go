package events

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
)

// Downtime records one occurrence per outage with a fresh grouping key.
// A project SDK cannot choose the identity of a later incident.
func (s *Store) Downtime(ctx context.Context, tx pgx.Tx, project int64, title, reason, environment string, at time.Time) (int64, error) {
	var id, group [16]byte
	rand.Read(id[:])
	rand.Read(group[:])
	data, err := json.Marshal(map[string]any{
		"event_id": hex.EncodeToString(id[:]), "message": title, "culprit": reason,
		"timestamp": at, "level": "error", "environment": environment, "platform": "other",
	})
	if err != nil {
		return 0, err
	}
	var issue int64
	err = tx.QueryRow(ctx, `with incident as (
		insert into issues(project_id,title,culprit,level,search,first_seen,last_seen,event_count,downtime)
		values($1,$2,$3,'error',lower($2||' '||$3),$4,$4,1,true) returning id
	), occurrence as (
		insert into events(day,project_id,event_id,issue_id,received_at,data,environment,grouping_hash,search_tags)
		select (now() at time zone 'UTC')::date,$1,$5,id,now(),$6,nullif($7,''),$8,'{}' from incident
	), tags as (
		insert into issue_tags(issue_id,key,value,day)
		select id,'environment',$7,(now() at time zone 'UTC')::date from incident where $7<>''
	) insert into issue_hashes(project_id,hash,issue_id) select $1,$8,id from incident returning issue_id`,
		project, title, reason, at, id, s.encoder.EncodeAll(data, nil), environment, group).Scan(&issue)
	return issue, err
}

func ResolveDowntime(ctx context.Context, tx pgx.Tx, issue int64) error {
	_, err := tx.Exec(ctx, `update issues set status='resolved' where id=$1 and downtime`, issue)
	return err
}
