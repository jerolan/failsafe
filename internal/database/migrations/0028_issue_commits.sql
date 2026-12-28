-- Release histories can be replaced or expire. Keep the original fixing
-- revision once, even when it names many issues or ships in several releases.
create table fixing_commits (
    id bigint generated always as identity primary key,
    repository_id bigint not null references repositories on delete cascade,
    revision text not null,
    message text not null,
    author_name text not null,
    committed_at timestamptz not null,
    unique (repository_id, revision)
);

-- Numbers survive merges and disappear on permanent deletion.
create table issue_commits (
    issue_id bigint not null references issue_numbers on delete cascade,
    commit_id bigint not null references fixing_commits on delete cascade,
    version text not null,
    primary key (issue_id, commit_id)
);
create index issue_commits_by_commit on issue_commits (commit_id);
