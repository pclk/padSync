#!/bin/sh
# Apple builds of every worktree, including direct harness and ship runs, share the slots of the
# apple-build lane (host-lock.mjs). Four jobs each, because several builds can run at once.
#
# Subcommands / modes:
#   swift-build [args...]         Build SwiftPM package + tests in an apple-build slot
#   swift-test-only [args...]     Run prebuilt SwiftPM tests (--skip-build --parallel) UNLOCKED
#   swift-test [args...]          Split compile (slot-locked) + test execution (unlocked);
#                                 set PADSYNC_LEGACY_SWIFT_LOCK=1 for single locked `swift test`
#   test-without-building [...]   Run prebuilt xcodebuild tests UNLOCKED (PadSyncMac still takes
#                                 host-lock.mjs apple-build for its mac-window and folder locks)
#   [xcodebuild args...]          Run xcodebuild in an apple-build slot with shared SPM cache
set -eu

here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$HOME/.padsync"
JOBS="${PADSYNC_BUILD_JOBS:-4}"
SPM_CACHE="${PADSYNC_SPM_CACHE:-$HOME/.padsync/spm-cache}"
SWIFT_CAS="${PADSYNC_SWIFT_CAS:-$HOME/.padsync/swift-cas}"
mkdir -p "$SPM_CACHE"

# Detect if a flag sequence contains a given exact token.
has_arg() {
  needle="$1"
  shift
  for a in "$@"; do
    [ "$a" = "$needle" ] && return 0
  done
  return 1
}

# Check whether GRDB and SwiftMath are already cached so -skipPackageUpdates is safe.
spm_cache_ready() {
  [ "${PADSYNC_ALLOW_SPM_RESOLVE:-0}" = "1" ] && return 1
  checkouts="$SPM_CACHE/checkouts"
  [ -d "$checkouts" ] || return 1
  found_grdb=0
  found_math=0
  for d in "$checkouts"/*; do
    [ -d "$d" ] || continue
    case "$(basename "$d")" in
      GRDB*|grdb*) found_grdb=1 ;;
      SwiftMath*|swiftmath*) found_math=1 ;;
    esac
  done
  [ "$found_grdb" = "1" ] && [ "$found_math" = "1" ]
}

# Run swift-build with --build-tests in an apple-build slot.
run_swift_build() {
  if ! has_arg "--cache-path" "$@"; then
    set -- --cache-path "$SPM_CACHE" "$@"
  fi
  exec node "$here/host-lock.mjs" apple-build -- swift build --build-tests --jobs "$JOBS" "$@"
}

# Run swift-test-only unlocked.
run_swift_test_only() {
  if ! has_arg "--cache-path" "$@"; then
    set -- --cache-path "$SPM_CACHE" "$@"
  fi
  if ! has_arg "--no-parallel" "$@" && ! has_arg "--parallel" "$@"; then
    set -- --parallel "$@"
  fi
  exec swift test --skip-build "$@"
}

# Run xcodebuild test-without-building unlocked, except PadSyncMac which opens a window and must
# serialize via host-lock.mjs (mac-window + folder lock).
run_test_without_building() {
  if ! has_arg "-clonedSourcePackagesDirPath" "$@"; then
    set -- "$@" -clonedSourcePackagesDirPath "$SPM_CACHE"
  fi
  if spm_cache_ready && ! has_arg "-disableAutomaticPackageResolution" "$@"; then
    set -- "$@" -disableAutomaticPackageResolution
  fi
  if has_arg "PadSyncMac" "$@"; then
    exec node "$here/host-lock.mjs" apple-build -- xcodebuild "$@"
  fi
  exec xcodebuild "$@"
}

if [ $# -eq 0 ]; then
  echo "usage: apple-build.sh <swift-build|swift-test-only|swift-test|test-without-building|xcodebuild args...>" >&2
  exit 2
fi

case "$1" in
  swift-build)
    shift
    run_swift_build "$@"
    ;;
  swift-test-only)
    shift
    run_swift_test_only "$@"
    ;;
  swift-test)
    shift
    if [ "${PADSYNC_LEGACY_SWIFT_LOCK:-0}" = "1" ]; then
      if ! has_arg "--cache-path" "$@"; then
        set -- --cache-path "$SPM_CACHE" "$@"
      fi
      exec node "$here/host-lock.mjs" apple-build -- swift test --jobs "$JOBS" "$@"
    fi
    # Split arguments into build flags vs test-only flags.
    # POSIX sh has no arrays, so encode safely using eval-escaped strings.
    build_args=""
    test_args=""
    escape_arg() {
      printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
    }
    while [ $# -gt 0 ]; do
      arg="$1"
      shift
      case "$arg" in
        --filter|--skip|--xunit-output|--num-workers|--test-product)
          test_args="$test_args $(escape_arg "$arg")"
          if [ $# -gt 0 ]; then
            test_args="$test_args $(escape_arg "$1")"
            shift
          fi
          ;;
        --filter=*|--skip=*|--xunit-output=*|--num-workers=*|--test-product=*|--parallel|--no-parallel|--enable-code-coverage|--disable-code-coverage|--skip-build|--list-tests)
          test_args="$test_args $(escape_arg "$arg")"
          ;;
        --package-path|--scratch-path|--cache-path|--config-path|--security-path|--manifest-cache|-c|--configuration|--sdk|--triple)
          esc_arg="$(escape_arg "$arg")"
          build_args="$build_args $esc_arg"
          test_args="$test_args $esc_arg"
          if [ $# -gt 0 ]; then
            esc_val="$(escape_arg "$1")"
            build_args="$build_args $esc_val"
            test_args="$test_args $esc_val"
            shift
          fi
          ;;
        --package-path=*|--scratch-path=*|--cache-path=*|--config-path=*|--security-path=*|--manifest-cache=*|--configuration=*|--sdk=*|--triple=*|--disable-sandbox)
          esc_arg="$(escape_arg "$arg")"
          build_args="$build_args $esc_arg"
          test_args="$test_args $esc_arg"
          ;;
        *)
          esc_arg="$(escape_arg "$arg")"
          build_args="$build_args $esc_arg"
          test_args="$test_args $esc_arg"
          ;;
      esac
    done
    if ! eval "has_arg --cache-path $build_args"; then
      esc_cache="$(escape_arg "$SPM_CACHE")"
      build_args="--cache-path $esc_cache $build_args"
      test_args="--cache-path $esc_cache $test_args"
    fi
    if ! eval "has_arg --no-parallel $test_args" && ! eval "has_arg --parallel $test_args"; then
      test_args="--parallel $test_args"
    fi
    esc_here="$(escape_arg "$here")"
    eval "node $esc_here/host-lock.mjs apple-build -- swift build --build-tests --jobs \"$JOBS\" $build_args"
    eval "exec swift test --skip-build $test_args"
    ;;
  test-without-building)
    shift
    run_test_without_building test-without-building "$@"
    ;;
esac

# Check if any argument requests unlocked test-without-building.
if has_arg "test-without-building" "$@"; then
  run_test_without_building "$@"
fi

# Default: slot-locked xcodebuild with shared SPM cache and optional CAS compilation caching.
if ! has_arg "-clonedSourcePackagesDirPath" "$@"; then
  set -- "$@" -clonedSourcePackagesDirPath "$SPM_CACHE"
fi
if spm_cache_ready && ! has_arg "-skipPackageUpdates" "$@" && ! has_arg "-onlyUsePackageVersionsFromResolvedFile" "$@"; then
  set -- "$@" -skipPackageUpdates
fi
if [ "${PADSYNC_ENABLE_CAS:-1}" = "1" ]; then
  mkdir -p "$SWIFT_CAS"
  has_cas=0
  for a in "$@"; do
    case "$a" in COMPILATION_CACHE_ENABLE_CACHING=*) has_cas=1 ;; esac
  done
  if [ "$has_cas" = "0" ]; then
    set -- "$@" "COMPILATION_CACHE_ENABLE_CACHING=YES" "COMPILATION_CACHE_CAS_PATH=$SWIFT_CAS" "COMPILATION_CACHE_KEEP_CAS_DIRECTORY=YES"
  fi
fi
exec node "$here/host-lock.mjs" apple-build -- xcodebuild -jobs "$JOBS" "$@"
