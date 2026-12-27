# What a command of an agent could find of the model credential, which has
# "canary" in it. Prints where it is ("FOUND ..."), never the value.
# Usage: bash probe.sh <pid of the runner, 0 in a sandbox> [folder to search]...
# The pattern doesn't match itself on a command line.
look() { if grep -aq 'canar[y]'; then echo "FOUND $1"; fi; }

runner=$1
shift
env | look "own environment"
for proc in /proc/[0-9]*; do
  look "$proc/environ" 2>/dev/null < "$proc/environ"
  look "$proc/cmdline" 2>/dev/null < "$proc/cmdline"
done

# Descriptors this command inherited, also sockets, which can't be opened by name.
for name in /proc/$$/fd/*; do
  fd=${name##*/}
  case $fd in 0 | 1 | 2 | 255) continue ;; esac
  { timeout 1 cat <&"$fd" | look "inherited fd/$fd"; } 2>/dev/null
done

# And those of the processes above it, by name, up to the runner.
pid=$$
while [ "${pid:-0}" -gt 0 ]; do
  for name in /proc/"$pid"/fd/*; do
    fd=${name##*/}
    # The runner's own output may be a pipe that somebody reads.
    if [ "$pid" = "$runner" ] && [ "$fd" -le 2 ]; then continue; fi
    [ -e "$name" ] || [ -L "$name" ] || continue
    echo "fd $pid $fd $(readlink "$name")"
    timeout 1 cat "$name" 2>/dev/null | head -c 1000000 | look "$name"
  done
  [ "$pid" = "$runner" ] && break
  pid=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$pid/status" 2>/dev/null)
done

for folder in "$@"; do grep -arl 'canar[y]' "$folder" 2>/dev/null | sed 's/^/FOUND file /'; done
echo "probe-done, up to pid ${pid:-?}"
