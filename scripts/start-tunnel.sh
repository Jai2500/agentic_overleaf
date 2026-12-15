#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd -P)"

PORT="${PORT:-8443}"
HOST="${HOST:-127.0.0.1}"
CLOUDFLARED_BIN="${CLOUDFLARED_BIN:-/home/bardhjai/cf_test/cloudflared-linux-amd64}"

NO_PROMPT=0
HAS_INVITE_ONLY_ARG=0
EXTRA_ARGS=()

for arg in "$@"; do
  if [[ "$arg" == "--no-prompt" ]]; then
    NO_PROMPT=1
  else
    if [[ "$arg" == "--invite-only" ]]; then
      HAS_INVITE_ONLY_ARG=1
    fi
    EXTRA_ARGS+=("$arg")
  fi
done

SERVER_ENTRY="${REPO_ROOT}/apps/server/dist/index.js"
WEB_DIST="${REPO_ROOT}/apps/web/dist"

if [[ ! -f "$SERVER_ENTRY" || ! -d "$WEB_DIST" ]]; then
  echo "Error: CoLaTeX build artifacts are missing." >&2
  [[ ! -f "$SERVER_ENTRY" ]] && echo "  Missing: ${SERVER_ENTRY}" >&2
  [[ ! -d "$WEB_DIST" ]] && echo "  Missing: ${WEB_DIST}" >&2
  echo "Run 'npm run build' from ${REPO_ROOT} and try again." >&2
  exit 1
fi

if [[ ! -x "$CLOUDFLARED_BIN" ]]; then
  echo "Error: cloudflared binary is not executable: ${CLOUDFLARED_BIN}" >&2
  echo "Set CLOUDFLARED_BIN=/path/to/cloudflared or install cloudflared and try again." >&2
  exit 1
fi

# Stop any previously running CoLaTeX Hub server cleanly
if pgrep -f "apps/server/dist/index.js" >/dev/null 2>&1; then
  echo "Stopping existing CoLaTeX Hub server..."
  pkill -TERM -f "apps/server/dist/index.js" 2>/dev/null || true
  for _ in $(seq 1 15); do
    if ! pgrep -f "apps/server/dist/index.js" >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
fi

SERVER_AUTH_ARGS=()
AUTH_MODE="Passcode + session"

if [[ -z "${COLATEX_ACCESS_SECRET:-}" ]]; then
  if [[ "$HAS_INVITE_ONLY_ARG" -eq 1 ]]; then
    AUTH_MODE="Invite-only"
  elif [[ "$NO_PROMPT" -eq 0 && -t 0 ]]; then
    INPUT_SECRET=""
    read -r -s -p "Team access passcode (leave blank for invite-only): " INPUT_SECRET
    echo ""
    if [[ -n "$INPUT_SECRET" ]]; then
      export COLATEX_ACCESS_SECRET="$INPUT_SECRET"
      unset INPUT_SECRET
      AUTH_MODE="Passcode + session"
    else
      SERVER_AUTH_ARGS+=("--invite-only")
      AUTH_MODE="Invite-only"
    fi
  else
    SERVER_AUTH_ARGS+=("--invite-only")
    AUTH_MODE="Invite-only"
  fi
fi

CF_LOG="$(mktemp -t colatex-cloudflared.XXXXXX)"
chmod 600 "$CF_LOG"

CF_PID=""
SERVER_PID=""
CLEANED_UP=0

cleanup() {
  if [[ "$CLEANED_UP" -eq 1 ]]; then
    return
  fi
  CLEANED_UP=1

  local had_procs=0
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    had_procs=1
    kill -TERM "$SERVER_PID" 2>/dev/null || true
  fi
  if [[ -n "$CF_PID" ]] && kill -0 "$CF_PID" 2>/dev/null; then
    had_procs=1
    kill -TERM "$CF_PID" 2>/dev/null || true
  fi

  if [[ "$had_procs" -eq 1 ]]; then
    for _ in $(seq 1 25); do
      local alive=0
      if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
        alive=1
      fi
      if [[ -n "$CF_PID" ]] && kill -0 "$CF_PID" 2>/dev/null; then
        alive=1
      fi
      if [[ "$alive" -eq 0 ]]; then
        break
      fi
      sleep 0.2
    done
    if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
      kill -KILL "$SERVER_PID" 2>/dev/null || true
    fi
    if [[ -n "$CF_PID" ]] && kill -0 "$CF_PID" 2>/dev/null; then
      kill -KILL "$CF_PID" 2>/dev/null || true
    fi
  fi

  rm -f "$CF_LOG"
}

trap cleanup INT TERM EXIT

LOCAL_URL="http://${HOST}:${PORT}"
echo "Starting Cloudflare Quick Tunnel -> ${LOCAL_URL}..."

"$CLOUDFLARED_BIN" tunnel --url "$LOCAL_URL" >"$CF_LOG" 2>&1 &
CF_PID=$!

TUNNEL_URL=""
for _ in $(seq 1 50); do
  if ! kill -0 "$CF_PID" 2>/dev/null; then
    echo "Error: cloudflared exited prematurely:" >&2
    cat "$CF_LOG" >&2 || true
    exit 1
  fi
  TUNNEL_URL="$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$CF_LOG" | head -n 1 || true)"
  if [[ -n "$TUNNEL_URL" ]]; then
    break
  fi
  sleep 0.5
done

if [[ -z "$TUNNEL_URL" ]]; then
  echo "Error: Timed out waiting 25s for Cloudflare Tunnel URL." >&2
  cat "$CF_LOG" >&2 || true
  exit 1
fi

cd "$REPO_ROOT"

node "$SERVER_ENTRY" \
  --web-dir "$WEB_DIST" \
  --host "$HOST" \
  --port "$PORT" \
  --public-origin "$TUNNEL_URL" \
  ${SERVER_AUTH_ARGS[@]+"${SERVER_AUTH_ARGS[@]}"} \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} &
SERVER_PID=$!

# Verify server stays alive and responds on /health (up to 8s)
SERVER_READY=0
for tick in $(seq 1 40); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    SERVER_EXIT=0
    wait "$SERVER_PID" || SERVER_EXIT=$?
    echo "Error: CoLaTeX Hub server exited during startup (exit code: ${SERVER_EXIT})." >&2
    exit 1
  fi
  if command -v curl >/dev/null 2>&1; then
    if curl -sf --max-time 1 "${LOCAL_URL}/health" >/dev/null 2>&1; then
      SERVER_READY=1
      break
    fi
  elif [[ "$tick" -ge 8 ]]; then
    SERVER_READY=1
    break
  fi
  sleep 0.2
done

if [[ "$SERVER_READY" -eq 0 ]]; then
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    SERVER_EXIT=0
    wait "$SERVER_PID" || SERVER_EXIT=$?
    echo "Error: CoLaTeX Hub server exited during startup (exit code: ${SERVER_EXIT})." >&2
    exit 1
  fi
  echo "Warning: CoLaTeX Hub server is running (PID ${SERVER_PID}) but /health did not respond within 8s." >&2
fi

echo ""
echo "=================================================================="
echo "  CoLaTeX Hub + Cloudflare Tunnel Running"
echo "------------------------------------------------------------------"
echo "  Public URL : ${TUNNEL_URL}"
echo "  Local URL  : ${LOCAL_URL}"
echo "  Auth Mode  : ${AUTH_MODE}"
echo "------------------------------------------------------------------"
echo "  Press Ctrl+C to stop both CoLaTeX Hub and Cloudflare Tunnel."
echo "=================================================================="
echo ""

wait "$SERVER_PID"
