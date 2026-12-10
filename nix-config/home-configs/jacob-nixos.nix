{ inputs, config, ... }:
let
  hm = inputs.self.modules.homeManager;
  # Port/URL facts for the opencode web vhost, shared with the NixOS side
  # (features/opencode + service-registry.nix).
  opencodeSvc = config.constants.services.opencode;
in
{
  flake.homeConfigurations."jacob@nixos" = inputs.home-manager.lib.homeManagerConfiguration {
    pkgs = inputs.nixpkgs.legacyPackages.x86_64-linux;
    extraSpecialArgs = {
      inherit inputs;
      pkgs-unstable = import inputs.nixpkgs-unstable {
        system = "x86_64-linux";
        config.allowUnfree = true;
      };
    };
    modules = [
      inputs.catppuccin.homeModules.catppuccin
      inputs.nixvim.homeModules.nixvim
      inputs.sops-nix.homeManagerModules.sops

      hm.desktop-git
      hm.shell-ssh-sk
      hm.nixvim-complete
      hm.vscode
      hm.shell-zsh
      hm.themes-catppuccin
      hm.opencode
      hm.t3code
      hm.rae-shell

      (
        {
          inputs,
          lib,
          config,
          pkgs,
          pkgs-unstable,
          ...
        }:
        let
          identityAgent = "/run/user/1000/ssh-agent";
          # Server-fleet identity: the YubiKey 5C Nano sk key (enrollment:
          # docs/nano-yubikey-ssh-enrollment.md) + its short-lived step-ca SSH
          # user certificate, issued on demand by `deploy-ssh-cert`
          # (modules/deploy/deploy-ssh-cert.nix, docs/morph-deploy-plan.md).
          # Replaces BOTH the retired yk1/yk3 static key files AND the
          # interactive `step ssh proxycommand` browser-OIDC flow. A missing
          # cert file never hard-fails ssh: OpenSSH 10.6p2 ignores an absent
          # CertificateFile and offers the plain key (verified locally), which
          # cert-only servers simply reject.
          nanoSkKey = "~/.ssh/yk_ssh_keys/id_ed25519_sk_nano";
          nanoSkCert = "${nanoSkKey}-cert.pub";
          vivaldi-nvidia = pkgs.vivaldi.override {
            commandLineArgs = [
              "--ozone-platform=x11"
            ];
            enableWidevine = true;
          };

          # Same plugin set and versions as the flake devshell / dprint.json, so
          # opencode's auto-formatter produces identical output to `fmt`.
          dprintPlugins = with pkgs.dprint-plugins; [
            dprint-plugin-typescript
            dprint-plugin-json
            dprint-plugin-markdown
            dprint-plugin-toml
            g-plane-malva
            g-plane-markup_fmt
            g-plane-pretty_yaml
          ];
          dprintPluginPaths = map (p: "${p}/plugin.wasm") dprintPlugins;

          # V2 shell rules match the whole command string; a trailing " *" also
          # matches the bare command with no arguments.
          allowShell =
            cmds:
            map (cmd: {
              action = "shell";
              resource = "${cmd} *";
              effect = "allow";
            }) cmds;
        in
        {
          nixpkgs = {
            overlays = [ ];
            config = {
              allowUnfree = true;
              allowUnfreePredicate = _: true;
            };
          };

          home = {
            username = "jacob";
            homeDirectory = "/home/jacob";
          };

          sops = {
            # opencode's provider modules declare their own secrets (explicit
            # sopsFile → modules/ai/ai-opencode/secrets/nixos.yaml); only the age identity
            # stays here.
            age.keyFile = "/home/jacob/.config/sops/age/keys.txt";
          };

          home.packages = with pkgs; [
            steam
            protonup-ng
            kitty
            prismlauncher
            discord
            proton-vpn
            bolt-launcher
            mullvad-browser
            yubikey-manager
            # GitHub CLI — T3's built-in GitHub integration (PR lookup/linking)
            # requires an authenticated gh ('gh auth login --hostname
            # github.com'); also the general PR-flow CLI. Owner request
            # 2026-12-10.
            gh
            finamp
            freecad-wayland
            httpie
            dmidecode
            popsicle
            google-fonts
            font-awesome
            typst
            pkgs-unstable.kiro-cli
            pkgs-unstable.kiro
            jq
            vlc
            step-cli
            teams-for-linux
            vivaldi-nvidia
            clipboard-jh
            signal-desktop
            libreoffice
            btop
          ];

          dconf = {
            enable = true;
          };

          home.sessionVariables = {
            STEAM_EXTRA_COMPAT_TOOLS_PATHS = "\${HOME}/.steam/root/compatibilitytools.d";
            SSH_AUTH_SOCK = "$XDG_RUNTIME_DIR/ssh-agent";
            EDITOR = "nvim";
            CA_URL = "https://ca.plato-splunk.media";
            CA_FINGERPRINT = "56c220018d0c65d5283d46d7c769eb471c18b2e903b205a9457261b2c52f2392";
          };

          programs.kitty = {
            enable = true;
            enableGitIntegration = true;
            font.name = "victor-mono";
          };

          programs.ghostty = {
            enable = true;
            enableZshIntegration = true;
            settings = {
              font-family = "victor-mono";
            };
          };

          programs.mangohud = {
            enable = true;
            settings = {
              gpu_temp = true;
              gpu_core_clock = true;
              gpu_load_value = true;
              gpu_fan = true;
              cpu_temp = true;
              cpu_mhz = true;
              cpu_load_value = true;
            };
          };

          programs.home-manager.enable = true;

          programs.ssh = {
            enable = true;
            enableDefaultConfig = false;
            settings = {
              "aedilis.plato-splunk.media" = {
                inherit identityAgent;
                user = "admin";
                addKeysToAgent = "yes";
                forwardAgent = true;
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
              };
              "aedilis.neko-bicolor.ts.net" = {
                inherit identityAgent;
                user = "admin";
                addKeysToAgent = "yes";
                forwardAgent = true;
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
              };
              "augustus.plato-splunk.media" = {
                inherit identityAgent;
                user = "jacob";
                forwardAgent = true;
                userKnownHostsFile = "~/.step/known_hosts";
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
                identitiesOnly = false;
              };
              "cicero.plato-splunk.media" = {
                inherit identityAgent;
                user = "jacob";
                forwardAgent = true;
                userKnownHostsFile = "~/.step/known_hosts";
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
                identitiesOnly = false;
              };
              "mini.plato-splunk.media" = {
                inherit identityAgent;
                user = "jacob";
                forwardAgent = true;
                userKnownHostsFile = "~/.step/known_hosts";
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
                identitiesOnly = false;
              };
              # Catch-all for step-CA-managed hosts (the `step ssh config`
              # pattern): check-host verifies the server's HOST certificate
              # against ~/.step/known_hosts, and the nano sk key + its
              # deploy cert are offered. The former proxyCommand here ran the
              # interactive browser-OIDC login on EVERY such connection —
              # removed with the browserless flow (docs/morph-deploy-plan.md).
              "exec \"step ssh check-host %h\"" = {
                inherit identityAgent;
                user = "jacob";
                forwardAgent = true;
                userKnownHostsFile = "~/.step/known_hosts";
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
                identitiesOnly = false;
              };
              "augustus.neko-bicolor.ts.net" = {
                inherit identityAgent;
                user = "jacob";
                addKeysToAgent = "yes";
                forwardAgent = true;
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
              };
              "cicero.neko-bicolor.ts.net" = {
                inherit identityAgent;
                user = "jacob";
                addKeysToAgent = "yes";
                forwardAgent = true;
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
              };
              "praeconinus.neko-bicolor.ts.net" = {
                inherit identityAgent;
                user = "jacob";
                addKeysToAgent = "yes";
                forwardAgent = true;
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
              };
              "mini.neko-bicolor.ts.net" = {
                inherit identityAgent;
                user = "jacob";
                addKeysToAgent = "yes";
                forwardAgent = true;
                identityFile = nanoSkKey;
                certificateFile = nanoSkCert;
              };
              "github.com" = {
                user = "git";
                # GitHub AUTH key: YubiKey 5C Nano (serial 34699974) FIDO2 sk
                # key, TOUCH-REQUIRED + PIN-verified (id_ed25519_sk_nano_auth).
                # Plan B of docs/nano-yubikey-ssh-enrollment.md §8, executed
                # 2026-12-08: GitHub accepts the no-touch key's registration
                # but HANGS on its auth signatures (user-presence enforcement,
                # orgs/community#10593), so auth uses this touch-required key
                # while commit SIGNING stays on the no-touch
                # id_ed25519_sk_nano (programs.git user.signingkey below) —
                # agent signing remains fully headless. PIN is fed
                # non-interactively via SSH_ASKPASS (modules/shell/
                # shell-ssh-sk.nix); the trailing global extraConfig below
                # applies IdentitiesOnly + IdentityAgent none here, so the key
                # file is used directly (agent caching never bypasses the PIN).
                identityFile = "~/.ssh/yk_ssh_keys/id_ed25519_sk_nano_auth";
                # Connection multiplexing: GitHub needs a physical touch per
                # NEW authentication (touch-required sk key). One touch opens
                # a master connection that every later git fetch/push reuses
                # for the ControlPersist window — that is what makes agent git
                # operations practical. mkdir ~/.ssh/sockets (runbook step 3).
                controlMaster = "auto";
                controlPath = "~/.ssh/sockets/github-%C";
                controlPersist = "15m";
              };
              "*" = {
                forwardAgent = false;
                addKeysToAgent = "no";
                compression = false;
                serverAliveInterval = 0;
                serverAliveCountMax = 3;
                hashKnownHosts = false;
                userKnownHostsFile = "~/.ssh/known_hosts";
                controlMaster = "no";
                controlPath = "~/.ssh/master-%r@%n:%p";
                controlPersist = "no";
              };
            };
            extraConfig = ''
              IdentitiesOnly yes
              IdentityAgent none
            '';
          };

          # Git identity + SSH commit signing (per the desktop-git header
          # convention: base settings there, per-user identity/signing here).
          # Signing uses the YubiKey 5C Nano sk key (same key as github.com
          # auth, see the ssh block above): gpg.format=ssh makes git invoke
          # `ssh-keygen -Y sign -f <signingkey> -n git`, the key is
          # no-touch-required, and its verify-required PIN is fed
          # non-interactively via SSH_ASKPASS (modules/shell/shell-ssh-sk.nix)
          # — so agent commits are signed with no human present. gpg itself
          # is NOT installed (the previous hand-edited `gpg.format=openpgp`
          # with no user.signingkey was the broken state this replaces).
          # If signing ever fails (key unplugged, PIN secret missing), git
          # commit fails loudly — surface it; the documented emergency
          # escape is `git -c commit.gpgsign=false commit …`.
          programs.git.settings = {
            user = {
              name = "Jacob Alford";
              email = "violet@rae-hill.dev";
              # Absolute path — git passes the value verbatim to
              # `ssh-keygen -Y sign -f …`.
              signingkey = "/home/jacob/.ssh/yk_ssh_keys/id_ed25519_sk_nano";
            };
            gpg = {
              format = "ssh";
              # Local `git log --show-signature` verification; created at
              # enrollment (runbook step 9).
              ssh.allowedSignersFile = "/home/jacob/.ssh/allowed_signers";
            };
            commit.gpgsign = true;
            # Preserved from the previously-deployed (hand-extended) git
            # config so the kitty difftool setup survives HM activation.
            diff = {
              tool = "kitty";
              guitool = "kitty.gui";
            };
            difftool = {
              prompt = false;
              trustExitCode = true;
              "kitty".cmd = "kitten diff $LOCAL $REMOTE";
              "kitty.gui".cmd = "kitten diff $LOCAL $REMOTE";
            };
          };

          programs.starship = {
            enable = true;
            enableZshIntegration = true;
            # Catppuccin Frappé palette inlined instead of using
            # `catppuccin.starship.enable`. The catppuccin starship module injects
            # the palette via `lib.importTOML "${sources.starship}/frappe.toml"`;
            # which is Import-From-Derivation: it must BUILD the catppuccin-starship
            # source at eval time. That breaks `nix flake check --no-build` (used by
            # the lint-staged pre-commit hook) with "path ... is not valid". Inlining
            # the palette removes the IFD entirely while keeping the identical theme.
            settings = {
              palette = "catppuccin_frappe";
              palettes.catppuccin_frappe = {
                rosewater = "#f2d5cf";
                flamingo = "#eebebe";
                pink = "#f4b8e4";
                mauve = "#ca9ee6";
                red = "#e78284";
                maroon = "#ea999c";
                peach = "#ef9f76";
                yellow = "#e5c890";
                green = "#a6d189";
                teal = "#81c8be";
                sky = "#99d1db";
                sapphire = "#85c1dc";
                blue = "#8caaee";
                lavender = "#babbf1";
                text = "#c6d0f5";
                subtext1 = "#b5bfe2";
                subtext0 = "#a5adce";
                overlay2 = "#949cbb";
                overlay1 = "#838ba7";
                overlay0 = "#737994";
                surface2 = "#626880";
                surface1 = "#51576d";
                surface0 = "#414559";
                base = "#303446";
                mantle = "#292c3c";
                crust = "#232634";
              };
            };
          };

          catppuccin = {
            enable = true;
            flavor = "frappe";
            accent = "sapphire";
            # starship palette is inlined above (see note) to avoid IFD in
            # `nix flake check --no-build`.
            starship.enable = false;
            kitty.enable = true;
            ghostty.enable = true;
            vivaldi.enable = true;
            mangohud.enable = true;
          };

          systemd.user.startServices = "sd-switch";

          home.stateVersion = "24.05";
        }
      )
    ];
  };
}
