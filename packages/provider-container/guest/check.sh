# Whether runs can work in an image: Node, and with it the runner, has to start,
# and git has to be there. Prints one line for the provider (images.ts), and
# before it one for each repository that the image has ready for new clones, or
# has where no session sees it.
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
for folder in "$APEX_TEST_ROOT"/opt/apex-workspace/*/; do
  if [ -d "$folder" ]; then
    name=${folder%/}
    if [ -f "$folder.git/index" ]; then echo "apex-prepared ready ${name##*/}"; else echo "apex-prepared no-git ${name##*/}"; fi
  fi
done
for folder in "$APEX_TEST_ROOT"/workspace/*/; do
  if [ -d "$folder.git" ]; then name=${folder%/}; echo "apex-prepared hidden ${name##*/}"; fi
done
echo "apex-check ok $said"
