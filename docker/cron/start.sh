#!/bin/sh
# Writes the cron secret to a file only root can read, loads the schedule, and runs crond in the foreground.
set -eu
umask 077
printf '%s' "$CRON_SECRET" > /run/cron-secret
crontab /etc/openreply-cron/crontab
exec crond -f -l 8
