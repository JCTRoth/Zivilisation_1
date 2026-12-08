#!/usr/bin/env bash
#
# Start the authoritative server and the Vite UI together.
#
#   ./start.sh                 server + UI
#   ./start.sh --debug         server under the Node inspector, verbose AI logs
#   ./start.sh --no-ui         server only
#   ./start.sh --no-server     UI only
#
# Ports come from the environment (defaults in parentheses):
#   PORT (8787)   WS_PORT (8788)   WEB_PORT (3000)   INSPECT_PORT (9229)
#
# PG_URL is passed through when set; otherwise the server uses server.db.
# Ctrl-C stops both processes.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

PORT="${PORT:-8787}"
WS_PORT="${WS_PORT:-8788}"
WEB_PORT="${WEB_PORT:-3000}"
INSPECT_PORT="${INSPECT_PORT:-9229}"

debug=0
run_server=1
run_ui=1

usage() {
  cat <<'EOF'
Usage: ./start.sh [--debug | --no-ui | --no-server | --help]

  --debug       run the server under the Node inspector (INSPECT_PORT, 9229)
                and enable the verbose AI/turn pipeline logs
  --no-ui       server only
  --no-server   UI only
  --help        show this help

Environment: PORT (8787), WS_PORT (8788), WEB_PORT (3000),
INSPECT_PORT (9229), PG_URL (Postgres; otherwise server.db).
EOF
}

for arg in "$@"; do
  case "$arg" in
    --debug) debug=1 ;;
    --no-server) run_server=0 ;;
    --no-ui) run_ui=0 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "start.sh: unknown option '$arg' (try --help)" >&2; exit 2 ;;
  esac
done

if (( !run_server && !run_ui )); then
  echo "start.sh: nothing to start (--no-server and --no-ui together)" >&2
  exit 2
fi

if (( run_server )) && [[ ! -x node_modules/.bin/tsx ]]; then
  echo "start.sh: tsx is not installed - run 'npm install' first" >&2
  exit 1
fi
if (( run_ui )) && [[ ! -x node_modules/.bin/vite ]]; then
  echo "start.sh: vite is not installed - run 'npm install' first" >&2
  exit 1
fi

pids=()
cleanup() {
  trap - INT TERM EXIT
  local pid
  for pid in "${pids[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  echo "[start.sh] stopped" >&2
}
trap cleanup INT TERM EXIT

if (( run_server )); then
  server_env=(PORT="$PORT" WS_PORT="$WS_PORT")
  if (( debug )); then
    server_env+=(CIV_DEBUG_LOGS=1)
    echo "[start.sh] server    http://localhost:$PORT (ws :$WS_PORT), inspector :$INSPECT_PORT, debug logs on"
    env "${server_env[@]}" node --inspect="$INSPECT_PORT" --import tsx packages/server/src/main.ts &
  else
    echo "[start.sh] server    http://localhost:$PORT (ws :$WS_PORT)"
    env "${server_env[@]}" node --import tsx packages/server/src/main.ts &
  fi
  pids+=("$!")
fi

if (( run_ui )); then
  echo "[start.sh] ui        http://localhost:$WEB_PORT"
  VITE_GAME_SERVER="http://localhost:$PORT" node_modules/.bin/vite --port "$WEB_PORT" &
  pids+=("$!")
  echo "[start.sh] lobby     http://localhost:$WEB_PORT/?lobby=http://localhost:$PORT"
fi

echo "[start.sh] Ctrl-C stops both processes."

# Stop the remaining process as soon as one exits (bash >= 4.3). Older shells
# simply wait for Ctrl-C. Preserve the status of the process that ended so a
# crashed server/UI is visible to the caller instead of a false success.
status=0
if (( ${#pids[@]} == 2 )) && (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 3) )); then
  wait -n || status=$?
else
  wait || status=$?
fi
exit "$status"
