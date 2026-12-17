#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd -P)"

PORT="${PORT:-8443}"
HOST="${HOST:-127.0.0.1}"
if [[ -z "${CLOUDFLARED_BIN:-}" ]]; then
  if command -v cloudflared >/dev/null 2>&1; then
    CLOUDFLARED_BIN="$(command -v cloudflared)"
  elif [[ -x "${HOME}/.local/bin/cloudflared" ]]; then
    CLOUDFLARED_BIN="${HOME}/.local/bin/cloudflared"
  else
    CLOUDFLARED_BIN="cloudflared"
  fi
fi

NO_PROMPT=0
WATCH_MODE=0
HAS_INVITE_ONLY_ARG=0
HAS_TRUST_PROXY_ARG=0
EXTRA_ARGS=()

for arg in "$@"; do
  if [[ "$arg" == "--no-prompt" ]]; then
    NO_PROMPT=1
  elif [[ "$arg" == "--watch" ]]; then
    WATCH_MODE=1
  else
    if [[ "$arg" == "--invite-only" ]]; then
      HAS_INVITE_ONLY_ARG=1
    elif [[ "$arg" == "--trust-proxy" || "$arg" == --trust-proxy=* ]]; then
      HAS_TRUST_PROXY_ARG=1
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
  echo "Install cloudflared on PATH or set CLOUDFLARED_BIN=/path/to/cloudflared and try again." >&2
  exit 1
fi

get_file_uid() {
  local target="$1"
  stat -c %u "$target" 2>/dev/null || stat -f %u "$target" 2>/dev/null || echo ""
}

get_file_mtime() {
  local target="$1"
  stat -c %Y "$target" 2>/dev/null || stat -f %m "$target" 2>/dev/null || echo ""
}

compute_repo_hash() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s' "$REPO_ROOT" | sha256sum | awk '{print substr($1, 1, 12)}'
  elif command -v shasum >/dev/null 2>&1; then
    printf '%s' "$REPO_ROOT" | shasum -a 256 | awk '{print substr($1, 1, 12)}'
  else
    printf '%s' "$REPO_ROOT" | cksum | awk '{print $1}'
  fi
}

CURRENT_UID="$(id -u)"
REPO_HASH="$(compute_repo_hash)"
if [[ -n "${COLATEX_RUNTIME_DIR:-}" ]]; then
  RUNTIME_DIR="$COLATEX_RUNTIME_DIR"
elif [[ -n "${XDG_RUNTIME_DIR:-}" ]]; then
  RUNTIME_DIR="${XDG_RUNTIME_DIR}/colatex-tunnel-${CURRENT_UID}"
else
  RUNTIME_DIR="${REPO_ROOT}/.colatex-runtime"
fi
PID_FILE="${RUNTIME_DIR}/supervisor-${REPO_HASH}.pid"

# Prepare private 0700 user-owned runtime dir for the supervisor PID file (shared-cluster safe)
if [[ -L "$RUNTIME_DIR" ]]; then
  echo "Error: Refusing symlinked runtime directory: ${RUNTIME_DIR}" >&2
  exit 1
fi
if [[ ! -e "$RUNTIME_DIR" ]]; then
  (umask 077 && mkdir -m 0700 "$RUNTIME_DIR")
fi
if [[ ! -d "$RUNTIME_DIR" || -L "$RUNTIME_DIR" ]]; then
  echo "Error: Runtime path is not a safe directory: ${RUNTIME_DIR}" >&2
  exit 1
fi
RUNTIME_DIR_UID="$(get_file_uid "$RUNTIME_DIR")"
if [[ "$RUNTIME_DIR_UID" != "$CURRENT_UID" ]]; then
  echo "Error: Runtime directory ${RUNTIME_DIR} is owned by uid '${RUNTIME_DIR_UID}', expected '${CURRENT_UID}'." >&2
  exit 1
fi
chmod 700 "$RUNTIME_DIR"

# Find existing CoLaTeX Hub server PIDs owned by this user matching exact fixed-string SERVER_ENTRY
find_existing_server_pids() {
  ps -u "$CURRENT_UID" -o pid=,args= 2>/dev/null | while IFS= read -r line; do
    local pid args
    read -r pid args <<<"$line"
    [[ -z "$pid" || "$pid" == "$$" ]] && continue
    case "$args" in
      node\ *|*/node\ *)
        if [[ "$args" == *"$SERVER_ENTRY"* ]]; then
          printf '%s\n' "$pid"
        fi
        ;;
    esac
  done
}

# Stop any previously running CoLaTeX Hub server owned by this user for this checkout
EXISTING_PIDS=()
while IFS= read -r p; do
  [[ -n "$p" ]] && EXISTING_PIDS+=("$p")
done < <(find_existing_server_pids)

if [[ "${#EXISTING_PIDS[@]}" -gt 0 ]]; then
  echo "Stopping existing CoLaTeX Hub server..."
  for p in "${EXISTING_PIDS[@]}"; do
    kill -TERM "$p" 2>/dev/null || true
  done
  for _ in $(seq 1 15); do
    local_alive=0
    for p in "${EXISTING_PIDS[@]}"; do
      if kill -0 "$p" 2>/dev/null; then
        local_alive=1
        break
      fi
    done
    [[ "$local_alive" -eq 0 ]] && break
    sleep 0.2
  done
fi

SERVER_AUTH_ARGS=()
SERVER_ACCESS_SECRET="${COLATEX_ACCESS_SECRET:-}"
unset COLATEX_ACCESS_SECRET
AUTH_MODE="Passcode + session"

if [[ -z "$SERVER_ACCESS_SECRET" ]]; then
  if [[ "$HAS_INVITE_ONLY_ARG" -eq 1 ]]; then
    AUTH_MODE="Invite-only"
  elif [[ "$NO_PROMPT" -eq 0 && -t 0 ]]; then
    INPUT_SECRET=""
    read -r -s -p "Team access passcode (leave blank for invite-only): " INPUT_SECRET
    echo ""
    if [[ -n "$INPUT_SECRET" ]]; then
      SERVER_ACCESS_SECRET="$INPUT_SECRET"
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

CF_LOG="$(umask 077 && mktemp "${RUNTIME_DIR}/cloudflared-${REPO_HASH}.XXXXXX")"
chmod 600 "$CF_LOG"

CF_PID=""
SERVER_PID=""
CLEANED_UP=0
RELOAD_REQUESTED=0
STOP_REQUESTED=0

write_pid_file() {
  if [[ -L "$PID_FILE" ]]; then
    echo "Error: Refusing symlinked PID file: ${PID_FILE}" >&2
    exit 1
  fi
  local tmp_pid
  tmp_pid="$(umask 077 && mktemp "${RUNTIME_DIR}/supervisor.pid.XXXXXX")"
  printf '%s\n' "$$" >"$tmp_pid"
  chmod 600 "$tmp_pid"
  mv -f "$tmp_pid" "$PID_FILE"
}

remove_pid_file() {
  if [[ -f "$PID_FILE" && ! -L "$PID_FILE" ]]; then
    local recorded
    recorded="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ "$recorded" == "$$" ]]; then
      rm -f "$PID_FILE"
    fi
  fi
}

stop_server() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    for _ in $(seq 1 25); do
      if ! kill -0 "$SERVER_PID" 2>/dev/null; then
        break
      fi
      sleep 0.2
    done
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      kill -KILL "$SERVER_PID" 2>/dev/null || true
    fi
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  SERVER_PID=""
}

start_server() {
  cd "$REPO_ROOT"

  local trust_proxy_args=()
  if [[ "$HAS_TRUST_PROXY_ARG" -eq 0 ]]; then
    trust_proxy_args=(--trust-proxy loopback)
  fi

  if [[ -n "$SERVER_ACCESS_SECRET" ]]; then
    COLATEX_ACCESS_SECRET="$SERVER_ACCESS_SECRET" node "$SERVER_ENTRY" \
      --web-dir "$WEB_DIST" \
      --host "$HOST" \
      --port "$PORT" \
      --public-origin "$TUNNEL_URL" \
      ${trust_proxy_args[@]+"${trust_proxy_args[@]}"} \
      ${SERVER_AUTH_ARGS[@]+"${SERVER_AUTH_ARGS[@]}"} \
      ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} &
  else
    node "$SERVER_ENTRY" \
      --web-dir "$WEB_DIST" \
      --host "$HOST" \
      --port "$PORT" \
      --public-origin "$TUNNEL_URL" \
      ${trust_proxy_args[@]+"${trust_proxy_args[@]}"} \
      ${SERVER_AUTH_ARGS[@]+"${SERVER_AUTH_ARGS[@]}"} \
      ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} &
  fi
  SERVER_PID=$!

  # Verify server stays alive and responds on /health (up to 8s)
  local server_ready=0
  local tick
  for tick in $(seq 1 40); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      local server_exit=0
      wait "$SERVER_PID" || server_exit=$?
      SERVER_PID=""
      echo "Error: CoLaTeX Hub server exited during startup (exit code: ${server_exit})." >&2
      return 1
    fi
    if command -v curl >/dev/null 2>&1; then
      if curl -sf --max-time 1 "${LOCAL_URL}/health" >/dev/null 2>&1; then
        server_ready=1
        break
      fi
    elif [[ "$tick" -ge 8 ]]; then
      server_ready=1
      break
    fi
    sleep 0.2
  done

  if [[ "$server_ready" -eq 0 ]]; then
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      local server_exit=0
      wait "$SERVER_PID" || server_exit=$?
      SERVER_PID=""
      echo "Error: CoLaTeX Hub server exited during startup (exit code: ${server_exit})." >&2
      return 1
    fi
    echo "Warning: CoLaTeX Hub server is running (PID ${SERVER_PID}) but /health did not respond within 8s." >&2
  fi
  return 0
}

cleanup() {
  if [[ "$CLEANED_UP" -eq 1 ]]; then
    return
  fi
  CLEANED_UP=1
  unset SERVER_ACCESS_SECRET

  stop_server

  if [[ -n "$CF_PID" ]] && kill -0 "$CF_PID" 2>/dev/null; then
    kill -TERM "$CF_PID" 2>/dev/null || true
    for _ in $(seq 1 25); do
      if ! kill -0 "$CF_PID" 2>/dev/null; then
        break
      fi
      sleep 0.2
    done
    if kill -0 "$CF_PID" 2>/dev/null; then
      kill -KILL "$CF_PID" 2>/dev/null || true
    fi
    wait "$CF_PID" 2>/dev/null || true
  fi

  remove_pid_file
  rm -f "$CF_LOG"
}

trap 'RELOAD_REQUESTED=1' USR1
trap 'STOP_REQUESTED=1' INT TERM
trap cleanup EXIT

write_pid_file

LOCAL_URL="http://${HOST}:${PORT}"
echo "Starting Cloudflare Quick Tunnel -> ${LOCAL_URL}..."

env -u COLATEX_ACCESS_SECRET "$CLOUDFLARED_BIN" tunnel --url "$LOCAL_URL" >"$CF_LOG" 2>&1 &
CF_PID=$!

TUNNEL_URL=""
for _ in $(seq 1 50); do
  if [[ "$STOP_REQUESTED" -eq 1 ]]; then
    exit 0
  fi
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

if ! start_server; then
  exit 1
fi

LAST_ENTRY_MTIME="$(get_file_mtime "$SERVER_ENTRY")"
PENDING_WATCH_MTIME=""
PENDING_WATCH_TICKS=0
TTY_INTERACTIVE=0
if [[ -t 0 ]]; then
  TTY_INTERACTIVE=1
fi
WATCH_LABEL="disabled"
if [[ "$WATCH_MODE" -eq 1 ]]; then
  WATCH_LABEL="enabled (auto-reloads on apps/server/dist/index.js rebuild)"
fi

echo ""
echo "=================================================================="
echo "  CoLaTeX Hub + Cloudflare Tunnel Running"
echo "------------------------------------------------------------------"
echo "  Tunnel URL : ${TUNNEL_URL}"
echo "  Local URL  : ${LOCAL_URL}"
echo "  Auth Mode  : ${AUTH_MODE}"
echo "  Watch Mode : ${WATCH_LABEL}"
echo "  Reload     : press 'r' + Enter (or run 'npm run reload:server' from another terminal)"
echo "  Stop       : Ctrl+C"
echo "=================================================================="
echo ""

while [[ "$STOP_REQUESTED" -eq 0 ]]; do
  if ! kill -0 "$CF_PID" 2>/dev/null; then
    echo "Error: cloudflared exited unexpectedly; shutting down CoLaTeX Hub." >&2
    tail -n 30 "$CF_LOG" >&2 || true
    exit 1
  fi

  if [[ -n "$SERVER_PID" && "$RELOAD_REQUESTED" -eq 0 ]] && ! kill -0 "$SERVER_PID" 2>/dev/null; then
    SERVER_EXIT=0
    wait "$SERVER_PID" || SERVER_EXIT=$?
    SERVER_PID=""
    echo "Error: CoLaTeX Hub server exited unexpectedly (exit code: ${SERVER_EXIT})." >&2
    exit 1
  fi

  if [[ "$WATCH_MODE" -eq 1 && "$RELOAD_REQUESTED" -eq 0 ]]; then
    CUR_MTIME="$(get_file_mtime "$SERVER_ENTRY")"
    if [[ -n "$CUR_MTIME" && "$CUR_MTIME" != "$LAST_ENTRY_MTIME" ]]; then
      if [[ "$CUR_MTIME" != "$PENDING_WATCH_MTIME" ]]; then
        PENDING_WATCH_MTIME="$CUR_MTIME"
        PENDING_WATCH_TICKS=0
      else
        PENDING_WATCH_TICKS=$((PENDING_WATCH_TICKS + 1))
        if [[ "$PENDING_WATCH_TICKS" -ge 1 ]]; then
          LAST_ENTRY_MTIME="$CUR_MTIME"
          PENDING_WATCH_MTIME=""
          PENDING_WATCH_TICKS=0
          echo "Detected rebuild of apps/server/dist/index.js — reloading server..."
          RELOAD_REQUESTED=1
        fi
      fi
    fi
  fi

  if [[ "$RELOAD_REQUESTED" -eq 1 ]]; then
    RELOAD_REQUESTED=0
    echo "Reloading CoLaTeX Hub server (preserving ${TUNNEL_URL})..."
    stop_server
    LAST_ENTRY_MTIME="$(get_file_mtime "$SERVER_ENTRY")"
    PENDING_WATCH_MTIME=""
    PENDING_WATCH_TICKS=0
    if start_server; then
      echo "CoLaTeX Hub server reloaded on ${TUNNEL_URL}"
    else
      echo "Error: CoLaTeX Hub server failed to start during reload. Tunnel ${TUNNEL_URL} is still active; fix the build and press 'r' + Enter (or run 'npm run reload:server') to retry." >&2
    fi
    continue
  fi

  if [[ "$TTY_INTERACTIVE" -eq 1 ]]; then
    INPUT_LINE=""
    READ_STATUS=0
    read -r -t 1 INPUT_LINE || READ_STATUS=$?
    if [[ "$READ_STATUS" -eq 0 ]]; then
      if [[ "$INPUT_LINE" == "r" || "$INPUT_LINE" == "R" ]]; then
        RELOAD_REQUESTED=1
      fi
    elif [[ "$READ_STATUS" -eq 1 ]]; then
      # Stdin hit EOF (e.g., Ctrl+D) — disable interactive read to prevent 100% CPU busy-spin
      TTY_INTERACTIVE=0
    fi
  else
    sleep 1 &
    SLEEP_PID=$!
    wait "$SLEEP_PID" 2>/dev/null || true
    kill "$SLEEP_PID" 2>/dev/null || true
    wait "$SLEEP_PID" 2>/dev/null || true
  fi
done
