# Failsafe

Self-hosted error monitoring that works with the Sentry SDKs you already use. Change `SENTRY_DSN` in your application and keep your code.

Failsafe ships as one container image and needs one PostgreSQL database.

**Status:** early development. There is no usable release yet. The [feature map](docs/feature-map.md) shows what works.

Failsafe is an independent project. It is not affiliated with Sentry or GlitchTip.

## Run the image

You need Docker and PostgreSQL 16 or later. The database must be empty, and only Failsafe can use it.

```sh
docker build -t failsafe:dev .
docker run -p 8000:8000 \
  -e DATABASE_URL=postgres://user:password@host:5432/failsafe \
  -e FAILSAFE_URL=https://errors.example.com \
  failsafe:dev
```

Failsafe prepares the database and then logs `ready`. A newer image migrates the database when it starts. You can start several replicas at the same time.

To run Failsafe and PostgreSQL together on one computer:

```sh
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
FAILSAFE_IMAGE=failsafe:dev docker compose up -d
```

Keep the password. You need the same value the next time you run `docker compose`.

## Settings

| Variable | Required | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Address of the PostgreSQL database |
| `FAILSAFE_URL` | For any use outside this computer | Public address of the server, without a path. DSNs and links use it. Default: `http://localhost:<PORT>` |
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
