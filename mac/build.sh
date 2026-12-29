#!/bin/bash
# Makes Seam.app from this copy of Seam: mac/build.sh <folder to put it in>
# Needs only Apple's command line tools (xcode-select --install).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
app="${1:?Say where to put Seam.app}/Seam.app"
[ ! -e "$app" ] || { echo "$app is already there"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/web" "$tmp/Seam.iconset"
swiftc -O -target "$(uname -m)-apple-macos14.0" "$here"/mac/{main,model,split}.swift -o "$app/Contents/MacOS/Seam"
swiftc "$here/mac/icon.swift" -o "$tmp/icon" && "$tmp/icon" "$tmp/Seam.iconset"
iconutil -c icns "$tmp/Seam.iconset" -o "$app/Contents/Resources/Seam.icns"
for f in index.html css js demo; do cp -R "$here/$f" "$app/Contents/Resources/web/"; done
version=$(git -C "$here" log -1 --format=%cd --date=format:%Y.%m.%d 2>/dev/null || date +%Y.%m.%d)
cat > "$app/Contents/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Seam</string>
  <key>CFBundleIdentifier</key><string>io.github.kartiakye.seam</string>
  <key>CFBundleExecutable</key><string>Seam</string>
  <key>CFBundleIconFile</key><string>Seam</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.music</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
P
codesign --force --sign - "$app"
echo "Made $app"
