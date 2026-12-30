#!/bin/sh
set -e

resolve_canon() {
  cur="$1"
  tail=""
  while [ ! -e "$cur" ] && [ ! -L "$cur" ]; do
    parent=$(dirname -- "$cur")
    if [ "$parent" = "$cur" ]; then
      break
    fi
    base=$(basename -- "$cur")
    tail="${tail:+/$tail}"
    tail="$base$tail"
    cur="$parent"
  done
  if [ -L "$cur" ]; then
    echo "Refusing symlink path: $cur" >&2
    exit 1
  fi
  if [ -d "$cur" ]; then
    real=$(cd -P -- "$cur" && pwd -P)
  else
    real="$cur"
  fi
  if [ -n "$tail" ]; then
    printf '%s/%s\n' "${real%/}" "$tail"
  else
    printf '%s\n' "$real"
  fi
}

check_protected() {
  case "$1" in
    /|/app|/app/*|/etc|/etc/*|/usr|/usr/*|/bin|/bin/*|/sbin|/sbin/*|/lib|/lib/*|/lib64|/lib64/*|/root|/root/*|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*)
      echo "Refusing to chown protected directory: $1" >&2
      exit 1
      ;;
  esac
}

validate_dir() {
  case "$1" in
    /*) ;;
    *) echo "Invalid directory path: $1" >&2; exit 1 ;;
  esac
  case "/$1/" in
    */../*) echo "Directory path must not contain '..' segments: $1" >&2; exit 1 ;;
  esac
  if [ -L "$1" ]; then
    echo "Refusing to chown symlink directory: $1" >&2
    exit 1
  fi
  check_protected "$1"
  canon=$(resolve_canon "$1")
  check_protected "$canon"
  printf '%s\n' "$canon"
}

if [ "$(id -u)" = "0" ]; then
  PUID="${PUID:-1000}"
  PGID="${PGID:-1000}"
  case "$PUID" in
    ''|0*|*[!0-9]*) echo "PUID must be a positive non-zero integer" >&2; exit 1 ;;
  esac
  case "$PGID" in
    ''|0*|*[!0-9]*) echo "PGID must be a positive non-zero integer" >&2; exit 1 ;;
  esac

  MODE=$(printf '%s' "${FOLIO_MODE:-all}" | tr -d '[:space:]')
  case "$MODE" in
    [Cc][Ll][Uu][Bb][Ss]) CLUBS_ONLY=1 ;;
    *) CLUBS_ONLY=0 ;;
  esac

  DATA_PATH=$(validate_dir "${DATA_DIR:-/data}")
  if [ "$CLUBS_ONLY" = "1" ]; then
    mkdir -p -- "$DATA_PATH"
  else
    mkdir -p -- "$DATA_PATH" "$DATA_PATH/epubs" "$DATA_PATH/covers"
  fi
  chown -h -- "$PUID:$PGID" "$DATA_PATH"
  for dbfile in "$DATA_PATH/folio.db" "$DATA_PATH/folio.db-wal" "$DATA_PATH/folio.db-shm" "$DATA_PATH/folio.db-journal"; do
    if [ -f "$dbfile" ] && [ ! -L "$dbfile" ]; then
      chown -h -- "$PUID:$PGID" "$dbfile"
    fi
  done

  if [ "$CLUBS_ONLY" = "0" ]; then
    for sub in "$DATA_PATH/epubs" "$DATA_PATH/covers"; do
      if [ -d "$sub" ] && [ ! -L "$sub" ]; then
        chown -Rh -- "$PUID:$PGID" "$sub"
      fi
    done

    if [ -n "${CWA_INGEST_DIR:-}" ]; then
      INGEST_PATH=$(validate_dir "$CWA_INGEST_DIR")
      case "$INGEST_PATH" in
        "$DATA_PATH"|"$DATA_PATH/epubs"|"$DATA_PATH/epubs"/*|"$DATA_PATH/covers"|"$DATA_PATH/covers"/*)
          echo "CWA_INGEST_DIR must be distinct from Folio's core data folders: $INGEST_PATH" >&2
          exit 1
          ;;
      esac
      case "$DATA_PATH" in
        "$INGEST_PATH"/*)
          echo "CWA_INGEST_DIR must not be an ancestor of DATA_DIR: $INGEST_PATH" >&2
          exit 1
          ;;
      esac
      mkdir -p -- "$INGEST_PATH"
      chown -Rh -- "$PUID:$PGID" "$INGEST_PATH"
    fi
  fi

  exec su-exec "$PUID:$PGID" "$@"
fi
exec "$@"
