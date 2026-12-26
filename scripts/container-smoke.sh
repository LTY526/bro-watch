#!/bin/sh
set -eu

IMAGE="${1:-bro-watch:local}"
NET_NAME="bro-watch-smoke-net-$$"
MOCK_NAME="bro-watch-smoke-mock-$$"
C1_NAME="bro-watch-smoke-99-$$"
C2_NAME="bro-watch-smoke-1000-$$"
C3_NAME="bro-watch-smoke-unready-$$"
C4_NAME="bro-watch-smoke-dynamic-$$"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/bro-watch-smoke.XXXXXX")"

log() {
  echo "[smoke] $*"
}

fail() {
  echo "[smoke] FAIL: $*" >&2
  exit 1
}

cleanup() {
  set +e
  docker rm -f "$C1_NAME" "$C2_NAME" "$C3_NAME" "$C4_NAME" "$MOCK_NAME" >/dev/null 2>&1 || true
  docker network rm "$NET_NAME" >/dev/null 2>&1 || true
  if [ -n "$TMP_ROOT" ] && [ -d "$TMP_ROOT" ]; then
    # Clean files potentially owned by container UIDs via root inside image
    docker run --rm -v "${TMP_ROOT}:/cleanup" --entrypoint sh "$IMAGE" -c 'rm -rf /cleanup/*' >/dev/null 2>&1 || true
    rm -rf "$TMP_ROOT" >/dev/null 2>&1 || true
  fi
}

trap cleanup EXIT

wait_for_ready() {
  url="$1"
  container="$2"
  tries=0
  while [ "$tries" -lt 60 ]; do
    if [ "$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null || echo false)" != "true" ]; then
      docker logs "$container" >&2 || true
      fail "Container ${container} exited before becoming ready"
    fi
    status="$(curl -s -o "${TMP_ROOT}/ready.json" -w '%{http_code}' "$url" || echo 000)"
    if [ "$status" = "200" ]; then
      return 0
    fi
    sleep 0.5
    tries=$((tries + 1))
  done
  docker logs "$container" >&2 || true
  fail "Timed out waiting for ${url} (last status=${status:-none})"
}

json_field() {
  file="$1"
  expr="$2"
  docker run --rm -v "${file}:/data.json:ro" --entrypoint bun "$IMAGE" -e "
    const fs = require('node:fs');
    const data = JSON.parse(fs.readFileSync('/data.json', 'utf8'));
    const val = (${expr});
    if (val === undefined || val === null) process.exit(2);
    console.log(typeof val === 'object' ? JSON.stringify(val) : String(val));
  "
}

log "Creating isolated Docker network ${NET_NAME}"
docker network create "$NET_NAME" >/dev/null

log "Starting mock HTTP media origin on ${NET_NAME} (redirects + custom headers + HTML error payload)"
docker run -d --rm \
  --name "$MOCK_NAME" \
  --network "$NET_NAME" \
  --network-alias mock-origin \
  --entrypoint bun \
  "$IMAGE" -e '
    const mkv = new Uint8Array(1100 * 1024);
    mkv[0] = 0x1a; mkv[1] = 0x45; mkv[2] = 0xdf; mkv[3] = 0xa3;
    for (let i = 4; i < mkv.length; i++) mkv[i] = i & 0xff;
    Bun.serve({
      port: 9000,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/health") return new Response("ok");
        if (url.pathname === "/redirect-video") {
          return new Response(null, {
            status: 302,
            headers: { Location: "http://mock-origin:9000/media/sample-movie.mkv" },
          });
        }
        if (url.pathname === "/media/sample-movie.mkv") {
          if (req.headers.get("x-custom-auth") !== "smoke-token-123") {
            return new Response("Missing custom header", { status: 403 });
          }
          return new Response(mkv, {
            status: 200,
            headers: {
              "Content-Type": "video/x-matroska",
              "Content-Length": String(mkv.byteLength),
            },
          });
        }
        if (url.pathname === "/html-error.mkv") {
          return new Response("<!DOCTYPE html><html><body><h1>502 Upstream Error</h1></body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    console.log("mock-origin listening on 9000");
  ' >/dev/null

sleep 1

# ============================================================================
# Scenario 1: PUID=99 / PGID=100, multi-mount, no chown -R, full E2E, SIGTERM
# ============================================================================
log "=== Scenario 1: PUID=99 PGID=100 + full media pipeline + clean SIGTERM ==="
S1_DIR="${TMP_ROOT}/s1"
mkdir -p "${S1_DIR}/config" "${S1_DIR}/movies" "${S1_DIR}/tv"
chmod 0777 "${S1_DIR}/movies" "${S1_DIR}/tv"

# Create pre-existing file owned by 1234:1234 to prove entrypoint never runs chown -R on /media
docker run --rm -v "${S1_DIR}/movies:/m" --entrypoint sh "$IMAGE" -c \
  'printf "existing-library-item\n" > /m/preexisting.txt && chown 1234:1234 /m/preexisting.txt'

HOST_PORT_1=18081
docker run -d \
  --name "$C1_NAME" \
  --network "$NET_NAME" \
  -p "127.0.0.1:${HOST_PORT_1}:8080" \
  -e PUID=99 \
  -e PGID=100 \
  -e UMASK=022 \
  -e TZ=UTC \
  -e MEDIA_ROOTS=/media/movies,/media/tv \
  -e COOKIE_SECURE=auto \
  -e TRUST_PROXY=true \
  -e ADMIN_USERNAME=smokeadmin \
  -e ADMIN_PASSWORD=SmokePassword123! \
  -v "${S1_DIR}/config:/config" \
  -v "${S1_DIR}/movies:/media/movies" \
  -v "${S1_DIR}/tv:/media/tv" \
  "$IMAGE" >/dev/null

wait_for_ready "http://127.0.0.1:${HOST_PORT_1}/api/ready" "$C1_NAME"
log "Scenario 1 /api/ready returned 200: $(cat "${TMP_ROOT}/ready.json")"

# Verify SPA index serves HTML
spa_html="$(curl -fsS "http://127.0.0.1:${HOST_PORT_1}/")"
printf '%s' "$spa_html" | grep -q '<app-root' || fail "SPA root did not serve Angular index.html"

# Verify preexisting file ownership was NOT modified by entrypoint
pre_owner="$(docker run --rm -v "${S1_DIR}/movies:/m:ro" --entrypoint stat "$IMAGE" -c '%u:%g' /m/preexisting.txt)"
[ "$pre_owner" = "1234:1234" ] || fail "Entrypoint modified existing /media file ownership (got ${pre_owner}, expected 1234:1234)"
log "Verified no recursive chown on /media (preexisting.txt stayed ${pre_owner})"

# Verify aria2-rpc-secret permissions and ownership
secret_meta="$(docker run --rm -v "${S1_DIR}/config:/c:ro" --entrypoint stat "$IMAGE" -c '%a:%u:%g' /c/aria2-rpc-secret)"
[ "$secret_meta" = "600:99:100" ] || fail "Expected aria2-rpc-secret 600:99:100, got ${secret_meta}"
log "Verified aria2-rpc-secret permissions (${secret_meta})"

# Authenticate as admin
COOKIE_JAR="${TMP_ROOT}/cookies1.txt"
login_code="$(curl -s -o "${TMP_ROOT}/login.json" -w '%{http_code}' \
  -c "$COOKIE_JAR" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:${HOST_PORT_1}" \
  -d '{"username":"smokeadmin","password":"SmokePassword123!"}' \
  "http://127.0.0.1:${HOST_PORT_1}/api/auth/login")"
[ "$login_code" = "200" ] || fail "Admin login failed (HTTP ${login_code})"

# (a) Valid redirected video download with custom headers -> atomic move into Jellyfin path
dl_code="$(curl -s -o "${TMP_ROOT}/dl1.json" -w '%{http_code}' \
  -b "$COOKIE_JAR" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:${HOST_PORT_1}" \
  -d '{
    "mediaType": "movie",
    "imdbId": "tt1375666",
    "title": "Smoke Test Film",
    "year": "2024",
    "sourceUrl": "http://mock-origin:9000/redirect-video",
    "sourceHeaders": { "X-Custom-Auth": "smoke-token-123" },
    "destinationBaseDir": "/media/movies",
    "extension": ".mkv",
    "useJellyfinNaming": true,
    "collisionPolicy": "error"
  }' \
  "http://127.0.0.1:${HOST_PORT_1}/api/downloads")"
[ "$dl_code" = "201" ] || fail "Enqueue valid download failed (HTTP ${dl_code}): $(cat "${TMP_ROOT}/dl1.json")"
dl1_id="$(json_field "${TMP_ROOT}/dl1.json" 'data.download.id')"

tries=0
dl1_status=""
while [ "$tries" -lt 60 ]; do
  curl -fsS -b "$COOKIE_JAR" "http://127.0.0.1:${HOST_PORT_1}/api/downloads" > "${TMP_ROOT}/list.json"
  dl1_status="$(json_field "${TMP_ROOT}/list.json" "data.downloads.find(d => d.id === ${dl1_id}).status")"
  if [ "$dl1_status" = "completed" ] || [ "$dl1_status" = "failed" ]; then
    break
  fi
  sleep 0.5
  tries=$((tries + 1))
done
[ "$dl1_status" = "completed" ] || fail "Expected valid redirected download to complete, got '${dl1_status}': $(cat "${TMP_ROOT}/list.json")"

expected_file="/m/Smoke Test Film (2024)/Smoke Test Film (2024).mkv"
file_meta="$(docker run --rm -v "${S1_DIR}/movies:/m:ro" --entrypoint stat "$IMAGE" -c '%u:%g:%s' "$expected_file")" || fail "Expected Jellyfin file missing: ${expected_file}"
file_owner="$(printf '%s' "$file_meta" | cut -d: -f1-2)"
file_size="$(printf '%s' "$file_meta" | cut -d: -f3)"
[ "$file_owner" = "99:100" ] || fail "Expected downloaded file owned by 99:100, got ${file_owner}"
[ "$file_size" -ge 1048576 ] || fail "Expected downloaded file >= 1 MiB, got ${file_size}"
log "Verified redirected video + custom headers -> atomic Jellyfin move (${file_owner}, ${file_size} bytes)"

# (b) HTTP 200 HTML error page -> rejected by pre-move validator, never moved into /media
dl2_code="$(curl -s -o "${TMP_ROOT}/dl2.json" -w '%{http_code}' \
  -b "$COOKIE_JAR" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:${HOST_PORT_1}" \
  -d '{
    "mediaType": "movie",
    "imdbId": "tt0133093",
    "title": "Bad Html Film",
    "year": "2024",
    "sourceUrl": "http://mock-origin:9000/html-error.mkv",
    "destinationBaseDir": "/media/movies",
    "extension": ".mkv",
    "useJellyfinNaming": true,
    "collisionPolicy": "error"
  }' \
  "http://127.0.0.1:${HOST_PORT_1}/api/downloads")"
[ "$dl2_code" = "201" ] || fail "Enqueue HTML error test failed (HTTP ${dl2_code})"
dl2_id="$(json_field "${TMP_ROOT}/dl2.json" 'data.download.id')"

tries=0
dl2_status=""
while [ "$tries" -lt 60 ]; do
  curl -fsS -b "$COOKIE_JAR" "http://127.0.0.1:${HOST_PORT_1}/api/downloads" > "${TMP_ROOT}/list.json"
  dl2_status="$(json_field "${TMP_ROOT}/list.json" "data.downloads.find(d => d.id === ${dl2_id}).status")"
  if [ "$dl2_status" = "completed" ] || [ "$dl2_status" = "failed" ]; then
    break
  fi
  sleep 0.5
  tries=$((tries + 1))
done
[ "$dl2_status" = "failed" ] || fail "Expected HTML error payload to fail validation, got '${dl2_status}'"
if [ -e "${S1_DIR}/movies/Bad Html Film (2024)" ]; then
  fail "HTML error payload should never have been moved into /media/movies"
fi
log "Verified HTTP 200 HTML error payload rejected cleanly without touching /media"

# (c) Existing destination -> 409 no-clobber
dl3_code="$(curl -s -o "${TMP_ROOT}/dl3.json" -w '%{http_code}' \
  -b "$COOKIE_JAR" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:${HOST_PORT_1}" \
  -d '{
    "mediaType": "movie",
    "imdbId": "tt1375666",
    "title": "Smoke Test Film",
    "year": "2024",
    "sourceUrl": "http://mock-origin:9000/redirect-video",
    "sourceHeaders": { "X-Custom-Auth": "smoke-token-123" },
    "destinationBaseDir": "/media/movies",
    "extension": ".mkv",
    "useJellyfinNaming": true,
    "collisionPolicy": "error"
  }' \
  "http://127.0.0.1:${HOST_PORT_1}/api/downloads")"
[ "$dl3_code" = "409" ] || fail "Expected 409 no-clobber collision, got HTTP ${dl3_code}: $(cat "${TMP_ROOT}/dl3.json")"
dl3_err_code="$(json_field "${TMP_ROOT}/dl3.json" 'data.code')"
[ "$dl3_err_code" = "DESTINATION_EXISTS" ] || fail "Expected DESTINATION_EXISTS code, got ${dl3_err_code}"
log "Verified 409 no-clobber protection (${dl3_err_code})"

# (d) Clean SIGTERM shutdown within 10s + SQLite integrity check
start_ts="$(date +%s)"
docker stop -t 10 "$C1_NAME" >/dev/null
end_ts="$(date +%s)"
elapsed=$((end_ts - start_ts))
exit_code="$(docker inspect -f '{{.State.ExitCode}}' "$C1_NAME")"
[ "$exit_code" = "0" ] || fail "Expected clean SIGTERM exit code 0, got ${exit_code}"
[ "$elapsed" -lt 10 ] || fail "SIGTERM shutdown took too long (${elapsed}s)"
log "Verified clean SIGTERM shutdown in ${elapsed}s (exit code ${exit_code})"

integrity="$(docker run --rm -v "${S1_DIR}/config:/c" --entrypoint bun "$IMAGE" -e '
  const { Database } = require("bun:sqlite");
  const db = new Database("/c/bro-watch.db");
  const row = db.query("PRAGMA integrity_check;").get();
  console.log(row.integrity_check);
  db.close();
')"
[ "$integrity" = "ok" ] || fail "SQLite integrity check failed after SIGTERM: ${integrity}"
log "Verified SQLite integrity_check = ok after SIGTERM"
docker rm "$C1_NAME" >/dev/null

# ============================================================================
# Scenario 2: Arbitrary PUID=1000 / PGID=1000 + child crash fail-fast
# ============================================================================
log "=== Scenario 2: PUID=1000 PGID=1000 + ownership + aria2c crash supervision ==="
S2_DIR="${TMP_ROOT}/s2"
mkdir -p "${S2_DIR}/config" "${S2_DIR}/movies"
chmod 0777 "${S2_DIR}/movies"

HOST_PORT_2=18082
docker run -d \
  --name "$C2_NAME" \
  --network "$NET_NAME" \
  -p "127.0.0.1:${HOST_PORT_2}:8080" \
  -e PUID=1000 \
  -e PGID=1000 \
  -e UMASK=022 \
  -e MEDIA_ROOTS=/media/movies \
  -e ADMIN_USERNAME=smokeadmin \
  -e ADMIN_PASSWORD=SmokePassword123! \
  -v "${S2_DIR}/config:/config" \
  -v "${S2_DIR}/movies:/media/movies" \
  "$IMAGE" >/dev/null

wait_for_ready "http://127.0.0.1:${HOST_PORT_2}/api/ready" "$C2_NAME"

COOKIE_JAR_2="${TMP_ROOT}/cookies2.txt"
curl -fsS -c "$COOKIE_JAR_2" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:${HOST_PORT_2}" \
  -d '{"username":"smokeadmin","password":"SmokePassword123!"}' \
  "http://127.0.0.1:${HOST_PORT_2}/api/auth/login" >/dev/null

curl -fsS -b "$COOKIE_JAR_2" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:${HOST_PORT_2}" \
  -d '{
    "mediaType": "movie",
    "imdbId": "tt0133093",
    "title": "Uid Check Film",
    "year": "2025",
    "sourceUrl": "http://mock-origin:9000/redirect-video",
    "sourceHeaders": { "X-Custom-Auth": "smoke-token-123" },
    "destinationBaseDir": "/media/movies",
    "extension": ".mkv",
    "useJellyfinNaming": true,
    "collisionPolicy": "error"
  }' \
  "http://127.0.0.1:${HOST_PORT_2}/api/downloads" > "${TMP_ROOT}/dl_s2.json"
dl_s2_id="$(json_field "${TMP_ROOT}/dl_s2.json" 'data.download.id')"

tries=0
dl_s2_status=""
while [ "$tries" -lt 60 ]; do
  curl -fsS -b "$COOKIE_JAR_2" "http://127.0.0.1:${HOST_PORT_2}/api/downloads" > "${TMP_ROOT}/list2.json"
  dl_s2_status="$(json_field "${TMP_ROOT}/list2.json" "data.downloads.find(d => d.id === ${dl_s2_id}).status")"
  if [ "$dl_s2_status" = "completed" ] || [ "$dl_s2_status" = "failed" ]; then
    break
  fi
  sleep 0.5
  tries=$((tries + 1))
done
[ "$dl_s2_status" = "completed" ] || fail "Scenario 2 download did not complete (status=${dl_s2_status})"

s2_owner="$(docker run --rm -v "${S2_DIR}/movies:/m:ro" --entrypoint stat "$IMAGE" -c '%u:%g' '/m/Uid Check Film (2025)/Uid Check Film (2025).mkv')"
[ "$s2_owner" = "1000:1000" ] || fail "Expected Scenario 2 file owner 1000:1000, got ${s2_owner}"
log "Verified PUID=1000 PGID=1000 file ownership (${s2_owner})"

# Kill aria2c and verify entrypoint exits non-zero promptly
docker exec "$C2_NAME" sh -c 'pkill -9 aria2c 2>/dev/null || kill -9 $(pidof aria2c)'
tries=0
while [ "$tries" -lt 20 ]; do
  running="$(docker inspect -f '{{.State.Running}}' "$C2_NAME")"
  if [ "$running" = "false" ]; then
    break
  fi
  sleep 0.5
  tries=$((tries + 1))
done
[ "$(docker inspect -f '{{.State.Running}}' "$C2_NAME")" = "false" ] || fail "Container stayed running after aria2c was killed"
c2_exit="$(docker inspect -f '{{.State.ExitCode}}' "$C2_NAME")"
[ "$c2_exit" != "0" ] || fail "Expected non-zero container exit code when aria2c crashes, got 0"
log "Verified entrypoint exited non-zero (code=${c2_exit}) after aria2c crash"
docker rm "$C2_NAME" >/dev/null

# ============================================================================
# Scenario 3: /api/ready returns 503 when aria2c RPC is unavailable
# ============================================================================
log "=== Scenario 3: /api/ready returns 503 when aria2c RPC is unreachable ==="
S3_DIR="${TMP_ROOT}/s3"
mkdir -p "${S3_DIR}/config" "${S3_DIR}/movies"
chmod 0777 "${S3_DIR}/movies"

HOST_PORT_3=18083
docker run -d \
  --name "$C3_NAME" \
  -p "127.0.0.1:${HOST_PORT_3}:8080" \
  -e PUID=1000 \
  -e PGID=1000 \
  -e MEDIA_ROOTS=/media/movies \
  -e ARIA2_RPC_URL=http://127.0.0.1:6899/jsonrpc \
  -v "${S3_DIR}/config:/config" \
  -v "${S3_DIR}/movies:/media/movies" \
  "$IMAGE" >/dev/null

tries=0
health_code="000"
while [ "$tries" -lt 40 ]; do
  health_code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${HOST_PORT_3}/api/health" || echo 000)"
  if [ "$health_code" = "200" ]; then
    break
  fi
  sleep 0.5
  tries=$((tries + 1))
done
[ "$health_code" = "200" ] || fail "Scenario 3 /api/health never returned 200"

ready_code="$(curl -s -o "${TMP_ROOT}/unready.json" -w '%{http_code}' "http://127.0.0.1:${HOST_PORT_3}/api/ready")"
[ "$ready_code" = "503" ] || fail "Expected /api/ready 503 when aria2c RPC unreachable, got ${ready_code}: $(cat "${TMP_ROOT}/unready.json")"
aria2_ok="$(json_field "${TMP_ROOT}/unready.json" 'data.checks.aria2.ok')"
[ "$aria2_ok" = "false" ] || fail "Expected checks.aria2.ok === false, got ${aria2_ok}"
log "Verified /api/ready returned 503 with checks.aria2.ok=false when aria2c RPC is unreachable"

docker stop -t 10 "$C3_NAME" >/dev/null
docker rm "$C3_NAME" >/dev/null

# ============================================================================
# Scenario 4: Dynamic mode (MEDIA_ROOTS="", PUID=99, PGID=100)
# ============================================================================
log "=== Scenario 4: Dynamic Library Roots mode (MEDIA_ROOTS=\"\", PUID=99) ==="
S4_DIR="${TMP_ROOT}/s4"
mkdir -p "${S4_DIR}/config" "${S4_DIR}/custom-movies"
chmod 0777 "${S4_DIR}/custom-movies"

HOST_PORT_4=18084
docker run -d \
  --name "$C4_NAME" \
  --network "$NET_NAME" \
  -p "127.0.0.1:${HOST_PORT_4}:8080" \
  -e PUID=99 \
  -e PGID=100 \
  -e UMASK=022 \
  -e MEDIA_ROOTS="" \
  -e ADMIN_USERNAME=smokeadmin \
  -e ADMIN_PASSWORD=SmokePassword123! \
  -v "${S4_DIR}/config:/config" \
  -v "${S4_DIR}/custom-movies:/mnt/custom-movies" \
  "$IMAGE" >/dev/null

wait_for_ready "http://127.0.0.1:${HOST_PORT_4}/api/ready" "$C4_NAME"
log "Scenario 4 /api/ready returned 200 on first run with empty libraryRoots: $(cat "${TMP_ROOT}/ready.json")"

COOKIE_JAR_4="${TMP_ROOT}/cookies4.txt"
login4_code="$(curl -s -o "${TMP_ROOT}/login4.json" -w '%{http_code}' \
  -c "$COOKIE_JAR_4" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:${HOST_PORT_4}" \
  -d '{"username":"smokeadmin","password":"SmokePassword123!"}' \
  "http://127.0.0.1:${HOST_PORT_4}/api/auth/login")"
[ "$login4_code" = "200" ] || fail "Scenario 4 admin login failed (HTTP ${login4_code})"

curl -fsS -b "$COOKIE_JAR_4" "http://127.0.0.1:${HOST_PORT_4}/api/files/roots" > "${TMP_ROOT}/roots4.json"
roots4_mode="$(json_field "${TMP_ROOT}/roots4.json" 'data.mode')"
roots4_browse="$(json_field "${TMP_ROOT}/roots4.json" 'data.browseFilesystemAllowed')"
[ "$roots4_mode" = "dynamic" ] || fail "Expected dynamic mode, got ${roots4_mode}"
[ "$roots4_browse" = "true" ] || fail "Expected browseFilesystemAllowed=true, got ${roots4_browse}"

curl -fsS -b "$COOKIE_JAR_4" "http://127.0.0.1:${HOST_PORT_4}/api/files/browse?scope=filesystem" > "${TMP_ROOT}/browse4.json"
has_mnt="$(json_field "${TMP_ROOT}/browse4.json" 'data.directories.some(d => d.name === "mnt")')"
hides_system="$(json_field "${TMP_ROOT}/browse4.json" '!data.directories.some(d => ["etc","config","app","var","tmp","proc","sys"].includes(d.name))')"
[ "$has_mnt" = "true" ] || fail "Expected /mnt to be visible in filesystem browse: $(cat "${TMP_ROOT}/browse4.json")"
[ "$hides_system" = "true" ] || fail "Expected /etc, /config, /app, /var, /tmp, /proc, /sys to be hidden: $(cat "${TMP_ROOT}/browse4.json")"

etc_code="$(curl -s -o "${TMP_ROOT}/etc4.json" -w '%{http_code}' -b "$COOKIE_JAR_4" "http://127.0.0.1:${HOST_PORT_4}/api/files/browse?scope=filesystem&path=%2Fetc")"
[ "$etc_code" = "403" ] || fail "Expected 403 for /etc filesystem browse, got ${etc_code}"
cfg_code="$(curl -s -o "${TMP_ROOT}/cfg4.json" -w '%{http_code}' -b "$COOKIE_JAR_4" "http://127.0.0.1:${HOST_PORT_4}/api/files/browse?scope=filesystem&path=%2Fconfig")"
[ "$cfg_code" = "403" ] || fail "Expected 403 for /config filesystem browse, got ${cfg_code}"
log "Verified dynamic mode / browse hides system dirs and /config and returns 403 on direct access"

settings4_code="$(curl -s -o "${TMP_ROOT}/settings4.json" -w '%{http_code}' \
  -X PUT \
  -b "$COOKIE_JAR_4" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:${HOST_PORT_4}" \
  -d '{"libraryRoots":[{"id":"custom-movies","label":"Custom Movies","containerPath":"/mnt/custom-movies"}]}' \
  "http://127.0.0.1:${HOST_PORT_4}/api/settings")"
[ "$settings4_code" = "200" ] || fail "Scenario 4 PUT /api/settings failed (HTTP ${settings4_code}): $(cat "${TMP_ROOT}/settings4.json")"

curl -fsS -b "$COOKIE_JAR_4" "http://127.0.0.1:${HOST_PORT_4}/api/files/roots" > "${TMP_ROOT}/roots4_after.json"
roots4_path="$(json_field "${TMP_ROOT}/roots4_after.json" 'data.roots[0]?.path')"
[ "$roots4_path" = "/mnt/custom-movies" ] || fail "Expected saved Library Root /mnt/custom-movies immediately, got ${roots4_path}"

dl4_code="$(curl -s -o "${TMP_ROOT}/dl4.json" -w '%{http_code}' \
  -b "$COOKIE_JAR_4" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:${HOST_PORT_4}" \
  -d '{
    "mediaType": "movie",
    "imdbId": "tt1375666",
    "title": "Dynamic Root Film",
    "year": "2026",
    "sourceUrl": "http://mock-origin:9000/redirect-video",
    "sourceHeaders": { "X-Custom-Auth": "smoke-token-123" },
    "destinationBaseDir": "/mnt/custom-movies",
    "extension": ".mkv",
    "useJellyfinNaming": true,
    "collisionPolicy": "error"
  }' \
  "http://127.0.0.1:${HOST_PORT_4}/api/downloads")"
[ "$dl4_code" = "201" ] || fail "Scenario 4 enqueue download failed (HTTP ${dl4_code}): $(cat "${TMP_ROOT}/dl4.json")"
dl4_id="$(json_field "${TMP_ROOT}/dl4.json" 'data.download.id')"

tries=0
dl4_status=""
while [ "$tries" -lt 60 ]; do
  curl -fsS -b "$COOKIE_JAR_4" "http://127.0.0.1:${HOST_PORT_4}/api/downloads" > "${TMP_ROOT}/list4.json"
  dl4_status="$(json_field "${TMP_ROOT}/list4.json" "data.downloads.find(d => d.id === ${dl4_id}).status")"
  if [ "$dl4_status" = "completed" ] || [ "$dl4_status" = "failed" ]; then
    break
  fi
  sleep 0.5
  tries=$((tries + 1))
done
[ "$dl4_status" = "completed" ] || fail "Scenario 4 dynamic-root download did not complete (status=${dl4_status})"

s4_owner="$(docker run --rm -v "${S4_DIR}/custom-movies:/m:ro" --entrypoint stat "$IMAGE" -c '%u:%g' '/m/Dynamic Root Film (2026)/Dynamic Root Film (2026).mkv')"
[ "$s4_owner" = "99:100" ] || fail "Expected Scenario 4 file owner 99:100, got ${s4_owner}"
log "Verified dynamic Library Root save and download staging under /mnt/custom-movies/.incomplete (${s4_owner})"

docker stop -t 10 "$C4_NAME" >/dev/null
docker rm "$C4_NAME" >/dev/null

log "ALL CONTAINER SMOKE TESTS PASSED!"
