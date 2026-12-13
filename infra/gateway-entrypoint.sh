#!/bin/sh
set -eu
resolver=$(awk '$1 == "nameserver" {print $2; exit}' /etc/resolv.conf)
case "$resolver" in
  ''|*[!0-9a-fA-F:.]*) echo "No valid container DNS resolver" >&2; exit 1 ;;
esac
case "$resolver" in *:*) resolver="[$resolver]" ;; esac
sed "s|@RESOLVER@|$resolver|g" /etc/nginx/orilla.conf > /tmp/nginx.conf
exec nginx -c /tmp/nginx.conf -g 'daemon off;'
