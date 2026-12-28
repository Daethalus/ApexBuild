#!/bin/sh
# Prints this installation's id, which is on every container and volume its
# workers make (docs/deploy.md, "Uninstall").
set -eu
[ "$(id -u)" != 0 ] || exec sh /app/as-node.sh sh "$0"
exec node --no-warnings -e '
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(process.argv[1], { readOnly: true });
  console.log(database.prepare("SELECT install_id FROM installation").get().install_id);
' "${APEX_DATA_DIR:-/data}/apex.db"
