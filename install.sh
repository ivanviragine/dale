#!/usr/bin/env bash
set -e

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_MODE=""

usage() {
  echo "Usage: bash install.sh [--mode native|uninstall]"
}

require_value() {
  if [ -z "${2:-}" ] || [[ "$2" == --* ]]; then
    echo "$1 requires a value."
    usage
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      require_value "$1" "${2:-}"
      INSTALL_MODE="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1"
      usage
      exit 2
      ;;
  esac
done

echo "== DALE install =="

if ! command -v node >/dev/null 2>&1; then
  echo "node not found — install Node.js 22 or newer (https://nodejs.org), then re-run this script."
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]]; then
  echo "Could not determine the Node.js version — install Node.js 22 or newer, then re-run this script."
  exit 1
fi
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Node.js 22 or newer is required; found major version $NODE_MAJOR. Upgrade Node.js, then re-run this script."
  exit 1
fi

if [ -z "$INSTALL_MODE" ]; then
  echo ""
  echo "Installation:"
  echo "  1) Install — user-scoped native Codex, Claude Code, and Cursor plugins"
  echo "  2) Uninstall — remove the owned native installation"
  printf "Choose [1/2, default 1]: "
  # `|| MODE_CHOICE=""` is load-bearing under `set -e`: with stdin at EOF (a
  # piped or `< /dev/null` run) `read` exits 1, which would kill the script
  # right after printing the menu instead of applying the advertised default.
  read -r MODE_CHOICE || MODE_CHOICE=""
  case "$MODE_CHOICE" in
    2) INSTALL_MODE="uninstall" ;;
    *) INSTALL_MODE="native" ;;
  esac
fi

case "$INSTALL_MODE" in
  native|uninstall) ;;
  *)
    echo "Invalid mode: $INSTALL_MODE"
    usage
    exit 2
    ;;
esac

# Provider CLIs are intentionally optional at install time. Repositories using
# ClickUp need an authenticated `cup`; GitHub repositories need an authenticated
# `gh`; Markdown repositories need neither. The skill reports the exact setup
# command when a selected provider is unavailable.
if [ "$INSTALL_MODE" != "uninstall" ]; then
  echo "Provider prerequisites are checked when a repository selects clickup, github, or markdown."
fi

echo ""
case "$INSTALL_MODE" in
  native)
    echo "Configuring native plugins in user scope..."
    node "$REPO_DIR/scripts/install-mode.mjs" native --user-home "$HOME"
    ;;
  uninstall)
    echo "Removing the owned native installation..."
    node "$REPO_DIR/scripts/install-mode.mjs" uninstall --user-home "$HOME"
    ;;
esac

echo ""
if [ "$INSTALL_MODE" = "uninstall" ]; then
  echo "Done. Owned integrations were removed; no plugin commands remain available from this installation."
else
  echo "Done. Start a fresh session, then invoke setup-dale to configure and verify a repository and optionally connect Google Calendar."
  echo "Operational commands: start-task / finish-task / next-task / standup / today / day-plan / week-plan / check-work / work-status."
  echo "Start a new Codex/Claude session and restart or reload Cursor so native plugins are discovered."
fi
