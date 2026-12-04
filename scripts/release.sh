#!/usr/bin/env bash
# Publish a new WatchParty version to GitHub Releases.
# Friends' apps see it within a few hours (or via "Check for Updates…") and
# update with one click. The download page always serves the newest build.
#
#   npm run release                          # 1.0.0 -> 1.0.1
#   npm run release -- minor "New: theater mode, better sync"
#   npm run release -- 1.2.0 "Netflix now works"
#
# Needs: gh (logged in), a clean git tree. For Netflix: castLabs EVS set up
# (see README), otherwise the build still ships without Netflix support.
set -euo pipefail

BUMP="${1:-patch}"
NOTES="${2:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

REPO="$(node -p "require('./desktop/package.json').updates.repo")"
CURRENT="$(node -p "require('./desktop/package.json').version")"

if [[ -n "$(git status --porcelain)" ]]; then
  echo "✋ You have uncommitted changes. Commit them first (git add -A && git commit -m '...')." >&2
  exit 1
fi
gh auth status >/dev/null 2>&1 || { echo "✋ Run: gh auth login" >&2; exit 1; }

if [[ "$BUMP" == "$CURRENT" ]] && ! git rev-parse "v$CURRENT" >/dev/null 2>&1; then
  VERSION="$CURRENT"   # first release of the version already in package.json
else
  VERSION="$(npm --prefix desktop version "$BUMP" --no-git-tag-version | tail -1 | tr -d 'v')"
fi
echo "▸ Releasing WatchParty $VERSION to $REPO"

rm -rf desktop/dist
npm --prefix desktop run dist:mac

cd desktop/dist
FILES=(WatchParty-mac-arm64.dmg WatchParty-mac-x64.dmg WatchParty-mac-arm64.zip WatchParty-mac-x64.zip)
for f in "${FILES[@]}"; do [[ -f "$f" ]] || { echo "✋ Missing build output: $f" >&2; exit 1; }; done
shasum -a 256 "${FILES[@]}" > SHA256SUMS.txt
cd "$ROOT"

PAGE="https://$(cut -d/ -f1 <<<"$REPO").github.io/$(cut -d/ -f2 <<<"$REPO")/"
BODY="$(cat <<EOF
${NOTES:-Improvements and fixes.}

---
**Already have WatchParty?** It updates itself: click **Update & restart** when the card appears (or WatchParty menu → Check for Updates…).

**New here?** Download from ${PAGE}
- Apple Silicon (M1–M4): \`WatchParty-mac-arm64.dmg\`
- Intel Mac: \`WatchParty-mac-x64.dmg\`

First launch: right-click the app → **Open**. If macOS says it is damaged, run \`xattr -cr /Applications/WatchParty.app\` once.
EOF
)"

# latest.json: what installed apps read to find updates (served from
# releases/latest/download/, which is not rate-limited like the API).
VERSION="$VERSION" REPO="$REPO" NOTES="${NOTES:-Improvements and fixes.}" node -e '
  const fs = require("fs"), crypto = require("crypto");
  const { VERSION, REPO, NOTES } = process.env;
  const names = ["WatchParty-mac-arm64.dmg", "WatchParty-mac-x64.dmg", "WatchParty-mac-arm64.zip", "WatchParty-mac-x64.zip"];
  const files = {};
  for (const n of names) {
    const buf = fs.readFileSync("desktop/dist/" + n);
    files[n] = { url: `https://github.com/${REPO}/releases/download/v${VERSION}/${n}`, sha256: crypto.createHash("sha256").update(buf).digest("hex"), size: buf.length };
  }
  fs.writeFileSync("desktop/dist/latest.json", JSON.stringify({ version: VERSION, notes: NOTES, releaseUrl: `https://github.com/${REPO}/releases/tag/v${VERSION}`, publishedAt: new Date().toISOString(), files }, null, 2));
'

git add desktop/package.json desktop/package-lock.json
git diff --cached --quiet || git commit -m "Release v$VERSION"
git tag "v$VERSION"
git push origin HEAD
git push origin "v$VERSION"

gh release create "v$VERSION" \
  "desktop/dist/WatchParty-mac-arm64.dmg" "desktop/dist/WatchParty-mac-x64.dmg" \
  "desktop/dist/WatchParty-mac-arm64.zip" "desktop/dist/WatchParty-mac-x64.zip" \
  "desktop/dist/SHA256SUMS.txt" "desktop/dist/latest.json" \
  --repo "$REPO" --title "WatchParty $VERSION" --notes "$BODY" --latest

echo
echo "✅ WatchParty $VERSION is live"
echo "   Release : https://github.com/$REPO/releases/tag/v$VERSION"
echo "   Friends : $PAGE"
