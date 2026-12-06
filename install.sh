#!/usr/bin/env bash
# Ultraos installer
# Usage:  bash install.sh
#     or: curl -fsSL <url-to-this-script> | bash
#
# Optional env vars:
#   ULTRAOS_VERSION=v1.2.2   pin a version instead of reading version.txt
#   ULTRAOS_DIR=Ultraos      folder name to install into (default: Ultraos)

# ---- must be bash (don't use sh/dash) --------------------------------------
if [ -z "${BASH_VERSION:-}" ]; then
  echo "This script needs bash. Run it with: bash install.sh" >&2
  exit 1
fi

set -Eeuo pipefail

# ---- config ----------------------------------------------------------------
REPO="Osamavipkill1/Ultraos"
VERSION_URL="https://raw.githubusercontent.com/${REPO}/refs/heads/main/version.txt"
RELEASE_BASE="https://github.com/${REPO}/releases/download"
ISSUES_URL="https://github.com/${REPO}/issues"
INSTALL_NAME="${ULTRAOS_DIR:-Ultraos}"

# ---- output helpers --------------------------------------------------------
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'; C_CYN=$'\033[36m'; C_RST=$'\033[0m'
else
  C_RED=""; C_GRN=""; C_YEL=""; C_CYN=""; C_RST=""
fi
info() { printf '%s==>%s %s\n' "$C_CYN" "$C_RST" "$*"; }
ok()   { printf '%s[ok]%s %s\n' "$C_GRN" "$C_RST" "$*"; }
warn() { printf '%s[warn]%s %s\n' "$C_YEL" "$C_RST" "$*" >&2; }

# ---- state -----------------------------------------------------------------
WORK_DIR=""          # temp dir (absolute path), removed on exit
LOG_FILE=""          # npm install log
VERSION=""
STEP="starting"
ERROR_SHOWN=0

cleanup() {
  if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'echo; warn "Cancelled."; exit 130' INT TERM

# ---- error reporting -------------------------------------------------------
debug_info() {
  local node_v="n/a" npm_v="n/a"
  command -v node >/dev/null 2>&1 && node_v="$(node -v 2>/dev/null || echo '?')"
  command -v npm  >/dev/null 2>&1 && npm_v="$(npm -v 2>/dev/null || echo '?')"
  printf '    OS: %s | arch: %s | node: %s | npm: %s | version: %s | step: %s\n' \
    "$(uname -srm 2>/dev/null || echo unknown)" "$(uname -m 2>/dev/null || echo ?)" \
    "$node_v" "$npm_v" "${VERSION:-unknown}" "$STEP"
}

# Error that is probably a bug / environment problem -> asks the user to report it
fail() {
  ERROR_SHOWN=1
  printf '\n%s[ERROR]%s %s\n' "$C_RED" "$C_RST" "$*" >&2
  if [ -n "$LOG_FILE" ] && [ -s "$LOG_FILE" ]; then
    printf '\n--- last lines of output ---\n' >&2
    tail -n 25 "$LOG_FILE" >&2 || true
    printf -- '----------------------------\n' >&2
  fi
  printf '\nPlease report it at %s\n' "$ISSUES_URL" >&2
  printf 'Include this info:\n' >&2
  debug_info >&2
  exit 1
}

# Error the user can fix themselves (missing tool etc.) -> no "report it" line
fail_user() {
  ERROR_SHOWN=1
  printf '\n%s[ERROR]%s %s\n' "$C_RED" "$C_RST" "$*" >&2
  exit 1
}

on_unexpected_error() {
  local code=$? line="$1" cmd="$2"
  [ "$ERROR_SHOWN" -eq 1 ] && exit "$code"
  fail "Unexpected error (exit code ${code}) at line ${line} while: ${STEP}
    command: ${cmd}"
}
trap 'on_unexpected_error "$LINENO" "$BASH_COMMAND"' ERR

# ---- OS / package-manager detection ---------------------------------------
SUDO=""
if [ "$(id -u 2>/dev/null || echo 1)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo "
fi

OS_NAME="unknown"
INSTALL_CMD=""
npm_install_cmd() {   # sets OS_NAME and INSTALL_CMD
  local uname_s
  uname_s="$(uname -s 2>/dev/null || echo unknown)"

  if [ -n "${TERMUX_VERSION:-}" ] || [ -d /data/data/com.termux ]; then
    OS_NAME="Android (Termux)"; INSTALL_CMD="pkg install -y nodejs"; return 0
  fi

  case "$uname_s" in
    Darwin)
      OS_NAME="macOS"
      if command -v brew >/dev/null 2>&1; then
        INSTALL_CMD="brew install node"
      else
        INSTALL_CMD="(install Homebrew from https://brew.sh, then) brew install node   -- or download Node.js from https://nodejs.org/en/download"
      fi
      ;;
    Linux)
      OS_NAME="Linux"
      if [ -r /etc/os-release ]; then
        OS_NAME="$(. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-Linux}")"
      fi
      if   command -v apt-get >/dev/null 2>&1; then INSTALL_CMD="${SUDO}apt-get update && ${SUDO}apt-get install -y nodejs npm"
      elif command -v dnf     >/dev/null 2>&1; then INSTALL_CMD="${SUDO}dnf install -y nodejs npm"
      elif command -v yum     >/dev/null 2>&1; then INSTALL_CMD="${SUDO}yum install -y nodejs npm"
      elif command -v pacman  >/dev/null 2>&1; then INSTALL_CMD="${SUDO}pacman -Sy --noconfirm nodejs npm"
      elif command -v apk     >/dev/null 2>&1; then INSTALL_CMD="${SUDO}apk add nodejs npm"
      elif command -v zypper  >/dev/null 2>&1; then INSTALL_CMD="${SUDO}zypper install -y nodejs npm"
      elif command -v xbps-install >/dev/null 2>&1; then INSTALL_CMD="${SUDO}xbps-install -Sy nodejs"
      elif command -v emerge  >/dev/null 2>&1; then INSTALL_CMD="${SUDO}emerge --ask net-libs/nodejs"
      else INSTALL_CMD="download Node.js (includes npm) from https://nodejs.org/en/download"
      fi
      ;;
    FreeBSD|OpenBSD|NetBSD|DragonFly)
      OS_NAME="$uname_s"
      case "$uname_s" in
        FreeBSD) INSTALL_CMD="${SUDO}pkg install -y node npm" ;;
        OpenBSD) INSTALL_CMD="${SUDO}pkg_add node" ;;
        *)       INSTALL_CMD="download Node.js (includes npm) from https://nodejs.org/en/download" ;;
      esac
      ;;
    MINGW*|MSYS*|CYGWIN*)
      OS_NAME="Windows (Git Bash/MSYS/Cygwin)"
      INSTALL_CMD="winget install OpenJS.NodeJS.LTS   (or: choco install nodejs-lts)   then restart this terminal"
      ;;
    *)
      OS_NAME="$uname_s"
      INSTALL_CMD="download Node.js (includes npm) from https://nodejs.org/en/download"
      ;;
  esac
  return 0
}

# ---- downloader ------------------------------------------------------------
DL_TOOL=""
pick_downloader() {
  if   command -v curl >/dev/null 2>&1; then DL_TOOL="curl"
  elif command -v wget >/dev/null 2>&1; then DL_TOOL="wget"
  else
    local hint="install curl with your package manager"
    command -v apt-get >/dev/null 2>&1 && hint="${SUDO}apt-get install -y curl"
    command -v dnf     >/dev/null 2>&1 && hint="${SUDO}dnf install -y curl"
    command -v yum     >/dev/null 2>&1 && hint="${SUDO}yum install -y curl"
    command -v pacman  >/dev/null 2>&1 && hint="${SUDO}pacman -S --noconfirm curl"
    command -v apk     >/dev/null 2>&1 && hint="${SUDO}apk add curl"
    command -v zypper  >/dev/null 2>&1 && hint="${SUDO}zypper install -y curl"
    command -v pkg     >/dev/null 2>&1 && hint="pkg install -y curl"
    fail_user "Neither curl nor wget is installed. Please run: ${hint}  and try again."
  fi
}

# download <url> <dest>   -> returns 0 on success, 1 on failure (message in DL_ERR)
DL_ERR=""
download() {
  local url="$1" dest="$2" err_file
  err_file="$WORK_DIR/dl.err"
  : > "$err_file"
  if [ "$DL_TOOL" = "curl" ]; then
    curl -fL --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 600 \
         -sS -o "$dest" "$url" 2>"$err_file" || { DL_ERR="$(cat "$err_file")"; return 1; }
  else
    wget -q --tries=3 --timeout=20 -O "$dest" "$url" 2>"$err_file" || { DL_ERR="$(cat "$err_file")"; [ -n "$DL_ERR" ] || DL_ERR="wget failed (HTTP error or no connection)"; return 1; }
  fi
  [ -s "$dest" ] || { DL_ERR="downloaded file is empty"; return 1; }
  return 0
}

# ============================================================================
#  MAIN
# ============================================================================
echo
info "Ultraos installer"

# --- sanity checks ----------------------------------------------------------
STEP="checking environment"
[ -w "." ] || fail_user "The current directory ($(pwd)) is not writable. cd somewhere you can write to (e.g. cd ~) and try again."

for tool in tar mktemp find mv rm; do
  command -v "$tool" >/dev/null 2>&1 || fail_user "Required tool '${tool}' is missing. Please install it and try again."
done
pick_downloader

START_DIR="$(pwd)"
WORK_DIR="$(mktemp -d "${START_DIR}/.ultraos-tmp.XXXXXX")"
WORK_DIR="$(cd "$WORK_DIR" && pwd)"
LOG_FILE="$WORK_DIR/npm-install.log"

# --- check node / npm FIRST (so we don't download for nothing) --------------
STEP="checking node/npm"
info "Checking for npm..."
if ! command -v npm >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
  npm_install_cmd
  fail_user "npm is not installed (detected OS: ${OS_NAME}).
Please run: ${INSTALL_CMD}
to install it and try again."
fi

NODE_V="$(node -v 2>/dev/null || echo v0)"
NODE_MAJOR="${NODE_V#v}"; NODE_MAJOR="${NODE_MAJOR%%.*}"
case "$NODE_MAJOR" in ''|*[!0-9]*) NODE_MAJOR=0 ;; esac
ok "node ${NODE_V}, npm $(npm -v 2>/dev/null || echo '?')"

# --- get version ------------------------------------------------------------
STEP="fetching version"
if [ -n "${ULTRAOS_VERSION:-}" ]; then
  VERSION="$ULTRAOS_VERSION"
  info "Using pinned version: ${VERSION}"
else
  info "Fetching latest version..."
  if ! download "$VERSION_URL" "$WORK_DIR/version.txt"; then
    fail "Could not fetch ${VERSION_URL}
${DL_ERR}
(Check your internet connection / proxy / DNS.)"
  fi
  # first line only; strip BOM, CR, spaces
  VERSION="$(head -n 1 "$WORK_DIR/version.txt" | LC_ALL=C tr -d '\357\273\277\r[:space:]')"
fi

[ -n "$VERSION" ] || fail "version.txt is empty."
if ! printf '%s' "$VERSION" | grep -Eq '^[A-Za-z0-9._+-]+$'; then
  fail "version.txt contains an invalid version: '${VERSION}'"
fi
ok "Version: ${VERSION}"

# --- download release -------------------------------------------------------
STEP="downloading release"
VERSION_NODOTS="${VERSION//./}"                       # v1.2.2 -> v122
ASSET="Ultraos-${VERSION_NODOTS}.tar.gz"
ASSET_URL="${RELEASE_BASE}/${VERSION}/${ASSET}"
ARCHIVE="$WORK_DIR/$ASSET"

info "Downloading ${ASSET_URL}"
if ! download "$ASSET_URL" "$ARCHIVE"; then
  hint=""
  case "$DL_ERR" in
    *404*|*"Not Found"*) hint="
(Release asset not found - the release may not be published yet.)" ;;
  esac
  fail "Download failed: ${ASSET_URL}
${DL_ERR}${hint}"
fi

STEP="verifying archive"
if ! tar -tzf "$ARCHIVE" >/dev/null 2>"$WORK_DIR/tar.err"; then
  fail "The downloaded file is not a valid .tar.gz archive (corrupted download?).
$(cat "$WORK_DIR/tar.err")"
fi
ok "Downloaded ${ASSET}"

# --- extract ----------------------------------------------------------------
STEP="extracting archive"
info "Extracting..."
STAGE="$WORK_DIR/stage"
mkdir -p "$STAGE"
if ! tar -xzf "$ARCHIVE" -C "$STAGE" 2>"$WORK_DIR/tar.err"; then
  fail "Extraction failed.
$(cat "$WORK_DIR/tar.err")"
fi

# If the archive has a single top-level folder, use it; otherwise use the stage dir as-is
SRC="$STAGE"
TOP_COUNT="$(find "$STAGE" -mindepth 1 -maxdepth 1 | wc -l | tr -d '[:space:]')"
if [ "$TOP_COUNT" -eq 1 ]; then
  ONLY="$(find "$STAGE" -mindepth 1 -maxdepth 1)"
  if [ -d "$ONLY" ]; then SRC="$ONLY"; fi
fi
[ "$TOP_COUNT" -gt 0 ] || fail "The archive is empty."

TARGET="${START_DIR}/${INSTALL_NAME}"
if [ -e "$TARGET" ]; then
  BACKUP="${TARGET}.bak-$(date +%Y%m%d-%H%M%S)"
  warn "${TARGET} already exists - moving it to ${BACKUP}"
  warn "(If you customised config.json, copy it from the backup into the new folder.)"
  mv "$TARGET" "$BACKUP"
fi
mv "$SRC" "$TARGET"

# --- cd inside --------------------------------------------------------------
STEP="entering install directory"
cd "$TARGET" || fail "Could not cd into ${TARGET}"
[ -f "package.json" ] || fail "package.json not found in ${TARGET} - the release archive looks wrong."
ok "Extracted to $(pwd)"

# Node version required by this release (engines.node in package.json)
REQ_NODE="$(node -e 'try{var e=require("./package.json").engines;console.log((e&&e.node)||"")}catch(_){}' 2>/dev/null || true)"
REQ_MAJOR="$(printf '%s' "$REQ_NODE" | grep -Eo '[0-9]+' | head -n 1 || true)"
case "$REQ_MAJOR" in ''|*[!0-9]*) REQ_MAJOR="" ;; esac
if [ -n "$REQ_MAJOR" ] && [ "$NODE_MAJOR" -lt "$REQ_MAJOR" ]; then
  npm_install_cmd
  warn "Ultraos requires Node.js ${REQ_NODE} but you have ${NODE_V}. It may not run correctly."
  warn "Please update Node.js (https://nodejs.org/en/download, or via nvm: nvm install ${REQ_MAJOR})."
fi

# --- npm install ------------------------------------------------------------
STEP="running npm install"
info "Running npm install (this can take a minute)..."
NPM_STATUS=0
npm install </dev/null 2>&1 | tee "$LOG_FILE" || NPM_STATUS=${PIPESTATUS[0]}
if [ "$NPM_STATUS" -ne 0 ]; then
  fail "npm install failed (exit code ${NPM_STATUS})."
fi

# --- done -------------------------------------------------------------------
STEP="done"
LOG_FILE=""   # don't dump the log on success
echo
ok "Ultraos ${VERSION} is installed."
echo "    Run with:  cd \"$(pwd)\" && npm start"
echo "    Config:    $(pwd)/config.json"
echo
