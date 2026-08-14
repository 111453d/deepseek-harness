#!/usr/bin/env bash
# Launch the DeepSeek Harness desktop shell on NixOS/portable-Linux hosts
# where Electron's bundled Chromium cannot find GTK/X11/NSS system libraries.
# Chromium's own nix wrapper injects the same LD_LIBRARY_PATH; this script
# assembles the equivalent set for the Electron binary.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"

LIBS=""
for store_path in \
  /nix/store/bafh2k71bs9ls9vjzkkvpzfzilqqis8c-libglvnd-1.7.0/lib \
  /nix/store/ij05c25c11dissklsp3fiysb8kah7iq5-alsa-lib-1.2.15.1/lib \
  /nix/store/njkxckivma0x8j25pkm990z0vi0v4wdc-at-spi2-core-2.58.2/lib \
  /nix/store/5nbvsm40g4pdl8dyjil3zi426czf39qv-cairo-1.18.4/lib \
  /nix/store/rcp235j37hm37z95gbycan2l1afp2fbg-cups-2.4.16-lib/lib \
  /nix/store/jh07azrfyi3x24x4cwm3q8abxnj6m9wd-dbus-1.14.10-lib/lib \
  /nix/store/p5gjx03bq07a80zqibfi35yrryg5d74f-expat-2.7.3/lib \
  /nix/store/28sadwrjw8vpr7hk2rv52j24fh5m6961-mesa-libgbm-25.1.0/lib \
  /nix/store/fgzpllmvbk3l258j0f3ib7k44lksbqnp-glib-2.86.3/lib \
  /nix/store/cg89xd93ldyjwxjw05zzpgs1yr3nzj9c-gtk+3-3.24.51/lib \
  /nix/store/3iv98an4l2ahchp972zi80sr64vkwiyb-nspr-4.38.2/lib \
  /nix/store/3nk9r14756spfafgji1prgxf9qhixxf6-nss-3.112.3/lib \
  /nix/store/pv79l02aklsd6sjh9wxrs9ip3k0a5rln-pango-1.57.0/lib \
  /nix/store/j03k2ixa399jyadfkgcjvsl1sid6yli6-systemd-minimal-libs-258.3/lib \
  /nix/store/0iwk3dvbzgdhd05zxys60n0ba413kcxn-libx11-1.8.12/lib \
  /nix/store/wi2ryivmdlgfh7r2hmsj70r5dnrrw5bc-libxcb-1.17.0/lib \
  /nix/store/brmdgxgr1j4l92smf07ay1af9x17pvvy-libxcomposite-0.4.6/lib \
  /nix/store/szvs897gk3a6pvv02hbpf6ixx2c4lv5l-libxdamage-1.1.6/lib \
  /nix/store/56n8all0668rxns0pcszrdz44cx7wsgn-libxext-1.3.6/lib \
  /nix/store/sk07aw3nnfhgh77cwk7824y99kpdhdik-libxfixes-6.0.2/lib \
  /nix/store/ni6pwnn5cg4mwm2fkmqrm2bzjvj16b64-libxkbcommon-1.11.0/lib \
  /nix/store/64c50fvn61nfnz21gjh81qq216nacbgr-libxrandr-1.5.4/lib \
  ; do
  [ -d "$store_path" ] && LIBS="${LIBS:+$LIBS:}$store_path"
done

export LD_LIBRARY_PATH="${LIBS:+$LIBS:}${LD_LIBRARY_PATH:-}"
# Chromium-family sandboxes need a user namespace in containers; the harness
# desktop shell talks only to the local backend, so disabling is safe here.
export ELECTRON_DISABLE_SANDBOX=1
# Software GL: hosts without a usable GPU/driver stack (common on NixOS
# without the full mesa set) otherwise hit "GPU process isn't usable".
export LIBGL_ALWAYS_SOFTWARE=1

cd "$REPO_ROOT/apps/electron"
exec pnpm start "$@"
