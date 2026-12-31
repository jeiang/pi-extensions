#!/bin/sh
# Shows a command, runs it once the user presses Return, and reports to the pi that opened the pane: handoff.sh <events> <why> <command>
events=$1 why=$2 command=$3

# Rex marks the tab with this state (OSC 7501).
status() {
	printf '\033]7501;state=%s:kind=permission:app=pi:msg=%s\033\\' "$1" "$(printf %s "$why" | base64 | tr -d '\n')"
}
event() {
	printf '%s\n' "$1" >>"$events"
}

printf '%s\n\n  $ %s\n\nin %s\n\n' "$why" "$command" "$PWD"
printf 'Return runs it. Ctrl-C closes this without running it. '
status blocked
trap 'exit 130' INT
IFS= read -r _ || exit 130
# Whoever makes this directory decides: this Return, or pi withdrawing the command.
mkdir "$events.claim" 2>/dev/null || exit 130

# Ctrl-C now goes to the command; this script outlives it to report the exit code.
trap : INT
event '{"type":"started"}'
status working
printf '\n'
bash -c "$command"
code=$?
event "{\"type\":\"ran\",\"code\":$code}"
if [ "$code" -eq 0 ]; then status "done"; else status "error"; fi
printf '\nExit %d. Return closes this pane. ' "$code"
IFS= read -r _
