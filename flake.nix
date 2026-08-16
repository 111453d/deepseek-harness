{
  description = "DeepSeek Harness development environment (Electron desktop shell runtime)";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };
  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      # Shared libraries Electron's bundled Chromium needs at runtime. The
      # repo's node_modules electron is a plain binary without patchelf, so
      # the shell exports LD_LIBRARY_PATH instead of wrapping the binary.
      electronRuntime = with pkgs; [
        glib
        libgbm
        gtk3
        at-spi2-core
        cairo
        pango
        gdk-pixbuf
        nss
        nspr
        libxkbcommon
        libx11
        libxcb
        libxcomposite
        libxdamage
        libxext
        libxfixes
        libxrandr
        libGL
        libglvnd
        mesa
        alsa-lib
        cups
        dbus
        expat
        systemdLibs
        fontconfig
      ];
    in {
      devShells.${system}.default = pkgs.mkShell {
        packages = with pkgs; [
          nodejs_24
          pnpm
        ];
        # Exported as derivation env so nix-direnv (which skips shellHook)
        # still carries them into the loaded shell.
        LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath electronRuntime;
        ELECTRON_DISABLE_SANDBOX = "1";
        LIBGL_ALWAYS_SOFTWARE = "1";
        shellHook = ''
          export LD_LIBRARY_PATH="${pkgs.lib.makeLibraryPath electronRuntime}:$LD_LIBRARY_PATH"
        '';
      };
    };
}
