-- Keep existing kinds intact. Older workers claim only webhook and email.
alter table alert_recipients
    add column zulip jsonb,
    drop constraint alert_recipients_kind_check,
    add constraint alert_recipients_kind_check check (kind in (
        'webhook', 'email', 'slack', 'discord', 'googlechat', 'teams', 'ntfy', 'zulip', 'feishu'
    )) not valid;
