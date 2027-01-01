package alerts

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Transition captures what was true when the check completed. A retry may
// happen after recovery, a rename, or deletion of the monitor or its issue.
type Transition struct {
	Monitor     int64  `json:"monitor"`
	Issue       int64  `json:"id"`
	Title       string `json:"title"`
	Reason      string `json:"reason"`
	Environment string `json:"environment"`
	Recovered   bool   `json:"recovered"`
}

func (t Transition) Queue(ctx context.Context, tx pgx.Tx, project int64) error {
	_, err := tx.Exec(ctx, `with notices as (
		insert into alerts(rule_id,transition)
		select id,$3 from alert_rules where project_id=$1 and uptime and
		(environments='{}' or nullif($2,'')=any(environments)) returning id,rule_id
	) insert into alert_deliveries(alert_id,recipient_id)
	select n.id,r.id from notices n join alert_recipients r using(rule_id)`, project, t.Environment, t)
	return err
}

func (s *Service) describe(ctx context.Context, d delivery) (report, error) {
	if d.transition == nil {
		return s.report(ctx, d.project, d.to.Tags,
			"join alert_issues a on a.issue_id = i.id and a.alert_id = $1 order by i.id", d.alert)
	}
	var about report
	err := s.db.QueryRow(ctx, `select p.name,p.slug,o.slug from active_projects p
		join organizations o on o.id=p.organization_id where p.id=$1`, d.project).Scan(&about.Project, &about.Slug, &about.Org)
	if err != nil {
		return about, err
	}
	t := d.transition
	item := reported{Title: t.Title, Culprit: t.Reason, Level: "error",
		Link: fmt.Sprintf("%s/organizations/%s/uptime/%d", s.publicURL, about.Org, t.Monitor),
		Fields: []field{{"Project", about.Project, true}},
	}
	if t.Recovered {
		item.Level = "info"
	}
	if t.Environment != "" {
		item.Fields = append(item.Fields, field{"Environment", t.Environment, true})
	}
	about.Total, about.Issues = 1, []reported{item}
	return about, nil
}
