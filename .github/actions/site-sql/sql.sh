#!/usr/bin/env bash
# The commands of the site-sql action: start makes both servers in the background, wait ends when they answer, look says
# why SQL Server did not start or that its data had no room left, and stop gives back the memory they hold.
set -euo pipefail

folder=${RUNNER_TEMP:?}/site-sql
servers_log=$folder/servers.log
status=$folder/status

# Calls "$@" up to 30 times, two seconds apart, until it answers.
answers() {
  for attempt in $(seq 1 30); do
    if "$@"; then
      return 0
    fi
    if [ "$attempt" -lt 30 ]; then
      sleep 2
    fi
  done
  return 1
}

sql_login() {
  docker exec --env SQLCMDPASSWORD accounts-sql \
    /opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -C -b -l 2 -t 2 -Q 'SELECT 1' > /dev/null 2>&1
}

# SQL Server keeps its data in memory, where its tests end sooner than on the disk of a runner. It takes 80% of a machine's
# memory unless told otherwise, so its limit and that of its data leave room for the tests and Azurite on 8 GB.
start_sql() {
  # Pin the stored OCI manifest because MCR's converted Docker v2 digest cannot be pulled by digest.
  docker run -d --name accounts-sql -p 127.0.0.1:1433:1433 \
    --tmpfs /var/opt/mssql/data:uid=10001,gid=0,mode=0770,size=3g --env MSSQL_MEMORY_LIMIT_MB=2560 \
    --env ACCEPT_EULA=Y --env MSSQL_SA_PASSWORD \
    mcr.microsoft.com/mssql/server@sha256:11927f5edc5122658e90b3a80ee36e8aef779310bf771415c1d89271859c73fd || return 1 # 2022-CU27-GDR2-ubuntu-22.04
  if ! answers sql_login; then
    echo 'SQL Server did not become ready after 30 login attempts.' >&2
    return 1
  fi
}

# Any HTTP status means the blob endpoint answers. curl prints 000 when nothing answers.
blob_answers() {
  code="$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:10000/devstoreaccount1 || true)"
  [ "$code" != 000 ]
}

start_azurite() {
  # MCR stores this image as a Docker v2 manifest list, and that served digest pulls by digest.
  azurite_image=mcr.microsoft.com/azure-storage/azurite@sha256:830430c1da1a2d537e08f3e6764dd1f5ae00cf0346bcaf625b968ec3f0971fd5 # 3.37.0
  # The storage SDK can send a newer API version than the emulator knows, so the version check is off.
  docker run -d --name media-blob -p 127.0.0.1:10000:10000 "$azurite_image" \
    azurite-blob --blobHost 0.0.0.0 --blobPort 10000 --skipApiVersionCheck || return 1
  if ! answers blob_answers; then
    echo 'Azurite did not answer on 127.0.0.1:10000 after 30 attempts.' >&2
    return 1
  fi
}

servers() {
  start_sql & sql=$!
  start_azurite & azurite=$!
  code=0
  wait "$sql" || code=1
  wait "$azurite" || code=1
  # The new name comes last, so a reader never sees half a status.
  echo "$code" > "$status.new"
  mv "$status.new" "$status"
}

start() {
  mkdir -p "$folder"
  chmod 0700 "$folder"
  rm -f "$status"
  password="Sql1!$(openssl rand -hex 24)"
  echo "::add-mask::$password"
  # The server listens on this machine alone, and encrypting the loopback doubles the time of a round trip.
  (umask 077 && printf 'Server=127.0.0.1,1433;User Id=sa;Password=%s;Encrypt=false;TrustServerCertificate=true\n' "$password" > "$folder/connection")
  MSSQL_SA_PASSWORD="$password" SQLCMDPASSWORD="$password" nohup bash "$0" servers > "$servers_log" 2>&1 < /dev/null &
}

wait_for_servers() {
  [ -d "$folder" ] || { echo '::error::The site-sql action has not run in this job.' >&2; exit 1; }
  waited=0
  # Pulling the images comes on top of the time that both have to answer.
  while [ ! -f "$status" ] && [ "$waited" -lt 240 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if [ ! -f "$status" ] || [ "$(cat "$status")" != 0 ]; then
    cat "$servers_log" >&2
    echo "SQL Server and Azurite were not both ready after waiting $waited s." >&2
    exit 1
  fi
  echo "Waited $waited s for SQL Server and Azurite."
}

look() {
  docker inspect --format 'SQL Server is {{.State.Status}}, killed for memory: {{.State.OOMKilled}}' accounts-sql || true
  docker exec accounts-sql df -m /var/opt/mssql/data || true
  docker logs --tail 30 accounts-sql 2>&1 || true
  if docker logs accounts-sql 2>&1 | grep -E 'Error: (1101|1105|5149|9002),|operating system error 112|not enough space'; then
    echo '::error::SQL Server ran out of room for its data, which lies in memory with a fixed size. Raise size= of its --tmpfs in the site-sql action.'
  fi
}

stop() {
  docker rm --force --volumes accounts-sql media-blob
}

case "${1:-}" in
  start) start ;;
  servers) servers ;;
  wait) wait_for_servers ;;
  look) look ;;
  stop) stop ;;
  *) echo 'Usage: sql.sh start | wait | look | stop' >&2; exit 2 ;;
esac
