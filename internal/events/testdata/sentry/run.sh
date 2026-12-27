#!/bin/bash
# stdin and stdout: one JSON line for each event
exec docker run --rm -i --network none -m 2g -e SENTRY_SECRET_KEY=offline-judge-offline-judge-offline-judge -e SENTRY_REDIS_HOST=x -e SENTRY_POSTGRES_HOST=x -e SENTRY_MEMCACHED_HOST=x -v "$(dirname "$(realpath "$0")"):/j:ro" --entrypoint python ghcr.io/getsentry/sentry:de444ff792c4b3e34ce1e25cbf631dcaafd907b6 /j/judge.py
