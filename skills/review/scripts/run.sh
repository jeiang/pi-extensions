#!/usr/bin/env bash
# Runs a review script with bun, from the devshell or nixpkgs when the devshell lacks it.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
script=${1:?usage: run.sh <script> [args...]}
shift
resolved="$here/$script"
[ -f "$resolved" ] || resolved="$here/../$script"
if command -v bun >/dev/null 2>&1; then
  exec bun "$resolved" "$@"
fi
exec nix shell nixpkgs#bun -c bun "$resolved" "$@"
