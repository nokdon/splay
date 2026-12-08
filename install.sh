#!/bin/sh
set -eu

for tool in node npm git; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    printf 'Splay requires %s on PATH.\n' "$tool" >&2
    exit 1
  fi
done

node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(`Splay requires Node.js 22.13 or newer. Found ${process.version}.`);
    process.exitCode = 1;
  }
'

install_dir=${SPLAY_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/splay}
bin_dir=${SPLAY_INSTALL_BIN_DIR:-$HOME/.local/bin}
source=${SPLAY_INSTALL_SOURCE:-git+https://github.com/nokdon/splay.git#main}

mkdir -p "$install_dir" "$bin_dir"
install_dir=$(cd "$install_dir" && pwd -P)
bin_dir=$(cd "$bin_dir" && pwd -P)
launcher=$bin_dir/splay
entry=$install_dir/node_modules/splay/dist/splay.js

is_splay_link() {
  node - "$1" <<'JS'
const { readFileSync, realpathSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
try {
  const entry = realpathSync(process.argv[2]);
  const root = dirname(dirname(entry));
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (manifest.name !== "splay" || resolve(root, manifest.bin.splay) !== entry) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
JS
}

previous=
if [ -L "$launcher" ]; then
  previous=$(readlink "$launcher")
  if [ "$previous" != "$entry" ] && ! is_splay_link "$launcher"; then
    printf 'Choose another SPLAY_INSTALL_BIN_DIR. %s already points to %s.\n' "$launcher" "$previous" >&2
    exit 1
  fi
elif [ -e "$launcher" ]; then
  printf 'Choose another SPLAY_INSTALL_BIN_DIR. %s already exists.\n' "$launcher" >&2
  exit 1
fi

npm install --global=false --prefix "$install_dir" --no-package-lock --no-audit --no-fund "$source"
if [ ! -x "$entry" ]; then
  printf 'npm did not build the Splay executable at %s.\n' "$entry" >&2
  exit 1
fi

if [ "$previous" != "$entry" ]; then
  ln -sf "$entry" "$launcher"
fi

printf '\nInstalled %s\n' "$launcher"
if [ "$(command -v splay || :)" = "$launcher" ]; then
  printf 'Run splay inside a Git repository.\n'
else
  printf 'Put %s first on PATH, then run splay inside a Git repository.\n' "$bin_dir"
fi
