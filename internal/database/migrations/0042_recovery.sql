-- A recovery job uses the empty email slot, which never matches an older
-- confirmation worker. Resolve the recipient from the locked-in generation
-- of password_links instead. Changing away and back must not revive a link.
create function invalidate_password_links() returns trigger language plpgsql as $$
begin
    delete from password_links where user_id=new.id;
    delete from identity_mail where user_id=new.id and email='';
    return new;
end $$;
create trigger invalidate_password_links after update of email,password_hash,suspended on users
    for each row when (old.email is distinct from new.email or old.password_hash is distinct from new.password_hash
        or old.suspended is distinct from new.suspended) execute function invalidate_password_links();
