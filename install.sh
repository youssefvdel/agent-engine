#!/bin/sh
set -eu

REPO="youssefvdel/bitdesk"
INSTALL_DIR="${BITDESK_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${BITDESK_VERSION:-latest}"

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "error: required command '$1' not found" >&2
    exit 1
  fi
}

need curl
need tar
need mktemp

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Linux) os="linux" ;;
  *)
    echo "error: prebuilt binary is currently available for Linux x86_64 only (detected: $OS $ARCH)." >&2
    echo "Build from source instead: https://github.com/$REPO#build-from-source" >&2
    exit 1
    ;;
esac

case "$ARCH" in
  x86_64|amd64) arch="x64" ;;
  *)
    echo "error: prebuilt binary is currently available for Linux x86_64 only (detected: $OS $ARCH)." >&2
    echo "Build from source instead: https://github.com/$REPO#build-from-source" >&2
    exit 1
    ;;
esac

ASSET="bitdesk-${os}-${arch}.tar.gz"
if [ "$VERSION" = "latest" ]; then
  BASE_URL="https://github.com/$REPO/releases/latest/download"
else
  BASE_URL="https://github.com/$REPO/releases/download/$VERSION"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

echo "Downloading $ASSET ($VERSION) from $REPO..."
curl -fsSL "$BASE_URL/$ASSET" -o "$TMP_DIR/$ASSET"
curl -fsSL "$BASE_URL/$ASSET.sha256" -o "$TMP_DIR/$ASSET.sha256"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$TMP_DIR" && sha256sum -c "$ASSET.sha256")
elif command -v shasum >/dev/null 2>&1; then
  (cd "$TMP_DIR" && shasum -a 256 -c "$ASSET.sha256")
else
  echo "error: neither sha256sum nor shasum found to verify download" >&2
  exit 1
fi

tar -xzf "$TMP_DIR/$ASSET" -C "$TMP_DIR"
mkdir -p "$INSTALL_DIR"
install -m 0755 "$TMP_DIR/bk" "$INSTALL_DIR/bk"
ln -sf bk "$INSTALL_DIR/bitdesk"

echo "Installed $("$INSTALL_DIR/bk" version) to $INSTALL_DIR/bk (alias: $INSTALL_DIR/bitdesk)"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *)
    echo "Add to PATH: export PATH=\"$INSTALL_DIR:\$PATH\""
    ;;
esac
