#!/bin/sh
# Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
set -eu
if [ "$#" -ne 1 ]; then
  echo 'Usage: rehearse-native-encryption.sh sha256:<verified-local-image-id>' >&2
  exit 2
fi
case "$1" in sha256:*) ;; *) echo 'A local immutable image ID is required.' >&2; exit 2;; esac
if ! printf '%s\n' "$1" | LC_ALL=C grep -Eq '^sha256:[0-9a-f]{64}$'; then exit 2; fi
image_id=$1
server_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
actual_id=$(docker image inspect --format '{{.Id}}' "$image_id")
[ "$actual_id" = "$image_id" ] || exit 2
[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image_id")" = linux/amd64 ] || exit 2
docker run --rm --platform linux/amd64 --network none --read-only \
  --user 1001:1001 --cap-drop ALL --security-opt no-new-privileges:true \
  -e NODE_ENV=production -e ONEWAY_NATIVE_E2EE_REHEARSAL=true \
  -e DATABASE_URL=file:/tmp/synthetic.db -e ONEWAY_NATIVE_E2EE_AUDIENCE=urn:oneway:synthetic-gate-check \
  --mount "type=bind,src=$server_root/deploy,dst=/checks,readonly" \
  --entrypoint node "$image_id" /checks/check-production-gate.cjs
# Explicit empty interpolation environment/file prevents a real project's .env
# from supplying account/provider secrets. Docker socket use is only local.
exec env -i PATH="$PATH" HOME="$HOME" COMPOSE_DISABLE_ENV_FILE=1 \
  ONEWAY_NATIVE_REHEARSAL_IMAGE="$image_id" \
  docker compose --env-file /dev/null -f "$server_root/deploy/native-rehearsal.compose.yml" \
  run --rm --no-deps --pull never verifier
