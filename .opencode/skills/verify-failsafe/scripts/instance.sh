#!/usr/bin/env bash
# Usage: instance.sh up | setup-url | setup | dsn | doctor | logs | restart | down
# VERIFY_NAME and VERIFY_PORT select the instance. Defaults: default, 18200.
set -euo pipefail
cd "$(dirname "$0")/../../../.."

name="failsafe-verify-${VERIFY_NAME:-default}"
export FAILSAFE_IMAGE="${FAILSAFE_IMAGE:-failsafe:dev}"
export FAILSAFE_PORT="${VERIFY_PORT:-18200}"
export FAILSAFE_URL="${FAILSAFE_URL:-http://localhost:$FAILSAFE_PORT}"
export FAILSAFE_PORT="127.0.0.1:$FAILSAFE_PORT"
export POSTGRES_PASSWORD=verify # A local throwaway database.
# This host can run out of default Docker subnets, so the subnet is explicit.
export VERIFY_SUBNET="10.232.$((${VERIFY_PORT:-18200} % 256)).0/24"
compose=(docker compose -p "$name" -f compose.yaml -f .opencode/skills/verify-failsafe/scripts/compose.verify.yaml)

case "${1:-}" in
up)
	"${compose[@]}" up -d --wait --wait-timeout 90
	echo "ready: $FAILSAFE_URL"
	;;
doctor)
	"${compose[@]}" ps --format 'table {{.Service}}\t{{.State}}\t{{.Health}}\t{{.Ports}}'
	echo "health: $(curl -sS -m 5 -w ' HTTP %{http_code}' "$FAILSAFE_URL/healthz" | tr -d '\n')"
	running=$(docker inspect -f '{{.Image}}' "$("${compose[@]}" ps -q failsafe)")
	latest=$(docker image inspect -f '{{.Id}}' "$FAILSAFE_IMAGE")
	if [ "$running" = "$latest" ]; then echo "image: current $FAILSAFE_IMAGE"; else echo "image: OLD. Run 'up' to use the current $FAILSAFE_IMAGE"; exit 1; fi
	;;
setup-url) "${compose[@]}" logs --no-log-prefix failsafe | grep -o 'http[^ ]*/setup#[a-z0-9]*' | tail -1 ;;
setup)
	code=$("$0" setup-url | cut -d'#' -f2)
	curl -sS --fail-with-body "$FAILSAFE_URL/internal/setup" -d '{"code":"'"$code"'","organization":"Acme","email":"owner@example.com","password":"correct horse"}'
	echo "created owner@example.com with the password: correct horse"
	;;
dsn)
	jar=$(mktemp)
	trap 'rm -f "$jar"' EXIT
	curl -sS --fail-with-body -c "$jar" "$FAILSAFE_URL/internal/login" -d '{"email":"owner@example.com","password":"correct horse"}'
	curl -sS --fail-with-body -b "$jar" "$FAILSAFE_URL/internal/projects" -d '{"name":"demo"}' | grep -o '"dsn":"[^"]*' | cut -d'"' -f4
	;;
logs) "${compose[@]}" logs --no-log-prefix failsafe ;;
restart) "${compose[@]}" restart failsafe && "${compose[@]}" up -d --wait ;;
down) "${compose[@]}" down -v ;;
*) sed -n 2,3p "$0"; exit 2 ;;
esac
