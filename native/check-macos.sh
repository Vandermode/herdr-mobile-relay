#!/bin/bash
# Exercise the release mod in the upstream Apple Silicon Herdr desktop app
# under a blank local profile. No production workspace or device key is needed.
set -euo pipefail
lab="$(mktemp -d)"
export HERDR_APP_HOME="$lab/profile" HC_HOME="$lab/core" PATH="$lab/bin:$PATH"
mkdir -p "$HERDR_APP_HOME/mods" "$HC_HOME" "$lab/bin" "$lab/app" "$lab/hc"
unzip -q "$1" -d "$HERDR_APP_HOME/mods"
download() {
  curl -A 'curl/8.10' --fail --silent --show-error --location --retry 2 "$1" -o "$lab/$2.tgz"
  echo "$3  $lab/$2.tgz" | shasum -a 256 -c -
  tar -xzf "$lab/$2.tgz" -C "$lab/$2"
}
download https://releases.herdr.dev/app/0.1.20/herdr-app-macos-aarch64.tar.gz app 1b674decb1bd4b755f9edb946306ea1ea2e5cb8594ffecc1fe9f1b84073e7cfb
download https://releases.herdr.dev/core/0.1.23/herdr-core-macos-aarch64.tar.gz hc 42627cb9328d181b80aaa82f64e4f404fd7df12f9f8c723269d7208d5ea76d09
app="$(find "$lab/app" -type f -name herdr-app -perm -100 | head -1)"
core="$(find "$lab/hc" -type f -name herdr-core -perm -100 | head -1)"
test -x "$app" && test -x "$core"
ln -s "$core" "$lab/bin/herdr-core"
ln -s "$core" "$lab/bin/hc"
"$app" check "$HERDR_APP_HOME/mods/remote-control"
"$app" >"$lab/desktop.log" 2>&1 &
desktop=$!
trap 'kill "$desktop" 2>/dev/null || true' EXIT
for ((i=0;i<45;i++)); do
  if "$app" status >"$lab/status.json" 2>/dev/null; then break; fi
  sleep 1
done
"$app" do mod.open --name remote-control
cat >"$lab/verify.swift" <<'SWIFT'
import Foundation
import Vision
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
let handler = VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1]))
try handler.perform([request])
let words = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator:" ").lowercased()
exit(words.contains("remote control") && words.contains("not paired") && words.contains("pair from clipboard") ? 0 : 1)
SWIFT
swiftc "$lab/verify.swift" -o "$lab/verify"
for ((i=0;i<12;i++)); do
  if "$app" shot "$lab/window.png" >/dev/null && "$lab/verify" "$lab/window.png"; then
    echo "Verified native Herdr rendered the authenticated companion's unpaired state."
    exit 0
  fi
  sleep 1
done
echo "Herdr did not render the expected native companion state." >&2
exit 1
