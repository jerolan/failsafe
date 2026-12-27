#!/usr/bin/env bash
# Builds failsafe:dev and removes the images that it replaces.
# The separate builder keeps its cache below 3 GB, and does not mix it with the
# cache of other projects. To remove it: docker buildx rm failsafe
set -euo pipefail
cd "$(dirname "$0")/.."

if ! docker buildx inspect failsafe >/dev/null 2>&1; then
	config=$(mktemp)
	printf '[worker.oci]\n  gc = true\n  maxUsedSpace = "3GB"\n' >"$config"
	docker buildx create --name failsafe --driver docker-container --buildkitd-config "$config" >/dev/null
	rm "$config"
fi
docker buildx build --builder failsafe --load -q -t "${1:-failsafe:dev}" .
docker image prune -f --filter label=org.opencontainers.image.source=https://github.com/jerolan/failsafe >/dev/null
