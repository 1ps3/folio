#!/bin/sh
set -e

validate_dir() {
  case "$1" in
    /*) ;;
    *) echo "Invalid directory path: $1" >&2; exit 1 ;;
  esac
  case "$1" in
    /|/app|/app/*|/etc|/etc/*|/usr|/usr/*|/bin|/bin/*|/sbin|/sbin/*|/lib|/lib/*|/lib64|/lib64/*|/root|/root/*|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*)
      echo "Refusing to chown protected directory: $1" >&2
      exit 1
      ;;
  esac
  if [ -L "$1" ]; then
    echo "Refusing to chown symlink directory: $1" >&2
    exit 1
  fi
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

  DATA_PATH="${DATA_DIR:-/data}"
  validate_dir "$DATA_PATH"
  mkdir -p -- "$DATA_PATH" "$DATA_PATH/epubs" "$DATA_PATH/covers"
  chown -h -- "$PUID:$PGID" "$DATA_PATH"
  for dbfile in "$DATA_PATH/folio.db" "$DATA_PATH/folio.db-wal" "$DATA_PATH/folio.db-shm"; do
    if [ -f "$dbfile" ] && [ ! -L "$dbfile" ]; then
      chown -h -- "$PUID:$PGID" "$dbfile"
    fi
  done
  for sub in "$DATA_PATH/epubs" "$DATA_PATH/covers"; do
    if [ -d "$sub" ] && [ ! -L "$sub" ]; then
      chown -Rh -- "$PUID:$PGID" "$sub"
    fi
  done

  if [ -n "${CWA_INGEST_DIR:-}" ]; then
    validate_dir "$CWA_INGEST_DIR"
    mkdir -p -- "$CWA_INGEST_DIR"
    chown -Rh -- "$PUID:$PGID" "$CWA_INGEST_DIR"
  fi

  exec su-exec "$PUID:$PGID" "$@"
fi
exec "$@"
