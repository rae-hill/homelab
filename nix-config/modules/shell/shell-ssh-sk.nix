# FIDO2 security-key (YubiKey 5C Nano, serial 34699974) support for the
# workstation's SSH + git-signing workflow — home-manager side.
#
# The Nano's sk-ssh-ed25519 key is enrolled with `-O verify-required`
# (docs/nano-yubikey-ssh-enrollment.md), so every private-key operation —
# github.com SSH auth and `ssh-keygen -Y sign` commit signing — needs the
# FIDO2 PIN. Both the owner's interactive terminals AND agent shells
# (opencode/T3 children run `zsh -c` with no TTY) must be able to supply it
# non-interactively:
#
#   * SSH_ASKPASS points at a nix-built script that prints the PIN from a
#     sops-nix user secret (declared below, provisioned at live enrollment);
#   * SSH_ASKPASS_REQUIRE=force makes ssh/ssh-keygen use askpass for ALL
#     passphrase input regardless of TTY or DISPLAY (man ssh ENVIRONMENT) —
#     one consistent behavior for owner and agents, no X11 needed;
#   * the script only answers prompts containing "PIN" (sk prompts are
#     "Enter PIN for …") and exits non-zero otherwise, so ssh falls back to
#     the terminal for unrelated passphrase prompts instead of leaking the
#     FIDO PIN into them.
#
# Why sessionVariables is enough: HM writes them to hm-session-vars.sh, which
# ~/.zshenv sources — zsh reads .zshenv for EVERY invocation kind, including
# the non-interactive `zsh -c` that opencode's shell tool spawns (opencode
# resolves $SHELL=zsh here; verified live: CA_URL/SSH_AUTH_SOCK from
# sessionVariables are present in agent shells). Note the systemd user
# environment already carries a GNOME/seahorse SSH_ASKPASS — the .zshenv
# export overrides it inside shells; GUI apps keep the seahorse behavior.
#
# PIN secret (LIFELINE class, docs/secretspec-migration-plan.md §6): local
# sops storage only — workstation git auth/signing must keep working while
# any external SaaS is down; 1Password holds a human backup copy only
# (runbook step 4b). The encrypted file
# system-configs/nixos/secrets/ssh-sk.yaml is created at live enrollment
# (sops is denied to agents): until it exists in the git tree, the sops
# declaration below is inert — sops-nix validates sopsFile existence at eval
# time — and the askpass script fails cleanly with a readable error.
{ inputs, config, ... }:
let
  # Captured at the flake-parts level (`constants` is not part of the
  # home-manager module system) — same pattern as ai-t3code/service.nix.
  mkScript = config.constants.shell.mkScript;

  # pkgs -> derivation, so the same spec serves the HM module below and the
  # repo-wide ShellCheck gate registry (nix-config/lib/shell.nix).
  askpassSpec =
    pkgs:
    mkScript pkgs {
      name = "ssh-sk-askpass";
      runtimeInputs = [ pkgs.coreutils ];
      text = ''
        # SSH_ASKPASS helper feeding the YubiKey 5C Nano FIDO2 PIN to
        # ssh/ssh-keygen security-key operations. See
        # nix-config/modules/shell/shell-ssh-sk.nix and
        # docs/nano-yubikey-ssh-enrollment.md.
        #
        # Only answers prompts that ask for a PIN; exits non-zero for
        # anything else so ssh falls back to the terminal/TTY rather than
        # receiving the FIDO PIN for an unrelated passphrase prompt.
        prompt="''${1:-}"
        pin_file="''${SSH_SK_PIN_FILE:-$HOME/.config/sops-nix/secrets/ssh_sk_pin}"

        case "$prompt" in
          *PIN*) ;;
          *) exit 1 ;;
        esac

        if [[ ! -r "$pin_file" ]]; then
          echo "ssh-sk-askpass: PIN file not readable: $pin_file" >&2
          exit 1
        fi

        tr -d '\r\n' < "$pin_file"
      '';
    };
in
{
  # ShellCheck gate coverage (checks/shellcheck.nix builds every entry).
  flake.lintedShellScripts = [ askpassSpec ];

  flake.modules.homeManager.shell-ssh-sk =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      sopsFile = ../../system-configs/nixos/secrets/ssh-sk.yaml;
      hasPinFile = builtins.pathExists sopsFile;
      askpass = askpassSpec pkgs;
    in
    {
      # Gate on the encrypted file existing in the git tree: sops-nix checks
      # sopsFile with builtins.pathExists at eval time, and activation would
      # fail trying to decrypt a missing file. The runbook creates the file
      # (`sops nix-config/system-configs/nixos/secrets/ssh-sk.yaml`, key
      # `ssh_sk_pin`) at live enrollment.
      sops.secrets = lib.optionalAttrs hasPinFile {
        ssh_sk_pin = {
          inherit sopsFile;
          # Defaults: ~/.config/sops-nix/secrets/ssh_sk_pin (sops-nix HM
          # defaultSecretsDir), mode 0400, owner = the HM user (jacob) —
          # readable by the owner's interactive shells and by agent shells
          # alike (agents run AS jacob).
        };
      };

      home.sessionVariables = {
        SSH_ASKPASS = lib.getExe askpass;
        SSH_ASKPASS_REQUIRE = "force";
        # Prefer the live sops path so drift is impossible; the literal is
        # sops-nix's deterministic HM default for the pre-enrollment state.
        SSH_SK_PIN_FILE =
          if hasPinFile then
            config.sops.secrets.ssh_sk_pin.path
          else
            "/home/jacob/.config/sops-nix/secrets/ssh_sk_pin";
      };

      # Callable by name for manual testing (`ssh-sk-askpass "Enter PIN for
      # authenticator: "`).
      home.packages = [ askpass ];
    };
}
