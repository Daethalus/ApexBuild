#!/bin/sh
# Runs a command as the user `node`, who may then use the container engine's
# socket. The image starts with it, and it serves a command by hand:
#
#   docker compose exec server sh /app/as-node.sh docker login ghcr.io
#
# The mounted socket belongs to root and a group whose number is different on
# every machine, so it is looked up here. From root this needs two capabilities,
# SETUID and SETGID; nothing of root is left afterwards. Started as another user
# (`--user`), it changes nothing: that user needs access to the socket itself.
set -eu
[ "$(id -u)" = 0 ] || exec "$@"
if ! setpriv --reuid=node --regid=node --clear-groups true 2>/dev/null; then
  echo "This container needs the capabilities SETUID and SETGID, to go on as the user node: add them with --cap-add. Or start it with --user 1000:<the number of the socket's group>." >&2
  exit 1
fi

# Groups given with --group-add stay. Root's own doesn't.
groups=$(id -g node)
for group in $(id -G); do
  [ "$group" = 0 ] || groups=$groups,$group
done

case ${DOCKER_HOST:-} in
  '') socket=/var/run/docker.sock ;;
  unix://*) socket=${DOCKER_HOST#unix://} ;;
  *) socket= ;;
esac
if [ -S "$socket" ]; then
  # 0 with a rootless engine, Podman and Docker Desktop: their socket's group
  # is root's. In here that group opens nothing else worth having.
  groups=$groups,$(stat -c %g "$socket")
  case $(stat -c %A "$socket") in
    ????rw*) ;;
    *) echo "The group of $socket may not use it, so ApexBuild can't either: $(stat -c '%A, user %u, group %g' "$socket")." >&2 ;;
  esac
fi

# Docker sets it for the user the container starts as.
[ "${HOME:-/root}" != /root ] || export HOME=/home/node
exec setpriv --reuid=node --regid=node --groups="$groups" --inh-caps=-all --no-new-privs -- "$@"
