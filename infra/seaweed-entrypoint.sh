#!/bin/sh
set -eu
# The upstream entrypoint drops to uid 1000; keep host credentials mode 0600.
cp /run/private/s3.json /tmp/video-s3.json
chown seaweed:seaweed /tmp/video-s3.json
chmod 600 /tmp/video-s3.json
exec /entrypoint.sh "$@"
