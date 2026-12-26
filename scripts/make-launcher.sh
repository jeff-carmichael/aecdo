#!/bin/sh
# Builds cli/gui/launcher.exe from scripts/launcher.c (see there): a few KB, no C runtime.
# Needs clang, lld-link and llvm-dlltool (e.g. apt install clang lld llvm).
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf 'LIBRARY kernel32.dll\nEXPORTS\nGetCommandLineW\nCreateProcessW\nCloseHandle\nExitProcess\n' > "$tmp/kernel32.def"
llvm-dlltool -m i386:x86-64 -d "$tmp/kernel32.def" -l "$tmp/kernel32.lib"
clang --target=x86_64-pc-windows-msvc -Os -ffreestanding -fno-stack-protector -c scripts/launcher.c -o "$tmp/launcher.obj"
lld-link /nologo /subsystem:windows /entry:start /nodefaultlib /Brepro /out:cli/gui/launcher.exe "$tmp/launcher.obj" "$tmp/kernel32.lib"
