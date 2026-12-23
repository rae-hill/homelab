{ inputs, ... }:
{
  flake.modules.nixos.host-nixos-system =
    {
      inputs,
      lib,
      config,
      pkgs,
      ...
    }:
    {
      # Boot (system-boot-systemd — linuxPackages_latest is fine, tied to
      # nixos-26.05), binfmt+quickemu (system-emulation), fonts (system-fonts),
      # qmk/via (desktop-via), networking/DNS (system-networking), locale
      # (system-locale), allowUnfree (system-nix-base), ssh hardening
      # (shell-ssh-*) and the security baseline (system-security-*) all come from
      # modules/ — wired in default.nix. Only nixos-specific settings live here.

      # Bound the number of boot entries kept on the 511 MB ESP (/boot): systemd-boot
      # copies every generation's kernel + initrd there, so without a limit the small
      # FAT32 partition fills and the bootloader install step breaks with "No space
      # left on device". NOTE: configurationLimit = 10 itself comes from
      # system-boot-systemd; this comment only explains why it matters on this host.
      #
      # REMOVED 2026-12-23 (owner decision) — system.autoUpgrade, which read:
      #
      #   system.autoUpgrade = {
      #     enable = true;
      #     dates = "04:00";
      #     flake = inputs.self.outPath;
      #     flags = [ "--update-input" "nixpkgs" ];
      #     allowReboot = false;
      #   };
      #
      # DO NOT re-add it in that shape. `inputs.self.outPath` is a READ-ONLY
      # /nix/store path, and `--update-input` is an operation that WRITES
      # flake.lock. The job ran as root, so the write into the store SUCCEEDED and
      # corrupted the path. Evidence, from the incident that found this:
      # `nix-store --verify-path` reported "path ... was modified"; the one
      # differing file was flake.lock, carrying nixpkgs d2459b10f9 while the
      # committed lock says 64ac961a07; and that file alone had a real mtime of
      # 04:00:15 where every other file in the path had nix's normalized 1970
      # epoch — i.e. it was written after ingestion, at the job's scheduled time.
      #
      # It surfaced as a CI DEPLOY failure rather than a workstation problem:
      # morph's `nix copy` to aedilis hit the hash mismatch and aborted the whole
      # fleet deploy (run 51392436789) for a commit that changed only markdown.
      # Nothing activated, so the fleet stayed healthy — nix's integrity check
      # refused to ship a tree whose lock disagreed with its store path, which is
      # precisely what that check is for.
      #
      # Second, quieter consequence: `--update-input nixpkgs` meant this host ran an
      # UNCOMMITTED nixpkgs revision, drifting from the repo lock independently of
      # every other host. Removing it makes the committed flake.lock the single
      # source of truth for nixpkgs fleet-wide, which also removes a whole class of
      # "why does this host behave differently" confusion.
      #
      # A replacement upgrade mechanism is a deferred owner decision. If one lands,
      # it must operate on a real checkout — never on inputs.self.outPath — and it
      # must not leave that checkout dirty, because a dirty tree trips the
      # homelab-api clean-commit guard and breaks augustus/praeconinus evals.

      networking.hosts = {
        "127.0.0.1" = [
          "opencode.plato-splunk.media"
          "t3.plato-splunk.media"
        ];
        "::1" = [
          "opencode.plato-splunk.media"
          "t3.plato-splunk.media"
        ];
      };

      # Host-specific user tweaks on top of users-human (imported in default.nix).
      users.users.jacob = {
        # Start user@1000 at boot (no graphical login needed) so the opencode-web
        # home-manager user service is reachable from other devices after a reboot.
        linger = true;
        extraGroups = [ "podman" ];
      };
      users.users.rae.extraGroups = [ "podman" ];

      # YubiKey-attested step-ca client-cert renewal (identity-yubikey-client-cert
      # module; docs/yubikey-client-cert-runbook.md). The YubiKey 5C Nano
      # (serial 34699974) lives permanently in this machine; the renewed leaf is
      # re-imported into its PIV slot 9a after every renewal. Enrolled live
      # 2026-12-09 (sops secret present, enable flipped per runbook §8).
      services.yubikey-client-cert = {
        enable = true;
        serial = "34699974";
      };

      # GNOME's smartcard daemon holds a persistent SHARED-mode PC/SC connection
      # to the YubiKey; step-kms-plugin (piv-go v2) hardcodes
      # SCARD_SHARE_EXCLUSIVE (pcsc_unix.go:101), so any live gsd-smartcard
      # connection makes `step ca renew`/bootstrap fail with the misleading
      # "failed to find key with serial number …" (go-piv/piv-go#116). Nothing
      # on this host uses GNOME smartcard integration (browser mTLS will go
      # through opensc/pkcs11-provider instead) — mask the user unit.
      # Diagnosed live 2026-12-09.
      systemd.user.services."org.gnome.SettingsDaemon.Smartcard".enable = false;

      nixpkgs = {
        overlays = [
          (self: super: {
            ctranslate2 = super.ctranslate2.override {
              withCUDA = true;
              withCuDNN = true;
            };
          })
        ];

        config = {
          allowUnfreePredicate =
            pkg:
            builtins.elem (lib.getName pkg) [
              "1password-gui"
              "1password"
            ];
        };
      };

      system.stateVersion = "24.05";
    };
}
