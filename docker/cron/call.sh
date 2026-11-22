#!/bin/sh
# Calls one cron route on the web service over the internal network and writes one line to the container log.
route="$1"
if out=$(wget -q -T 300 -O - --header "Authorization: Bearer $(cat /run/cron-secret)" "http://web:3000/api/cron/$route" 2>&1); then
  status=ok
else
  status=failed
fi
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $route $status $out" > /proc/1/fd/1
