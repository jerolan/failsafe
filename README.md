# Failsafe

Self-hosted error monitoring that works with the Sentry SDKs you already use. Change `SENTRY_DSN` in your application and keep your code.

Failsafe ships as one container image and needs one PostgreSQL database.

**Status:** early development. The [feature map](docs/feature-map.md) shows what works.

Failsafe is an independent project. It is not affiliated with Sentry or GlitchTip.

## Deploy

You need PostgreSQL 16 or later. The database must be empty, and only Failsafe can use it.

One CPU and 512 MB of memory for Failsafe, and one CPU and 1 GB for PostgreSQL, are enough for 1 million events per month with [peaks of 500 events per second](docs/adr/0002-postgresql-is-the-only-dependency.md). Plan 2 to 6 KB of disk for each stored event.

Each commit on `main` that passes the tests publishes an image for `linux/amd64`:

- `ghcr.io/jerolan/failsafe:main` is the latest one.
- `ghcr.io/jerolan/failsafe:<full commit SHA>` does not change. Use it in production.

### Docker

```sh
docker run -p 8000:8000 \
  -e DATABASE_URL=postgres://user:password@host:5432/failsafe \
  -e FAILSAFE_URL=https://errors.example.com \
  ghcr.io/jerolan/failsafe:main
```

Put a proxy with HTTPS in front of the server. `FAILSAFE_URL` is the address that your applications and your browser use.

### Docker Compose

This runs Failsafe and PostgreSQL together on one computer:

```sh
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
docker compose up -d
```

Keep the password. You need the same value the next time you run `docker compose`.

### Railway

1. Create a project with a PostgreSQL database and an empty service.
2. In the service, generate a public domain, and set these variables:
   - `DATABASE_URL` to `${{Postgres.DATABASE_URL}}`
   - `FAILSAFE_URL` to `https://${{RAILWAY_PUBLIC_DOMAIN}}`
3. Set the health check path to `/healthz`, and the draining time to 30 seconds. Railway then sends traffic only to a deployment that is ready, and the previous one finishes its requests.
4. Set the source of the service to the image, or to your fork of this repository. With a fork, turn on "Wait for CI".

### Create the first user

On an empty database, Failsafe logs an address that ends in `/setup#<code>`. Open it to create the first user. The code works one time.
See [Profile and password recovery](docs/profile.md) to change preferences or recover an account without SMTP.

### Rotate a DSN

1. Open **Projects**, choose the project, then open **Project settings → Client Keys (DSN)**.
2. Give the new key a name, select **Add key**, and copy its DSN into `SENTRY_DSN` in each application. Deploy and check that a test event arrives.
3. Disable the old key. New requests with that key receive HTTP 403 on every replica immediately. If you missed an application, enable the key again while you update it.
4. Delete the old key when the rollout is complete. You can delete the last key; the project then accepts no events until you add one.

Owners and admins can change the project name, slug and platform in **General**. Old links and CLI configuration keep working until the old slug is reused. Renaming preserves the project ID and DSNs. To delete a project, type its name in **General**. It disappears immediately while Failsafe removes its data in batches. Shared releases and organization-wide debug IDs stay available.

## Upgrade

1. [Back up](#backup) the database.
2. Start the new image with the same settings. With Docker Compose: `docker compose pull && docker compose up -d`.

Failsafe migrates the database before it is ready, and it keeps your data. You can start several replicas at the same time.

A migration cannot be undone. If an image is older than the database schema, it does not start. To go back past a migration, restore the backup.

## Backup

PostgreSQL holds all data, also the uploaded source maps. Back up the database, and keep your settings. Failsafe can run during the backup.

With Docker Compose:

```sh
docker compose exec -T postgres pg_dump -U failsafe -Fc failsafe > failsafe.dump
```

To restore, replace the database while Failsafe is stopped. This deletes the current data:

```sh
docker compose stop failsafe
docker compose exec -T postgres dropdb -U failsafe --if-exists failsafe
docker compose exec -T postgres createdb -U failsafe failsafe
docker compose exec -T postgres pg_restore -U failsafe -d failsafe --exit-on-error < failsafe.dump
docker compose up -d
```

With another PostgreSQL server, use its backups, or the same `pg_dump` and `pg_restore` commands with its address. Restore into an empty database, and use an image that is not older than the backup.

## Settings

| Variable | Required | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Address of the PostgreSQL database |
| `FAILSAFE_URL` | For any use outside this computer | Public address of the server, without a path. DSNs and links use it. Default: `http://localhost:<PORT>` |
| `FAILSAFE_MFA_KEY` | No | 32 random bytes in base64, from `openssl rand -base64 32`. It encrypts the secrets of authenticator apps. Without it, nobody can set up an authenticator. Use the same value on every replica and keep a copy: see [Profile](docs/profile.md#operator-setup-and-recovery) |
| `RETENTION_DAYS` | No | Number of days that events stay, from 1 to 365. Failsafe deletes older events, and the issues without events, each hour. Default: `90` |
| `PERFORMANCE_RETENTION_DAYS` | No | Days to retain transaction details (1–365, default 30), capped by `RETENTION_DAYS`. See [Performance](docs/performance.md). |
| `LOGS_RETENTION_DAYS` | No | Days to retain [logs](docs/logs.md) (1–365, default 30), capped by `RETENTION_DAYS`. |
| `ARCHIVE_DAYS` | No | Age in days after which event bodies move from PostgreSQL to a directory or S3. [Read the guide](docs/archive.md) before you set it. Default: off |
| `ALLOW_PRIVATE_MONITORS` | No | Allow [uptime checks](docs/uptime.md) to access private networks. Default: `false`. Enable only on isolated instances. |
| `ALLOW_PRIVATE_WEBHOOKS` | No | `true` lets members send alerts to addresses in the network of the server, for example `10.0.0.5` or `localhost`. Default: `false` |
| `SMTP_HOST` | For email | Name of your SMTP server. Without it, alerts can use only webhooks, and all other features work |
| `SMTP_FROM` | With `SMTP_HOST` | Sender of the emails, for example `Failsafe <alerts@example.com>` |
| `SMTP_USERNAME`, `SMTP_PASSWORD` | No | Login of the SMTP server |
| `SMTP_ENCRYPTION` | No | `starttls` requires encryption with STARTTLS. `tls` uses TLS from the start. `none` sends all data, also the password, without encryption. Default: `starttls` |
| `SMTP_PORT` | No | Default: 587 for `starttls`, 465 for `tls`, and 25 for `none` |
| `PORT` | No | Port that the server listens on. Default: `8000` |

If your SMTP server has a certificate of a private authority, mount the certificate of that authority, and set `SSL_CERT_FILE` to its path.

Some platforms block SMTP. For example, Railway [permits it only on the Pro plan and above](https://docs.railway.com/networking/outbound-networking).

## Health check

`GET /healthz` returns 200 when the server can handle requests, and 503 when it cannot reach the database. The image also includes a Docker health check. Each server uses at most 10 PostgreSQL connections, and one more for this check. Add `pool_max_conns` to `DATABASE_URL` to change the 10.

## Develop

The tool versions are in `mise.toml`. The tests start the real image with a real PostgreSQL database, so they need Docker.

```sh
(cd web && npm ci && npm run build)
go test ./...
scripts/build.sh
cd e2e && npm ci && npx playwright install chromium && npm test
```

## License

[MIT](LICENSE)
