#!/usr/bin/env bash
# Runs a review script with bun, from the devshell or nixpkgs when the devshell lacks it.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
script=${1:?usage: run.sh <script> [args...]}
shift
if command -v bun >/dev/null 2>&1; then
  exec bun "$here/$script" "$@"
fi
exec nix shell nixpkgs#bun -c bun "$here/$script" "$@"
