#!/bin/sh
# Run from any directory. Images are pinned between deployments, including
# subsequent configuration-only restarts. Registry login is managed by caller.
set -eu
repo_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
env_file=${LISTER_ENV_FILE:-$repo_dir/.env.production}
image_file="$repo_dir/.deployed-image"
if [ ! -f "$env_file" ]; then
  echo "Missing $env_file; run scripts/init-production.sh first." >&2
  exit 1
fi
if [ "$#" -gt 1 ]; then
  echo "Usage: $0 [image-tag-or-digest]" >&2
  exit 1
fi
image=${1:-}
if [ -z "$image" ] && [ -f "$image_file" ]; then
  image=$(cat "$image_file")
fi
if [ -z "$image" ]; then
  echo "First deployment needs an image tag or digest." >&2
  exit 1
fi
export LISTER_IMAGE="$image"
compose() {
  docker compose --project-name ebay-lister --env-file "$env_file" \
    -f "$repo_dir/compose.production.yaml" "$@"
}
compose config --quiet
# Explicit image means a release: fetch it. With no argument, reuse the local
# pinned image so changing API keys never requires a registry credential.
if [ "$#" -eq 1 ]; then
  compose pull app
fi
# Docker creates a new bind directory as root. Give the image's non-root Node
# user ownership before its first start (also harmless on later deployments).
compose run --rm --no-deps --user 0:0 --entrypoint sh app -c 'chown 1000:1000 /data'
compose up -d --wait --wait-timeout 180
# Only record successful releases. Do not automatically roll back migrations.
printf '%s\n' "$image" > "$image_file.tmp"
mv "$image_file.tmp" "$image_file"
compose exec -T app wget -qO- http://127.0.0.1:3000/api/health
printf '\n'
