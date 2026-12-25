{
  lib,
  stdenv,
  fetchurl,
  makeWrapper,
  autoPatchelfHook,
  alsa-lib,
  at-spi2-atk,
  cairo,
  cups,
  dbus,
  expat,
  gdk-pixbuf,
  glib,
  gtk3,
  libdrm,
  libgbm,
  libGL,
  libpulseaudio,
  libx11,
  libxcb,
  libxcomposite,
  libxdamage,
  libxext,
  libxfixes,
  libxkbcommon,
  libxrandr,
  libxshmfence,
  nspr,
  nss,
  pango,
  systemd,
  vulkan-loader,
}: let
  version = "0.19.0";
  sources = {
    aarch64-darwin = {
      platform = "darwin-arm64";
      hash = "sha256-6kibtkqhuQ7b4ysmPo9+zJ2g4P2jjiAKp+/bPENrbjQ=";
    };
    x86_64-linux = {
      platform = "linux-x64";
      hash = "sha256-kkRmG3kFxS3x1Up7HoZHsxasgeMXPIspcbZXl3LR2ns=";
    };
    aarch64-linux = {
      platform = "linux-arm64";
      hash = "sha256-N4jRXAyAydsl4KzEUyp/JQsMaSB5qMmqpRfEvy0tZE8=";
    };
  };
  source = sources.${stdenv.hostPlatform.system} or (throw "terminal-browser: unsupported system ${stdenv.hostPlatform.system}");
in
  stdenv.mkDerivation {
    pname = "terminal-browser";
    inherit version;

    src = fetchurl {
      url = "https://github.com/zenbu-labs/terminal-browser/releases/download/v${version}/terminal-browser-${source.platform}.tar.gz";
      inherit (source) hash;
    };

    nativeBuildInputs = [makeWrapper] ++ lib.optional stdenv.hostPlatform.isLinux autoPatchelfHook;

    # The Electron libraries nixpkgs' electron-bin links against.
    buildInputs = lib.optionals stdenv.hostPlatform.isLinux [
      alsa-lib
      at-spi2-atk
      cairo
      cups
      dbus
      expat
      gdk-pixbuf
      glib
      gtk3
      libdrm
      libgbm
      libx11
      libxcb
      libxcomposite
      libxdamage
      libxext
      libxfixes
      libxkbcommon
      libxrandr
      libxshmfence
      nspr
      nss
      pango
      (lib.getLib stdenv.cc.cc)
    ];
    # Chromium dlopens these instead of linking them.
    runtimeDependencies = lib.optionals stdenv.hostPlatform.isLinux [libGL libpulseaudio systemd vulkan-loader];

    # The macOS app bundle is code-signed; fixup would rewrite its binaries and break the signature.
    dontFixup = stdenv.hostPlatform.isDarwin;

    installPhase = ''
      runHook preInstall
      mkdir -p $out/lib $out/bin
      # GNU tar unpacks the macOS tarball's AppleDouble entries as ._* files, which break the app's signature.
      find . -name '._*' -delete
      # The CLI links this skill into every agent's home on its first run; the browser tool covers it.
      rm -r skills
      cp -R . $out/lib/terminal-browser
      makeWrapper $out/lib/terminal-browser/bin/terminal-browser $out/bin/terminal-browser \
        --set TERMINAL_BROWSER_NO_TELEMETRY 1 \
        --run '[ "$1" = upgrade ] && { echo "terminal-browser comes from nix; bump nix/terminal-browser.nix to upgrade" >&2; exit 1; }'
      runHook postInstall
    '';

    meta = {
      description = "A real browser that runs inside the terminal";
      homepage = "https://github.com/zenbu-labs/terminal-browser";
      license = lib.licenses.mit;
      platforms = builtins.attrNames sources;
      sourceProvenance = [lib.sourceTypes.binaryNativeCode];
      mainProgram = "terminal-browser";
    };
  }
