create table issue_comments (
    id bigint primary key generated always as identity,
    issue_id bigint not null references issues on delete cascade,
    user_id bigint references users on delete set null,
    body text not null,
    created_at timestamptz not null default clock_timestamp()
);
create index issue_comments_page on issue_comments (issue_id, id desc);
create index issue_comments_author on issue_comments (user_id);

-- A replica running the previous version can also start a merge. Transfer
-- the conversation in the transaction that redirects the old address.
create function move_comments() returns trigger language plpgsql as $$
begin
    update issue_comments set issue_id = new.destination where issue_id = new.source;
    return null;
end $$;
create trigger merge_comments after insert on issue_moves for each row
    when (not new.split and new.destination is not null) execute function move_comments();
