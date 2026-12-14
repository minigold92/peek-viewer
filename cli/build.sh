#!/usr/bin/env bash
# Builds the peek CLI for every platform into ../app/resources/bin/<node platform>-<node arch>/
# (the names Electron and electron-builder use: darwin-arm64, win32-x64, linux-x64, ...).
set -euo pipefail

cd "$(dirname "$0")"
version=${VERSION:-0.5.0}
rm -rf ../app/resources/bin
for target in darwin/arm64 darwin/amd64 windows/amd64 windows/arm64 linux/amd64 linux/arm64; do
  goos=${target%/*}
  goarch=${target#*/}
  case $goos in windows) os=win32 ;; *) os=$goos ;; esac
  case $goarch in amd64) arch=x64 ;; *) arch=$goarch ;; esac
  name=peek
  [[ $goos == windows ]] && name+=.exe
  dir="../app/resources/bin/$os-$arch"
  mkdir -p "$dir"
  GOOS="$goos" GOARCH="$goarch" CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=$version" -o "$dir/$name" .
done
