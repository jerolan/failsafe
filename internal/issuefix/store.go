// Package issuefix shares release resolution between issue actions and commit uploads.
package issuefix

// Store records the boundary for locked issues. Only date-based Next needs issue history. Keep the newest UTC day with
// an eligible release. Only a tie reads events, confined to that day's
// partition. Legacy events have no indexed tags, so use release order.
const Store = `
	with latest as (
		select distinct on (t.issue_id) t.issue_id,t.day,
			array_agg(r.version order by r.created_at desc,r.id desc) versions
		from issue_tags t join releases r on r.version=t.value
		join release_projects rp on rp.release_id=r.id and rp.project_id=$5
		where $4='next' and t.issue_id=any($1) and t.key='release'
		group by t.issue_id,t.day order by t.issue_id,t.day desc
	), anchors as materialized (
		select issue_id,coalesce(case when cardinality(versions)>1 then (
			select tag->>'value' from events e cross join lateral jsonb_array_elements(e.search_tags) tag
			where e.issue_id=l.issue_id and e.day=l.day and tag->>'key'='release'
				and tag->>'value'=any(l.versions)
			order by e.received_at desc,e.event_id desc limit 1
		) end,versions[1]) version from latest l
	), changed as (
		update issues set status='resolved',regressed_at=null where id=any($1) returning id,project_id
	)
	insert into issue_resolutions(issue_id,project_id,version,created_at,kind)
	select c.id,c.project_id,coalesce(r.version,$2),coalesce(r.created_at,$3),$4
	from changed c left join anchors a on a.issue_id=c.id
	left join (release_projects rp join releases r on r.id=rp.release_id)
		on rp.project_id=c.project_id and r.version=a.version
	order by c.id on conflict(issue_id) do update set version=excluded.version,created_at=excluded.created_at,kind=excluded.kind`
