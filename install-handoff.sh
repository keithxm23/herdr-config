#!/bin/sh
set -eu
src="$(cd "$(dirname "$0")" && pwd)/skills/agent-handoff"
for provider in codex claude copilot; do
  dir="$HOME/.$provider/skills"
  target="$dir/agent-handoff"
  mkdir -p "$dir"
  if [ -e "$target" ] || [ -L "$target" ]; then
    if [ "$(readlink "$target" || true)" = "$src" ]; then continue; fi
    echo "Existing skill left unchanged at $target" >&2
    exit 1
  fi
  ln -s "$src" "$target"
  echo "Linked $target"
done
