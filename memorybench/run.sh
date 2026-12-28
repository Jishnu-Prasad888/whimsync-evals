#!/usr/bin/env bash
# Runs MemoryBench benchmarks, side by side, against the local whimsync checkout.
#
#   memorybench/run.sh <run name> <settings.toml>...
#
# Starts throwaway Postgres and Redis containers and whimsync's API and worker on ports of their own,
# and stops them afterwards. Data is kept, so the same run name continues where it stopped.
# Results: claims/results/memorybench/<run name>-<settings name>/report.json
set -euo pipefail
name=$1
shift
settings=$(realpath "$@")
evals=$(cd "$(dirname "$0")/.." && pwd)
whimsync=$evals/../whimsync
bench=$evals/claims/.cache/memorybench
results=$evals/claims/results/memorybench
logs=$results/logs/$name
# The last version with providers other than Supermemory
commit=5d50af45d888bb7cb92583a4ad5290ea06e0c9aa

if [[ ! -d $bench/src/providers/whimsync ]]; then
  git init -q "$bench"
  git -C "$bench" fetch -q --depth 1 https://github.com/supermemoryai/memorybench.git "$commit"
  git -C "$bench" checkout -q FETCH_HEAD
  git -C "$bench" apply "$evals/memorybench/whimsync.patch"
  (cd "$bench" && bun install)
fi
# Datasets and scoring files, checked against pinned hashes. Files already there are kept.
for source in locomo mem0_locomo_judge mem0_locomo_support beam_code beam_chats; do
  (cd "$bench" && bun run src/index.ts protocol fetch --source "$source") >/dev/null
done

set -a
source "$evals/.env"
NODE_ENV=development PORT=3901
DATABASE_URL=postgres://whimsync:whimsync_dev_pass@localhost:55433/whimsync
REDIS_URL=redis://localhost:56380
# Required at startup only: sessions are sent as text, which is not stored in MinIO
MINIO_ENDPOINT=localhost MINIO_PORT=9 MINIO_ACCESS_KEY=x MINIO_SECRET_KEY=x MINIO_BUCKET=x
CLERK_PUBLISHABLE_KEY=x CLERK_SECRET_KEY=x
WHIMSYNC_BASE_URL=http://localhost:$PORT WHIMSYNC_DATABASE_URL=$DATABASE_URL
set +a

start() { docker start "$1" >/dev/null 2>&1 || docker run -d --name "$@" >/dev/null; }
start whimsync-bench-pg -p 127.0.0.1:55433:5432 -e POSTGRES_USER=whimsync \
  -e POSTGRES_PASSWORD=whimsync_dev_pass -e POSTGRES_DB=whimsync paradedb/paradedb:0.28.0-pg16
start whimsync-bench-redis -p 127.0.0.1:56380:6379 valkey/valkey:8-alpine
pids=()
cleanup() {
  ((${#pids[@]})) && kill "${pids[@]}" 2>/dev/null && wait "${pids[@]}" 2>/dev/null
  docker stop whimsync-bench-pg whimsync-bench-redis >/dev/null
}
trap cleanup EXIT

wait_for() {
  for _ in {1..60}; do "$@" >/dev/null 2>&1 && return; sleep 1; done
  echo "Timed out: $*" >&2
  exit 1
}
# Over TCP: the image's setup server only listens on a socket
wait_for docker exec whimsync-bench-pg pg_isready -h 127.0.0.1 -U whimsync
mkdir -p "$logs"
(cd "$whimsync" && bun packages/db/src/migrate.ts) >"$logs/migrate.log" 2>&1
(cd "$whimsync/apps/api" && exec bun src/index.ts) >>"$logs/api.log" 2>&1 & pids+=($!)
(cd "$whimsync/apps/worker" && exec bun src/index.ts) >>"$logs/worker.log" 2>&1 & pids+=($!)
wait_for curl -s "$WHIMSYNC_BASE_URL"

benchmarks=()
while read -r file; do
  id=$name-$(basename "$file" .toml)
  # MemoryBench opens an SQLite file in its working directory, which two runs cannot share
  mkdir -p "$logs/$id"
  (cd "$logs/$id" && exec bun "$bench/src/index.ts" run -p whimsync --config "$file" -r "$id" \
    --runs-dir "$results") >>"$logs/$id.log" 2>&1 & benchmarks+=($!)
done <<<"$settings"
failed=0
for pid in "${benchmarks[@]}"; do wait "$pid" || failed=1; done

# Failed dreaming only lowers the score, so check that the causes are whimsync's and not, say, a quota
echo "Dreaming failures (attempts):"
grep -hoP 'unit\(s\) failed for source \S+ \K.*' "$logs/worker.log" | sort | uniq -c || echo "  none"
exit $failed
