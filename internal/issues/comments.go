package issues

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type comment struct {
	ID          int64             `json:"id,string"`
	Type        string            `json:"type"`
	Data        map[string]string `json:"data"`
	User        *author           `json:"user"`
	DateCreated time.Time         `json:"dateCreated"`
	Mine        bool              `json:"mine"`
}

type author struct {
	ID    int64  `json:"id,string"`
	Email string `json:"email"`
	Name  string `json:"name"`
}

func (s *Service) comments(w http.ResponseWriter, r *http.Request) error {
	i, err := s.find(r)
	if err != nil {
		return err
	}
	var before *int64
	if cursor := r.URL.Query().Get("before"); cursor != "" {
		id, err := strconv.ParseInt(cursor, 10, 64)
		if err != nil || id < 1 {
			return httpapi.Invalid("before", "Use a comment ID")
		}
		before = &id
	}
	rows, err := s.db.Query(r.Context(), `select c.id,c.body,c.created_at,coalesce(u.id,case when c.former_author is not null then 0 end),coalesce(provider_label($4,u.id),u.email,''),coalesce(provider_label($4,u.id),u.name,c.former_author)
		from issue_comments c left join users u on u.id=c.user_id
		where c.issue_id=$1 and c.id < coalesce($2::bigint,9223372036854775807)
		order by c.id desc limit $3`, i.ID, before, pageSize+1, identity.From(r.Context()).Organization.ID)
	if err != nil {
		return err
	}
	viewer := identity.From(r.Context()).UserID
	all, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (comment, error) {
		var c comment
		var text string
		var id *int64
		var email, name *string
		err := row.Scan(&c.ID, &text, &c.DateCreated, &id, &email, &name)
		if err != nil {
			return c, err
		}
		c.Type, c.Data = "note", map[string]string{"text": text}
		if id != nil {
			c.User, c.Mine = &author{*id, *email, *name}, *id == viewer
		}
		return c, nil
	})
	if err != nil {
		return err
	}
	if len(all) > pageSize {
		all = all[:pageSize]
		w.Header().Set("Link", `<?before=`+strconv.FormatInt(all[pageSize-1].ID, 10)+`>; rel="next"`)
	}
	return httpapi.Write(w, 200, all)
}

func (s *Service) changeComment(w http.ResponseWriter, r *http.Request) error {
	i, err := s.find(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	m := identity.From(ctx)
	c := comment{Type: "note", Mine: true, User: &author{m.UserID, m.Email, m.Name}}
	if m.Account != "" {
		c.User.Name = m.Email
	}
	if r.Method != "POST" {
		c.ID, err = strconv.ParseInt(r.PathValue("comment"), 10, 64)
		if err != nil {
			return httpapi.ErrNotFound
		}
	}
	if r.Method == "DELETE" {
		tag, err := s.db.Exec(ctx, `delete from issue_comments where issue_id=$1 and user_id=$2 and id=$3`, i.ID, m.UserID, c.ID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.ErrNotFound
		}
		w.WriteHeader(204)
		return nil
	}
	var input struct{ Text string }
	if err := httpapi.ReadUpTo(64<<10, w, r, &input); err != nil {
		return err
	}
	text := strings.TrimSpace(input.Text)
	if text == "" || !httpapi.IsText(text) {
		return httpapi.Invalid("text", "Enter a comment without null characters")
	}
	c.Data = map[string]string{"text": text}
	status := 200
	if r.Method == "PUT" {
		err = s.db.QueryRow(ctx, `update issue_comments set body=$4 where issue_id=$1 and user_id=$2 and id=$3
			returning created_at`, i.ID, m.UserID, c.ID, text).Scan(&c.DateCreated)
	} else {
		status = 201
		err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
			// Serialize duplicate checks and wait for any merge to finish before
			// attaching a new comment. A retired issue cannot receive a late write.
			var id int64
			if err := tx.QueryRow(ctx, `select id from issues where id=$1 and event_count>0 for no key update`, i.ID).Scan(&id); err != nil {
				return err
			}
			err := tx.QueryRow(ctx, `insert into issue_comments(issue_id,user_id,body)
				select $1::bigint,$2::bigint,$3::text where not exists (select from issue_comments
				where issue_id=$1 and user_id=$2 and body=$3 and created_at >= now()-interval '1 hour')
				returning id,created_at`, id, m.UserID, text).Scan(&c.ID, &c.DateCreated)
			if errors.Is(err, pgx.ErrNoRows) {
				return httpapi.Invalid("text", "You have already posted that comment")
			}
			return err
		})
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, status, c)
}
