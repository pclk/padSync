#!/bin/sh
# One Apple build per Mac user across worktrees, including direct harness and ship runs.
# Keep the inode stable for queued callers. The kernel releases the lock on exit.
set -eu
mkdir -p "$HOME/.padsync"
if [ "$1" = swift-test ]; then
  shift
  set -- swift test --jobs 4 "$@"
else
  set -- xcodebuild -jobs 4 "$@"
fi
exec /usr/bin/lockf -k "$HOME/.padsync/apple-build.lock" "$@"
