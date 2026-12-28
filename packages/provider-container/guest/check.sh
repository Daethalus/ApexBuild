# Whether runs can work in an image: Node, and with it the runner, has to start,
# and git has to be there. Prints one line for the provider (images.ts).
node="$APEX_TEST_ROOT/opt/apex/current/node/bin/node"
if ! said=$("$node" --version 2>&1); then
  for file in /lib/ld-musl-*; do
    if [ -e "$file" ]; then echo "apex-check musl"; exit 0; fi
  done
  echo "apex-check node" $said
  exit 0
fi
if ! said=$(git --version 2>&1); then
  echo "apex-check no-git"
  exit 0
fi
echo "apex-check ok $said"
