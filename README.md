# Failsafe

Self-hosted error monitoring that works with the Sentry SDKs you already use. Change `SENTRY_DSN` in your application and keep your code.

Failsafe ships as one container image and needs one PostgreSQL database.

**Status:** early development. The [feature map](docs/feature-map.md) shows what works.

Failsafe is an independent project. It is not affiliated with Sentry or GlitchTip.

## Deploy

You need PostgreSQL 16 or later. The database must be empty, and only Failsafe can use it.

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

## Upgrade

1. Back up the database, for example with `pg_dump`.
2. Start the new image with the same settings.

Failsafe migrates the database before it is ready, and it keeps your data. You can start several replicas at the same time.

A migration cannot be undone. If an image is older than the database schema, it does not start. To go back past a migration, restore the backup.

## Settings

| Variable | Required | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Address of the PostgreSQL database |
| `FAILSAFE_URL` | For any use outside this computer | Public address of the server, without a path. DSNs and links use it. Default: `http://localhost:<PORT>` |
| `ALLOW_PRIVATE_WEBHOOKS` | No | `true` lets members send alerts to addresses in the network of the server, for example `10.0.0.5` or `localhost`. Default: `false` |
| `PORT` | No | Port that the server listens on. Default: `8000` |

## Health check

`GET /healthz` returns 200 when the server can handle requests, and 503 when it cannot reach the database. The image also includes a Docker health check.

## Develop

The tool versions are in `mise.toml`. The tests start the real image with a real PostgreSQL database, so they need Docker.

```sh
(cd web && npm ci && npm run build)
go test ./...
scripts/build.sh
cd e2e && npm ci && npx playwright install chromium --only-shell && npm test
```

## License

[MIT](LICENSE)
