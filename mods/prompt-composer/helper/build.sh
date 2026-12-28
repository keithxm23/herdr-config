#!/bin/sh
# Build VoiceInput.app from this folder into $1 (ad-hoc signed).
set -eu
src="$(cd "$(dirname "$0")" && pwd)"; app="$1/VoiceInput.app"
xcode-select -p >/dev/null 2>&1 || { echo "NO_CLT" >&2; exit 3; }
if [ -z "${SDKROOT:-}" ] && [ -d /Library/Developer/CommandLineTools/SDKs/MacOSX.sdk ]; then
  SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk
  export SDKROOT
fi
test ! -e "$app" || { echo "VoiceInput.app already exists" >&2; exit 1; }
tmp="$(mktemp -d "$1/.build-XXXXXXXX")"
cleanup() {
  rm -f "$tmp/Contents/MacOS/VoiceInput" "$tmp/Contents/Info.plist"
  rmdir "$tmp/Contents/MacOS" "$tmp/Contents" "$tmp" 2>/dev/null || true
}
trap cleanup EXIT
mkdir -p "$tmp/Contents/MacOS"
cp "$src/Info.plist" "$tmp/Contents/Info.plist"
swiftc -target "$(uname -m)-apple-macosx26.0" -O -swift-version 5 -o "$tmp/Contents/MacOS/VoiceInput" "$src/VoiceInput.swift" || {
  echo "swiftc failed. Command Line Tools older than macOS 26 lack SpeechAnalyzer: update them in System Settings > General > Software Update (or softwareupdate --list)." >&2
  exit 4
}
codesign --force --sign - --identifier local.herdr.prompt-composer "$tmp"
mv "$tmp" "$app"
