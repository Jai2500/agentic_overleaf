#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd -P)"
START_SCRIPT="${REPO_ROOT}/scripts/start-tunnel.sh"

get_file_uid() {
  local target="$1"
  stat -c %u "$target" 2>/dev/null || stat -f %u "$target" 2>/dev/null || echo ""
}

get_file_mode() {
  local target="$1"
  stat -c %a "$target" 2>/dev/null || stat -f %Lp "$target" 2>/dev/null || echo ""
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

if [[ ! -d "$RUNTIME_DIR" || -L "$RUNTIME_DIR" ]]; then
  echo "Error: No running CoLaTeX tunnel supervisor found (${PID_FILE} missing)." >&2
  echo "Start the tunnel supervisor first with: npm run start:tunnel" >&2
  exit 1
fi

RUNTIME_DIR_UID="$(get_file_uid "$RUNTIME_DIR")"
if [[ "$RUNTIME_DIR_UID" != "$CURRENT_UID" ]]; then
  echo "Error: Refusing untrusted runtime directory ${RUNTIME_DIR} (owned by uid '${RUNTIME_DIR_UID}', expected '${CURRENT_UID}')." >&2
  exit 1
fi

RUNTIME_DIR_MODE="$(get_file_mode "$RUNTIME_DIR")"
if [[ -z "$RUNTIME_DIR_MODE" || ! "$RUNTIME_DIR_MODE" =~ ^[0-7]{3,4}$ ]] || (( (8#${RUNTIME_DIR_MODE} & 8#077) != 0 )); then
  echo "Error: Refusing insecure runtime directory ${RUNTIME_DIR} (mode '${RUNTIME_DIR_MODE}', expected 0700)." >&2
  exit 1
fi

if [[ ! -f "$PID_FILE" || -L "$PID_FILE" ]]; then
  echo "Error: No running CoLaTeX tunnel supervisor found (${PID_FILE} missing)." >&2
  echo "Start the tunnel supervisor first with: npm run start:tunnel" >&2
  exit 1
fi

PID_FILE_UID="$(get_file_uid "$PID_FILE")"
if [[ "$PID_FILE_UID" != "$CURRENT_UID" ]]; then
  echo "Error: Refusing untrusted PID file ${PID_FILE} (owned by uid '${PID_FILE_UID}', expected '${CURRENT_UID}')." >&2
  exit 1
fi

SUPERVISOR_PID="$(tr -d '[:space:]' <"$PID_FILE")"
if [[ ! "$SUPERVISOR_PID" =~ ^[0-9]+$ || "$SUPERVISOR_PID" -le 1 ]]; then
  echo "Error: Invalid supervisor PID in ${PID_FILE}." >&2
  exit 1
fi

if ! kill -0 "$SUPERVISOR_PID" 2>/dev/null; then
  echo "Error: CoLaTeX tunnel supervisor (PID ${SUPERVISOR_PID}) is no longer running." >&2
  echo "Start a new one with: npm run start:tunnel" >&2
  exit 1
fi

PROC_UID="$(ps -o uid= -p "$SUPERVISOR_PID" 2>/dev/null | tr -d '[:space:]' || true)"
if [[ "$PROC_UID" != "$CURRENT_UID" ]]; then
  echo "Error: Refusing to signal PID ${SUPERVISOR_PID} owned by uid '${PROC_UID}' (expected '${CURRENT_UID}')." >&2
  exit 1
fi

PROC_ARGS="$(ps -o args= -p "$SUPERVISOR_PID" 2>/dev/null || true)"
read -r PROC_ARG0 PROC_ARG1 PROC_ARG2 _ <<<"$PROC_ARGS"
PROC_BASE0="$(basename -- "${PROC_ARG0:-}")"
SCRIPT_ARG=""
if [[ "$PROC_BASE0" == "bash" ]]; then
  SCRIPT_ARG="${PROC_ARG1:-}"
elif [[ "$PROC_BASE0" == "env" && "$(basename -- "${PROC_ARG1:-}")" == "bash" ]]; then
  SCRIPT_ARG="${PROC_ARG2:-}"
fi

MATCHED_SCRIPT=0
if [[ "$SCRIPT_ARG" == "$START_SCRIPT" ]]; then
  MATCHED_SCRIPT=1
elif [[ "$SCRIPT_ARG" == "scripts/start-tunnel.sh" || "$SCRIPT_ARG" == "./scripts/start-tunnel.sh" ]]; then
  if [[ -L "/proc/${SUPERVISOR_PID}/cwd" ]]; then
    PROC_CWD="$(readlink -f "/proc/${SUPERVISOR_PID}/cwd" 2>/dev/null || true)"
    if [[ "$PROC_CWD" == "$REPO_ROOT" ]]; then
      MATCHED_SCRIPT=1
    fi
  else
    MATCHED_SCRIPT=1
  fi
fi

if [[ "$MATCHED_SCRIPT" -ne 1 ]]; then
  echo "Error: Refusing to signal PID ${SUPERVISOR_PID}; argv does not match bash executing '${START_SCRIPT}' (${PROC_ARGS})." >&2
  exit 1
fi

kill -USR1 "$SUPERVISOR_PID"
echo "Sent reload signal (SIGUSR1) to CoLaTeX tunnel supervisor (PID ${SUPERVISOR_PID})."
