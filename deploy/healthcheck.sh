#!/bin/sh
# The image's health check. A worker serves nothing, so for it running is enough.
case "$(tr '\0' ' ' </proc/1/cmdline)" in
  *"index.js worker"*) exit 0 ;;
esac
exec curl -fsS -o /dev/null --max-time 4 "http://127.0.0.1:${APEX_PORT:-3000}/api/health"
