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
ref=${SPLAY_VERSION:-main}
source=${SPLAY_INSTALL_SOURCE:-git+https://github.com/nokdon/splay.git#$ref}

mkdir -p "$install_dir" "$bin_dir"
install_dir=$(cd "$install_dir" && pwd -P)
bin_dir=$(cd "$bin_dir" && pwd -P)
launcher=$bin_dir/splay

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
  if [ "$previous" != "$install_dir/node_modules/splay/dist/splay.js" ] && ! is_splay_link "$launcher"; then
    printf 'Choose another SPLAY_INSTALL_BIN_DIR. %s already points to %s.\n' "$launcher" "$previous" >&2
    exit 1
  fi
elif [ -e "$launcher" ]; then
  printf 'Choose another SPLAY_INSTALL_BIN_DIR. %s already exists.\n' "$launcher" >&2
  exit 1
fi

mkdir -p "$install_dir/releases"
release=$(mktemp -d "$install_dir/releases/.install.XXXXXXXX")
trap 'rm -rf "$release"' EXIT HUP INT TERM
npm install --global=false --prefix "$release" --omit=optional --no-package-lock --no-audit --no-fund "$source"
entry=$release/node_modules/splay/dist/splay.js
if [ ! -x "$entry" ]; then
  printf 'npm did not build the Splay executable at %s.\n' "$entry" >&2
  exit 1
fi

node - "$release" "$launcher" <<'JS'
const { randomUUID } = require("node:crypto");
const { readFileSync, renameSync, rmSync, symlinkSync } = require("node:fs");
const { dirname, join } = require("node:path");
const [release, launcher] = process.argv.slice(2);
const distribution = "node_modules/splay/dist";
const build = readFileSync(join(release, distribution, "build-id"), "utf8").trim();
if (!/^[a-f0-9]{64}$/.test(build)) throw new Error("Invalid Splay build ID");
const installed = join(dirname(release), build);
try { renameSync(release, installed); }
catch (error) {
  if (!["EEXIST", "ENOTEMPTY"].includes(error.code) ||
      readFileSync(join(installed, distribution, "build-id"), "utf8").trim() !== build) throw error;
}
const pending = launcher + "." + randomUUID();
try {
  symlinkSync(join(installed, distribution, "splay.js"), pending);
  renameSync(pending, launcher);
} finally {
  rmSync(pending, { force: true });
}
JS

printf '\nInstalled %s\n' "$launcher"
if [ "$(command -v splay || :)" = "$launcher" ]; then
  printf 'Run splay inside a Git repository.\n'
else
  printf 'Put %s first on PATH, then run splay inside a Git repository.\n' "$bin_dir"
fi
