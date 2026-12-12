#!/usr/bin/env sh
# Shared PATH and runtime bootstrap for versioned Git hooks.
# Works reliably on Git for Windows, GUI Git clients, macOS, and Linux.

add_path_if_dir() {
  if [ -n "$1" ] && [ -d "$1" ]; then
    case ":$PATH:" in
      *":$1:"*) ;;
      *) PATH="$PATH:$1" ;;
    esac
  fi
}

to_posix_path() {
  if [ -z "$1" ]; then
    return
  fi
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -u "$1" 2>/dev/null || printf '%s' "$1"
  else
    printf '%s' "$1"
  fi
}

# Add standard Windows / macOS / Linux tool locations if not already inherited
add_path_if_dir "/c/Program Files/nodejs"
add_path_if_dir "/c/Program Files (x86)/nodejs"
add_path_if_dir "/c/Program Files/Git/cmd"
add_path_if_dir "/c/Program Files/Git/bin"

if [ -n "${APPDATA:-}" ]; then
  APPDATA_POSIX="$(to_posix_path "$APPDATA")"
  add_path_if_dir "$APPDATA_POSIX/npm"
fi

if [ -n "${LOCALAPPDATA:-}" ]; then
  LOCALAPPDATA_POSIX="$(to_posix_path "$LOCALAPPDATA")"
  add_path_if_dir "$LOCALAPPDATA_POSIX/Programs/Python/Launcher"
  add_path_if_dir "$LOCALAPPDATA_POSIX/Volta/bin"
  add_path_if_dir "$LOCALAPPDATA_POSIX/Programs/nodejs"
fi

add_path_if_dir "${HOME:-}/scoop/shims"
add_path_if_dir "${HOME:-}/.volta/bin"
add_path_if_dir "/opt/homebrew/bin"
add_path_if_dir "/usr/local/bin"

# Support nvm (newest installed version)
if [ -d "${HOME:-}/.nvm/versions/node" ]; then
  LATEST_NVM="$(ls -1 "${HOME}/.nvm/versions/node" 2>/dev/null | sort -V | tail -n 1)"
  if [ -n "$LATEST_NVM" ]; then
    add_path_if_dir "${HOME}/.nvm/versions/node/${LATEST_NVM}/bin"
  fi
fi

export PATH

NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  echo "[git-hook] ERROR: Node.js (>=20) not found on PATH." >&2
  echo "[git-hook] Install Node 20+ or ensure 'node' is available in your shell environment." >&2
  exit 1
fi

if ! "$NODE_BIN" -e 'process.exit(parseInt(process.versions.node, 10) >= 20 ? 0 : 1)'; then
  echo "[git-hook] ERROR: Node.js >=20 is required (found $("$NODE_BIN" -v))." >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
export NODE_BIN REPO_ROOT
