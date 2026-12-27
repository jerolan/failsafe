alter table alert_recipients
    drop constraint alert_recipients_kind_check,
    add constraint alert_recipients_kind_check check (kind in ('webhook', 'email'));
