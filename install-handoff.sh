#!/bin/sh
set -eu
src="$(cd "$(dirname "$0")" && pwd)/skills"
for provider in codex claude copilot; do
  dir="$HOME/.$provider/skills"
  for skill in agent-handoff delegate-and-review; do
    target="$dir/$skill"
    mkdir -p "$dir"
    if [ -e "$target" ] || [ -L "$target" ]; then
      if [ "$(readlink "$target" || true)" = "$src/$skill" ]; then continue; fi
      echo "Existing skill left unchanged at $target" >&2
      exit 1
    fi
    ln -s "$src/$skill" "$target"
    echo "Linked $target"
  done
done
