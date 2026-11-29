#!/usr/bin/env bash
# Install the WSL2 side of the forensics toolchain.
#
# The plugin itself only orchestrates; the analysis binaries live in WSL. This
# script installs the missing ones and prints a presence table. Idempotent: run
# it again after a distro upgrade.
#
# Usage (from Windows):
#   wsl.exe -u root -e bash tools/wsl-setup.sh
#   wsl.exe -e bash tools/wsl-setup.sh          # uses sudo when needed
#
# Notes:
# - TSK / Volatility 3 / tshark / sqlcipher / jadx / apktool / adb / frida /
#   androguard are expected to come from the distro or their own installers.
#   This script only fills the lightweight gaps: hashcat, john, binwalk,
#   testdisk (photorec), apkid.
# - apkid needs pip; old pip has no --break-system-packages, so fall back to a
#   plain install and let pip decide.
set -u

need_root() { [ "$(id -u)" -eq 0 ] || sudo "$@"; }

echo "# installing apt packages: hashcat john binwalk testdisk"
need_root apt-get update -qq
DEBIAN_FRONTEND=noninteractive need_root apt-get install -y -qq hashcat john binwalk testdisk

if ! command -v apkid >/dev/null 2>&1; then
  echo "# installing apkid (pip)"
  python3 -m pip install -q apkid || python3 -m pip install -q --break-system-packages apkid ||
    echo "!! apkid install failed; APK identification falls back to androguard/aapt"
fi

echo
echo "# presence"
for t in mmls fls icat vol tshark sqlcipher jadx apktool adb frida apkid androguard hashcat john binwalk photorec; do
  printf '%-10s ' "$t"
  command -v "$t" >/dev/null 2>&1 && echo yes || echo no
done

echo
echo "# next: node tools/build-resources.mjs  (refresh resources/local-tools.catalog.json)"