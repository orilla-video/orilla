# Sourced by the locked local launcher. Subshells keep recovery traps and
# temporary variables separate from the launcher's lock and normal startup.
recovery_paths() {
  [ "$#" -eq 2 ] || die "Specify separate absolute data and key directory paths."
  for rec_path in "$@"; do
    case "$rec_path" in
      */|*/.|*/..) die "Use directory names without trailing slashes." ;;
      /*) ;;
      *) die "Use absolute backup paths." ;;
    esac
    rec_parent=$(cd -P "$(dirname "$rec_path")" && pwd -P) || die "Create the parent directories first."
    case "$rec_parent/" in
      "$(pwd -P)/"*) die "Store backup data and keys outside the checkout." ;;
    esac
  done
  [ "$1" != "$2" ] || die "Data and keys need separate directories."
  rec_data=$1
  rec_keys=$2
}

recovery_private() {
  [ -n "$(find "$1" -prune -type "$2" -user "$(id -u)" -perm "$3" -print 2>/dev/null)" ] ||
    die "Missing or unsafe recovery material. Require owned directories (0700) and regular files (0600)."
}

# Use a fixed list and hash stdin. Never use names or commands from a manifest.
recovery_manifest() {
  for rec_file in postgres.tar objects.tar versions; do
    recovery_private "$rec_data/$rec_file" f 600
    rec_digest=$(openssl dgst -sha256 <"$rec_data/$rec_file") || die "Failed to read data."
    printf '%s  %s\n' "${rec_digest##* }" "$rec_file"
  done
  for rec_file in compose.env credentials.json deployment.json s3.json; do
    recovery_private "$rec_keys/$rec_file" f 600
    rec_digest=$(openssl dgst -sha256 <"$rec_keys/$rec_file") || die "Failed to read keys."
    printf '%s  keys/%s\n' "${rec_digest##* }" "$rec_file"
  done
}

recovery_storage() {
  rec_pg=$(container_id postgres)
  rec_weed=$(container_id seaweedfs)
  [ -n "$rec_pg" ] && [ -n "$rec_weed" ] || die "Missing storage containers."
  rec_postgres_volume=${project}_postgres-data
  rec_objects_volume=${project}_objects
  [ "$(engine inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' "$rec_pg")" = "$rec_postgres_volume" ] &&
    [ "$(engine inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$rec_weed")" = "$rec_objects_volume" ] ||
    die "Unexpected storage mounts. Check the Compose project."
  rec_image=$(engine inspect --format '{{.Image}}' "$rec_pg")
  [ -n "$rec_image" ] || die "PostgreSQL image missing."
}

# No bind mounts, network, application configuration or host tar. Only the
# expected named volume is attached to the pinned PostgreSQL helper image.
recovery_volume() {
  rec_users=$(engine ps -q --filter "volume=$1") || die "Cannot establish volume state."
  [ -z "$rec_users" ] || die "Volume still in use. Refusing to copy it."
  engine run --rm -i --network none --read-only --security-opt no-new-privileges \
    --user 0:0 -v "$1:/snapshot:$2" --entrypoint /bin/sh "$rec_image" -ec "$3"
}

recovery_resume() {
  rec_status=$?
  trap - EXIT
  trap '' INT HUP TERM
  echo "Resuming the original containers and checking readiness."
  # Use the very same IDs. Running init here could migrate a source database.
  for rec_id in "$rec_pg" "$rec_weed" "$rec_api" "$rec_worker" "$rec_webhooks" "$rec_gateway"; do
    engine start "$rec_id" >/dev/null || rec_status=1
  done
  wait_ready
  [ "$rec_status" = 0 ] || die "Backup failed. Check ./orilla status and discard this incomplete pair."
}

recovery_cold_copy() (
  trap recovery_resume EXIT
  trap 'exit 1' HUP INT TERM
  echo "Pausing gateway, writers and storage for the cold copy."
  engine stop -t 60 "$rec_gateway" >/dev/null
  engine stop -t 60 "$rec_api" "$rec_worker" "$rec_webhooks" >/dev/null
  engine stop -t 120 "$rec_pg" "$rec_weed" >/dev/null
  for rec_id in "$rec_pg" "$rec_weed" "$rec_api" "$rec_worker" "$rec_webhooks" "$rec_gateway"; do
    [ "$(engine inspect --format '{{.State.Status}}' "$rec_id")" = exited ] ||
      die "A service did not stop."
  done
  [ "$(engine inspect --format '{{.State.ExitCode}}' "$rec_pg")" = 0 ] ||
    die "PostgreSQL did not shut down cleanly."
  [ "$(engine inspect --format '{{.State.ExitCode}}' "$rec_weed")" = 0 ] ||
    die "Object storage did not shut down cleanly."
  rec_tar='
    cd /snapshot
    test -n "$(find . -type f -print -quit)"
    test -z "$(find . -type l -print -quit)"
    exec tar --numeric-owner --one-file-system --sparse -cpf - .
  '
  recovery_volume "$rec_postgres_volume" ro '
    test ! -e /snapshot/postmaster.pid
    LC_ALL=C pg_controldata /snapshot | grep -Eq "^Database cluster state: +shut down$"
  '"$rec_tar" </dev/null >"$rec_data/postgres.tar"
  recovery_volume "$rec_objects_volume" ro "$rec_tar" </dev/null >"$rec_data/objects.tar"
)

recovery_backup() (
  umask 077
  recovery_paths "$@"
  wait_ready
  recovery_storage
  rec_api=$(container_id api)
  rec_worker=$(container_id worker)
  rec_webhooks=$(container_id webhooks)
  rec_gateway=$(container_id gateway)
  for rec_dir in "$rec_data" "$rec_keys"; do
    [ ! -e "$rec_dir" ] && [ ! -L "$rec_dir" ] || die "Use new backup directories."
  done
  mkdir -m 700 "$rec_data" "$rec_keys" || die "Use new, writable backup directories."
  for rec_file in compose.env deployment.json credentials.json s3.json; do
    cp "$state/$rec_file" "$rec_keys/$rec_file"
    chmod 600 "$rec_keys/$rec_file"
  done
  {
    echo "orilla-cold-v1"
    date -u +%Y-%m-%dT%H:%M:%SZ
    printf 'postgres=%s\n' "${rec_image#sha256:}"
    engine inspect --format 'storage={{.Image}}' "$rec_weed"
    engine inspect --format 'core={{.Image}}' "$rec_api"
    engine exec "$rec_api" node -e 'console.log("source=" + process.env.ORILLA_SOURCE_COMMIT)'
  } >"$rec_data/versions"
  recovery_cold_copy
  # Finish checksums after resuming. A failed pair has no completion marker.
  recovery_manifest >"$rec_keys/SHA256SUMS.partial"
  mv "$rec_keys/SHA256SUMS.partial" "$rec_keys/SHA256SUMS"
  echo "Cold backup complete. Keep the keys and data private and separate."
)

recovery_restore() (
  umask 077
  [ ! -e "$state" ] && [ ! -L "$state" ] || die "Restore requires a fresh checkout without installation state."
  recovery_paths "$@"
  recovery_private "$rec_data" d 700
  recovery_private "$rec_keys" d 700
  recovery_private "$rec_keys/SHA256SUMS" f 600
  rec_manifest=$(recovery_manifest) || die "Incomplete recovery material."
  [ "$rec_manifest" = "$(cat "$rec_keys/SHA256SUMS")" ] || die "Recovery checksum mismatch."
  [ "$(head -n 1 "$rec_data/versions")" = orilla-cold-v1 ] || die "Unknown backup version."

  echo "Restore stage: configure"
  configure
  : >"$state/restore-pending"
  : >"$state/isolated"
  ensure_new
  # Keep fresh project and loopback origins. Restore the original credential
  # material without sourcing an env file or passing secrets to subprocesses.
  awk -F= '
    FNR == NR {
      if ($1 ~ /^(POSTGRES_PASSWORD|S3_ACCESS_KEY|S3_SECRET_KEY|SIGNING_SECRET|MFA_ENCRYPTION_KEY|NOTIFICATION_ENCRYPTION_KEY|BOOTSTRAP_[A-Z_]+)$/) {
        if ($1 in saved || NF != 2 || $2 !~ /^[A-Za-z0-9_@.+-]+$/) exit 1
        saved[$1]=$0
      }
      next
    }
    $1 in saved {print saved[$1]; delete saved[$1]; next}
    # A previous version may have left these optional features unconfigured.
    /^(MFA_ENCRYPTION_KEY|NOTIFICATION_ENCRYPTION_KEY)=/ {next}
    /^(POSTGRES_PASSWORD|S3_ACCESS_KEY|S3_SECRET_KEY|SIGNING_SECRET|MFA_ENCRYPTION_KEY|NOTIFICATION_ENCRYPTION_KEY|BOOTSTRAP_[A-Z_]+)=/ {exit 1}
    {print}
    END {for (key in saved) exit 1}
  ' "$rec_keys/compose.env" "$state/compose.env" >"$state/recovered.env" ||
    die "Backup configuration is incompatible with this version."
  mv "$state/recovered.env" "$state/compose.env"
  cp "$rec_keys/credentials.json" "$rec_keys/s3.json" "$state/"
  seal_config
  echo "Restore stage: build"
  build_images
  echo "Restore stage: create volumes"
  compose up --no-start --no-build postgres seaweedfs
  echo "Restore stage: verify mounts"
  recovery_storage
  grep -Fxq "postgres=${rec_image#sha256:}" "$rec_data/versions" ||
    die "Restore using the original PostgreSQL image and architecture."
  rec_unpack='
    cd /snapshot
    contents=$(find . -mindepth 1 -print -quit)
    test -z "$contents" || { echo "Restore volume is not empty." >&2; exit 1; }
    tar --numeric-owner --same-owner -xpf -
    test -n "$(find . -type f -print -quit)"
  '
  echo "Restore stage: unpack database"
  recovery_volume "$rec_postgres_volume" rw "$rec_unpack" <"$rec_data/postgres.tar"
  echo "Restore stage: unpack objects"
  recovery_volume "$rec_objects_volume" rw "$rec_unpack" <"$rec_data/objects.tar"
  echo "Restore stage: start services"
  up
  rm "$state/restore-pending"
  echo "Temporary recovery stack ready on an internal network."
)
