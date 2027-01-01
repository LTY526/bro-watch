#!/bin/sh
set -eu

PUID="${PUID:-99}"
PGID="${PGID:-100}"
UMASK="${UMASK:-022}"
CONFIG_DIR="${CONFIG_DIR:-/config}"
MEDIA_DIR="${MEDIA_DIR:-/media}"
MEDIA_ROOTS="${MEDIA_ROOTS:-}"
PORT="${PORT:-8080}"

log() {
  echo "[entrypoint] $*"
}

warn() {
  echo "[entrypoint] WARN: $*" >&2
}

err() {
  echo "[entrypoint] ERROR: $*" >&2
}

is_uint() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

is_octal_mask() {
  case "$1" in
    [0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) return 0 ;;
    *) return 1 ;;
  esac
}

if ! is_uint "$PUID"; then
  err "PUID must be a non-negative integer (got '${PUID}')"
  exit 1
fi

if ! is_uint "$PGID"; then
  err "PGID must be a non-negative integer (got '${PGID}')"
  exit 1
fi

if ! is_octal_mask "$UMASK"; then
  err "UMASK must be a 3- or 4-digit octal mask (got '${UMASK}')"
  exit 1
fi

umask "$UMASK"

# Ensure a group exists for PGID
if ! getent group "$PGID" >/dev/null 2>&1; then
  if getent group browatch >/dev/null 2>&1; then
    groupmod -o -g "$PGID" browatch
  else
    groupadd -o -g "$PGID" browatch
  fi
fi

# Ensure a user exists for PUID
if ! getent passwd "$PUID" >/dev/null 2>&1; then
  if getent passwd browatch >/dev/null 2>&1; then
    usermod -o -u "$PUID" -g "$PGID" -d "$CONFIG_DIR" browatch
  else
    useradd -o -u "$PUID" -g "$PGID" -d "$CONFIG_DIR" -s /sbin/nologin -M browatch
  fi
fi

export HOME="$CONFIG_DIR"
export CONFIG_DIR MEDIA_DIR PORT

# Prepare and verify CONFIG_DIR (safe to own config dir; never touches media roots)
if [ ! -d "$CONFIG_DIR" ]; then
  mkdir -p "$CONFIG_DIR"
fi
chown -R "${PUID}:${PGID}" "$CONFIG_DIR"
chmod 0700 "$CONFIG_DIR"

if ! su-exec "${PUID}:${PGID}" sh -c 'test -d "$1" && test -w "$1"' -- "$CONFIG_DIR"; then
  err "CONFIG_DIR '${CONFIG_DIR}' is not writable by ${PUID}:${PGID}"
  exit 1
fi

# Verify every configured media root exists and is writable without recursive chown.
# Individual root checks warn instead of exiting so a temporarily unmounted or
# misconfigured FUSE/rclone/network mount never crash-loops the container.
trim_ws() {
  printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

validate_media_root() {
  root="$1"
  while [ "$root" != "/" ] && [ "${root%/}" != "$root" ]; do
    root="${root%/}"
  done

  if [ ! -d "$root" ]; then
    warn "Media root '${root}' is not accessible or does not exist. Verify the mount path (for FUSE/rclone mounts on Unraid, use Access Mode 'Read/Write - Slave' and mount rclone with '--allow-other')."
    return 1
  fi

  if ! su-exec "${PUID}:${PGID}" sh -c 'test -d "$1" && test -r "$1" && test -w "$1"' -- "$root"; then
    warn "Media root '${root}' is not writable by ${PUID}:${PGID}. Adjust host directory permissions, PUID/PGID, or FUSE/rclone mount options (--allow-other, --uid ${PUID}, --gid ${PGID})."
    return 1
  fi

  incomplete_dir="${root}/.incomplete"
  if [ ! -d "$incomplete_dir" ]; then
    if ! su-exec "${PUID}:${PGID}" mkdir -p "$incomplete_dir"; then
      warn "Failed to create staging directory '${incomplete_dir}' as ${PUID}:${PGID} (for rclone mounts ensure write access and --vfs-cache-mode writes/full)."
      return 1
    fi
  fi

  if ! su-exec "${PUID}:${PGID}" sh -c 'test -d "$1" && test -w "$1"' -- "$incomplete_dir"; then
    # Best-effort ownership fix for POSIX filesystems; ignore failures on FUSE/rclone/SMB/NFS
    chown -R "${PUID}:${PGID}" "$incomplete_dir" 2>/dev/null || true
  fi

  if ! su-exec "${PUID}:${PGID}" sh -c 'test -d "$1" && test -w "$1"' -- "$incomplete_dir"; then
    warn "Staging directory '${incomplete_dir}' is not writable by ${PUID}:${PGID}"
    return 1
  fi

  return 0
}

configured_count=0
writable_count=0
if [ -n "$MEDIA_ROOTS" ]; then
  old_ifs="$IFS"
  IFS=','
  for raw_root in $MEDIA_ROOTS; do
    IFS="$old_ifs"
    root="$(trim_ws "$raw_root")"
    if [ -n "$root" ]; then
      configured_count=$((configured_count + 1))
      if validate_media_root "$root"; then
        writable_count=$((writable_count + 1))
      fi
    fi
    IFS=','
  done
  IFS="$old_ifs"
fi

if [ "$configured_count" -eq 0 ]; then
  log "MEDIA_ROOTS is unset; starting in dynamic Library Roots mode (configure media folders in Settings)."
elif [ "$writable_count" -eq 0 ]; then
  warn "No configured media roots are currently writable by ${PUID}:${PGID}; starting server anyway (/api/ready will report storage unhealthy until mounts recover)."
fi

# Load or generate persistent 0600 ARIA2_RPC_SECRET unless explicitly provided
if [ -z "${ARIA2_RPC_SECRET:-}" ]; then
  SECRET_FILE="${CONFIG_DIR}/aria2-rpc-secret"
  if [ ! -s "$SECRET_FILE" ]; then
    tmp_secret="${SECRET_FILE}.tmp.$$"
    od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$tmp_secret"
    chmod 0600 "$tmp_secret"
    chown "${PUID}:${PGID}" "$tmp_secret"
    mv "$tmp_secret" "$SECRET_FILE"
  else
    chmod 0600 "$SECRET_FILE"
    chown "${PUID}:${PGID}" "$SECRET_FILE"
  fi
  ARIA2_RPC_SECRET="$(cat "$SECRET_FILE")"
  if [ -z "$ARIA2_RPC_SECRET" ]; then
    err "Failed to load ARIA2_RPC_SECRET from '${SECRET_FILE}'"
    exit 1
  fi
fi

export ARIA2_RPC_SECRET
export ARIA2_RPC_URL="${ARIA2_RPC_URL:-http://127.0.0.1:6800/jsonrpc}"

ARIA2_PID=""
BUN_PID=""
SLEEP_PID=""
SHUTTING_DOWN=0

stop_children() {
  if [ -n "$SLEEP_PID" ]; then
    kill "$SLEEP_PID" 2>/dev/null || true
  fi

  if [ -n "$BUN_PID" ] && kill -0 "$BUN_PID" 2>/dev/null; then
    kill -TERM "$BUN_PID" 2>/dev/null || true
  fi

  if [ -n "$ARIA2_PID" ] && kill -0 "$ARIA2_PID" 2>/dev/null; then
    kill -TERM "$ARIA2_PID" 2>/dev/null || true
  fi

  waited=0
  while [ "$waited" -lt 80 ]; do
    bun_alive=0
    aria2_alive=0
    if [ -n "$BUN_PID" ] && kill -0 "$BUN_PID" 2>/dev/null; then
      bun_alive=1
    fi
    if [ -n "$ARIA2_PID" ] && kill -0 "$ARIA2_PID" 2>/dev/null; then
      aria2_alive=1
    fi
    if [ "$bun_alive" -eq 0 ] && [ "$aria2_alive" -eq 0 ]; then
      break
    fi
    sleep 0.1
    waited=$((waited + 1))
  done

  if [ -n "$BUN_PID" ] && kill -0 "$BUN_PID" 2>/dev/null; then
    kill -KILL "$BUN_PID" 2>/dev/null || true
  fi
  if [ -n "$ARIA2_PID" ] && kill -0 "$ARIA2_PID" 2>/dev/null; then
    kill -KILL "$ARIA2_PID" 2>/dev/null || true
  fi

  if [ -n "$BUN_PID" ]; then
    wait "$BUN_PID" 2>/dev/null || true
  fi
  if [ -n "$ARIA2_PID" ]; then
    wait "$ARIA2_PID" 2>/dev/null || true
  fi
}

handle_signal() {
  if [ "$SHUTTING_DOWN" -eq 1 ]; then
    return
  fi
  SHUTTING_DOWN=1
  log "Received shutdown signal; stopping bro-watch and aria2c cleanly"
  stop_children
  exit 0
}

trap 'handle_signal' TERM INT

log "Starting aria2c on 127.0.0.1:6800 (PUID=${PUID}, PGID=${PGID}, UMASK=${UMASK})"
su-exec "${PUID}:${PGID}" aria2c \
  --enable-rpc=true \
  --rpc-listen-all=false \
  --rpc-listen-port=6800 \
  --rpc-secret="${ARIA2_RPC_SECRET}" \
  --rpc-allow-origin-all=false \
  --check-certificate=true \
  --continue=true \
  --auto-file-renaming=false \
  --allow-overwrite=true \
  --file-allocation=none \
  --max-connection-per-server=16 \
  --split=16 \
  --min-split-size=10M \
  --max-concurrent-downloads=3 \
  --max-tries=10 \
  --retry-wait=3 \
  --connect-timeout=20 \
  --timeout=30 \
  --auto-save-interval=15 \
  --console-log-level=warn \
  --summary-interval=0 &
ARIA2_PID=$!

# Wait briefly for aria2c RPC to come up before starting Bun
aria2_ready=0
tries=0
while [ "$tries" -lt 50 ]; do
  if ! kill -0 "$ARIA2_PID" 2>/dev/null; then
    wait "$ARIA2_PID" 2>/dev/null || true
    err "aria2c failed to start"
    exit 1
  fi
  if curl -sS -X POST "http://127.0.0.1:6800/jsonrpc" \
    -H "Content-Type: application/json" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":\"boot\",\"method\":\"aria2.getVersion\",\"params\":[\"token:${ARIA2_RPC_SECRET}\"]}" \
    >/dev/null 2>&1; then
    aria2_ready=1
    break
  fi
  sleep 0.1
  tries=$((tries + 1))
done

if [ "$aria2_ready" -ne 1 ]; then
  err "Timed out waiting for aria2c JSON-RPC on 127.0.0.1:6800"
  stop_children
  exit 1
fi

log "Starting bro-watch server on port ${PORT}"
cd /app/server
su-exec "${PUID}:${PGID}" bun run /app/server/src/index.ts &
BUN_PID=$!

# Supervise both children; exit non-zero immediately if either exits unexpectedly
while [ "$SHUTTING_DOWN" -eq 0 ]; do
  if ! kill -0 "$BUN_PID" 2>/dev/null; then
    bun_exit=0
    wait "$BUN_PID" 2>/dev/null || bun_exit=$?
    if [ "$SHUTTING_DOWN" -eq 1 ]; then
      exit 0
    fi
    err "bro-watch server exited unexpectedly (code=${bun_exit}); stopping aria2c"
    SHUTTING_DOWN=1
    stop_children
    if [ "$bun_exit" -eq 0 ]; then
      exit 1
    fi
    exit "$bun_exit"
  fi

  if ! kill -0 "$ARIA2_PID" 2>/dev/null; then
    aria2_exit=0
    wait "$ARIA2_PID" 2>/dev/null || aria2_exit=$?
    if [ "$SHUTTING_DOWN" -eq 1 ]; then
      exit 0
    fi
    err "aria2c exited unexpectedly (code=${aria2_exit}); stopping bro-watch server"
    SHUTTING_DOWN=1
    stop_children
    if [ "$aria2_exit" -eq 0 ]; then
      exit 1
    fi
    exit "$aria2_exit"
  fi

  sleep 1 &
  SLEEP_PID=$!
  wait "$SLEEP_PID" 2>/dev/null || true
  SLEEP_PID=""
done
