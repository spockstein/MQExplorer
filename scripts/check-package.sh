#!/usr/bin/env bash
# Checks that a package holds what its system needs: check-package.sh <file.vsix> <target>
set -euo pipefail
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
if command -v unzip >/dev/null; then
    unzip -q "$1" -d "$folder"
else
    # The Windows machines of GitHub have no unzip, but the tar of Windows reads zip files
    "$SYSTEMROOT/System32/tar.exe" -xf "$(cygpath -w "$1")" -C "$(cygpath -w "$folder")"
fi
client="$folder/extension/node_modules/ibmmq"

test -f "$folder/extension/dist/extension.js"
# Secrets and tests must never be shipped
if find "$folder/extension" -maxdepth 1 \( -name '.env*' -o -name '.claude' -o -name src -o -name docs -o -name test-env \) | grep .; then
    echo "These files do not belong in the package"; exit 1
fi
if [ "$2" = universal ]; then
    test ! -e "$client/redist" || { echo "The general package must not hold the client of one system"; exit 1; }
    test -f "$client/prebuilds/darwin-arm64/ibmmq.node"
    if grep -q 'TargetPlatform=' "$folder/extension.vsixmanifest"; then echo "The general package must not name a system"; exit 1; fi
else
    # Loading it also loads the IBM MQ client in it
    (cd "$client" && node -e "require('.')")
    grep -q "TargetPlatform=\"$2\"" "$folder/extension.vsixmanifest"
fi
echo "$1 is fine"
