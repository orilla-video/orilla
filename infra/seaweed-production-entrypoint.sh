#!/bin/sh
set -eu
umask 077
# Native metrics remain disabled unless the optional observation overlay opts in.
case "${STORAGE_METRICS_ENABLED:-0}" in
  0) ;;
  1) set -- "$@" -metricsPort=9324 -metricsIp=0.0.0.0 ;;
  *) echo 'Invalid storage metrics setting.' >&2; exit 1 ;;
esac
# Let native SeaweedFS enforce its disk floor; no custom polling or storage scan.
# An unset value preserves the upstream default. Production Compose supplies 5.
case "${STORAGE_MIN_FREE_PERCENT:-}" in
  '') ;;
  [0-9]|[1-9][0-9]|100) set -- "$@" "-volume.minFreeSpace=$STORAGE_MIN_FREE_PERCENT" ;;
  *) echo 'Invalid storage free-space floor.' >&2; exit 1 ;;
esac
# The generated credentials use a restricted alphabet so JSON needs no escaping.
case "${S3_ACCESS_KEY:-}" in ''|*[!a-zA-Z0-9_-]*) echo 'Invalid S3 access key.' >&2; exit 1;; esac
case "${S3_SECRET_KEY:-}" in ''|*[!a-zA-Z0-9_-]*) echo 'Invalid S3 secret key.' >&2; exit 1;; esac
if [ "${#S3_ACCESS_KEY}" -lt 16 ] || [ "${#S3_SECRET_KEY}" -lt 24 ]; then
  echo 'S3 credentials are too short.' >&2
  exit 1
fi
printf '{"identities":[{"name":"orilla-service","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List","Tagging"]}]}\n' "$S3_ACCESS_KEY" "$S3_SECRET_KEY" > /tmp/video-s3.json
unset S3_ACCESS_KEY S3_SECRET_KEY
exec /entrypoint.sh "$@"
