#!/bin/sh
# Install this Herdr configuration into ~/.config/herdr-app (or $HERDR_APP_HOME).
# Existing files that differ are backed up to <name>.bak-<timestamp> first.
# Runtime state (shared.json, data/, installed.json, ...) is never touched.
# Usage: ./install.sh [--link]   (--link links settings, keys, layouts and themes only)
set -eu

src="$(cd "$(dirname "$0")" && pwd)"
dest="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
mode=copy
[ "${1:-}" = "--link" ] && mode=link
stamp="$(date +%Y%m%d-%H%M%S)"

mkdir -p "$dest/layouts" "$dest/themes" "$dest/mods"

put() { # put <relative path>
  rel="$1"; from="$src/$rel"; to="$dest/$rel"
  mkdir -p "$(dirname "$to")"
  if [ "${2:-$mode}" = link ]; then
    if [ -L "$to" ] && [ "$(readlink "$to")" = "$from" ]; then return; fi
    if [ -e "$to" ] || [ -L "$to" ]; then mv "$to" "$to.bak-$stamp"; fi
    ln -s "$from" "$to"
  else
    # Replace old installer links atomically without writing through to the checkout.
    if [ -L "$to" ] && [ "$(readlink "$to")" = "$from" ]; then
      tmp="$(mktemp "$to.XXXXXX")"
      cp -p "$from" "$tmp"
      mv -f "$tmp" "$to"
      return
    fi
    if [ -L "$to" ]; then mv "$to" "$to.bak-$stamp"; fi
    if [ -e "$to" ] && ! cmp -s "$from" "$to"; then cp -p "$to" "$to.bak-$stamp"; fi
    cp -p "$from" "$to"
  fi
}

for f in settings.json keys.json; do put "$f"; done
for f in layouts/*.json themes/*.json; do put "$f"; done
# Herdr rejects module imports that resolve outside the installed mod directory.
(cd "$src" && find mods -type f ! -name .DS_Store) | while read -r f; do put "$f" copy; done

echo "Installed into $dest ($mode)."
echo "Restart Herdr, then switch layout with cmd-shift-l -> herdr-powertools."
echo "Voice dictation: VoiceInput.app is built on first use (see README)."
