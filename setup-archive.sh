#!/bin/sh
set -eu

rows="$(herdr-app ls)"
archive="$(printf '%s' "$rows" | python3 -c '
import json, sys
doc = json.load(sys.stdin)
for space in doc.get("spaces", []):
    if space.get("name") == "Archive":
        print(space["id"])
        break
')"

if [ -z "$archive" ]; then
  created="$(herdr-app do space.new '{"name":"Archive","focus":false}')"
  archive="$(printf '%s' "$created" | python3 -c 'import json,sys; print(json.load(sys.stdin)["space"])')"
  tab="$(printf '%s' "$created" | python3 -c 'import json,sys; print(json.load(sys.stdin)["tab"])')"
  herdr-app do tab.new "$(python3 -c 'import json,sys; print(json.dumps({"space":sys.argv[1],"name":"Sessions","mod":"session-archive","focus":False}))' "$archive")"
  herdr-app do tab.close "$(python3 -c 'import json,sys; print(json.dumps({"id":sys.argv[1]}))' "$tab")"
  printf 'Created Archive space %s\n' "$archive"
else
  printf 'Archive space already exists: %s\n' "$archive"
fi
