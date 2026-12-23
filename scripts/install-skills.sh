#!/usr/bin/env bash
# Install skills into ~/.config/opencode/skills (or $OPENCODE_SKILLS_DIR).
# Usage: install-skills.sh [security-audit] [fleet]   (no name: both)
# security-audit: cloudflare/security-audit-skill (MIT), pinned to a reviewed commit.
# fleet: the copy in this repository.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
REPO=https://github.com/cloudflare/security-audit-skill
REV=${SECURITY_AUDIT_REV:-c1c8a8c1471069fb0e188eeaff69b8e8db6564a8}
DEST=${OPENCODE_SKILLS_DIR:-$HOME/.config/opencode/skills}
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

place() { # NAME: put the finished $DEST/NAME.new in place
  rm -rf "${DEST:?}/$1"
  mv "$DEST/$1.new" "$DEST/$1"
}

[ $# -gt 0 ] || set -- security-audit fleet
mkdir -p "$DEST"
for skill in "$@"; do
  rm -rf "${DEST:?}/${skill##*/}.new"
  case $skill in
    security-audit)
      git -C "$tmp" init -q
      git -C "$tmp" fetch -q --depth 1 "$REPO" "$REV"
      git -C "$tmp" checkout -q FETCH_HEAD
      cp -r "$tmp/skills/security-audit" "$DEST/security-audit.new"
      cp "$tmp/LICENSE" "$DEST/security-audit.new/LICENSE"
      place security-audit
      echo "security-audit installed at $DEST/security-audit ($REV)" ;;
    fleet)
      cp -r "$HERE/skills/fleet" "$DEST/fleet.new"
      place fleet
      echo "fleet installed at $DEST/fleet" ;;
    *) echo "install-skills: unknown skill '$skill'" >&2; exit 64 ;;
  esac
done
