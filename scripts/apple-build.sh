#!/bin/sh
# Apple builds of every worktree, including direct harness and ship runs, share the slots of the
# apple-build lane (host-lock.mjs). Four jobs each, because several builds can run at once.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
if [ "$1" = swift-test ]; then
  shift
  set -- swift test --jobs 4 "$@"
else
  set -- xcodebuild -jobs 4 "$@"
fi
exec node "$here/host-lock.mjs" apple-build -- "$@"
