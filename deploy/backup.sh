#!/bin/sh
# Writes a backup of the data directory to stdout, as a tar archive, while the
# server runs (docs/deploy.md):
#
#   docker compose exec -T server sh /app/backup.sh > apexbuild.tar
#
# SQLite makes the copy of the database: recent changes are in a second file,
# apex.db-wal, so copying apex.db alone would lose them. The runs' working
# directories (sandboxes/) are left out.
set -eu
# `exec` comes as root, who may not read the data without more capabilities.
[ "$(id -u)" != 0 ] || exec sh /app/as-node.sh sh "$0"
umask 077
data=${APEX_DATA_DIR:-/data}
# In the data directory, which agents can't read.
copy=$(mktemp -d "$data/.backup-XXXXXX")
trap 'rm -rf "$copy"' EXIT
trap 'exit 1' HUP INT TERM
node --no-warnings -e '
  const { DatabaseSync } = require("node:sqlite");
  const [from, to] = process.argv.slice(1);
  const database = new DatabaseSync(from, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 10000");
  database.prepare("VACUUM INTO ?").run(to);
' "$data/apex.db" "$copy/apex.db"
# A server given APEX_SECRETS_KEY has no key file, and a new one no files yet.
set --
[ ! -e "$data/secrets.key" ] || set -- "$@" secrets.key
[ ! -e "$data/files" ] || set -- "$@" files
tar -cf - -C "$copy" apex.db -C "$data" "$@"
