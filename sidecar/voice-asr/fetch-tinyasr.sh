#!/usr/bin/env sh
set -eu

REPO_URL="https://github.com/dkaraush/tinyasr.git"
PINNED_COMMIT="c2e03f26442ab2e4b9e14c3919a85eede2f86d84"

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
VENDOR_DIR="$SCRIPT_DIR/.vendor"
DEST_DIR="$VENDOR_DIR/tinyasr"

if [ -d "$DEST_DIR/.git" ] && \
   [ -f "$DEST_DIR/Cargo.toml" ] && \
   [ -f "$DEST_DIR/LICENSE" ] && \
   [ -d "$DEST_DIR/src" ]; then
  CURRENT_COMMIT=$(git -C "$DEST_DIR" rev-parse HEAD 2>/dev/null || true)
  if [ "$CURRENT_COMMIT" = "$PINNED_COMMIT" ]; then
    echo "tinyasr already fetched at $PINNED_COMMIT"
    exit 0
  fi
fi

mkdir -p "$VENDOR_DIR"
TMP_DIR=$(mktemp -d "$VENDOR_DIR/tinyasr.tmp.XXXXXX")
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

echo "Fetching tinyasr ($PINNED_COMMIT) sparse checkout..."
git -C "$TMP_DIR" init -q
git -C "$TMP_DIR" remote add origin "$REPO_URL"
git -C "$TMP_DIR" sparse-checkout init --cone
git -C "$TMP_DIR" sparse-checkout set --no-cone /Cargo.toml /LICENSE /src/
git -C "$TMP_DIR" fetch -q --depth 1 --filter=blob:none origin "$PINNED_COMMIT"
git -C "$TMP_DIR" checkout -q --detach "$PINNED_COMMIT"

for required in Cargo.toml LICENSE src; do
  if [ ! -e "$TMP_DIR/$required" ]; then
    echo "error: expected $required missing after sparse checkout" >&2
    exit 1
  fi
done

rm -rf "$DEST_DIR"
mv "$TMP_DIR" "$DEST_DIR"
trap - EXIT INT TERM

echo "Fetched tinyasr at $PINNED_COMMIT into $DEST_DIR"
