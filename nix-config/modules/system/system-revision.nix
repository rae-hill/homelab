# Fleet-wide configuration-revision identity.
#
# Sets `system.configurationRevision` from the flake's own git revision so every
# NixOS host can report WHICH REPO COMMIT it is running. Without it a host only
# knows its nixpkgs revision: `os-release`'s BUILD_ID and `system.nixos.label`
# are both nixpkgs-derived (misc/version.nix:46, misc/label.nix:68-75), so
# nothing on the fleet can answer "is this host behind origin/main?" — the exact
# question the deployment dashboard's drift matrix exists to answer, and the
# reason stale hosts (praeconinus, aedilis) went unnoticed for weeks.
#
# nixpkgs consumes the value in three places:
#   - nixos/modules/misc/version.nix:258-261 declares the option;
#   - nixos/modules/installer/tools/tools.nix:62-64 emits it in
#     `nixos-version --json` ONLY when non-null, which is why that key is
#     absent on every host today;
#   - nixos/modules/system/activation/top-level.nix:60 puts it in the toplevel
#     derivation name, making /run/current-system self-describing.
#
# The expression is copied verbatim from the one host that already set it
# (system-configs/mini/programs.nix:26), so it is proven rather than invented.
#
# HONEST LIMITS, both of which a dashboard must handle rather than paper over:
#   - `inputs.self.rev` is null when the flake is evaluated from a DIRTY tree
#     (a local `nixos-rebuild` from a working checkout), so the `dirtyRev`
#     fallback applies and yields a `…-dirty` string that will NOT match a
#     GitHub SHA. Distinguishable, but not comparable.
#   - If both are null (e.g. the flake reached this eval as a `path:` copy with
#     no git metadata) the value degrades to null and the eval still succeeds —
#     nixpkgs then simply omits the key. Never fabricate a revision.
#
# Deliberately NOT added to `system.nixos.tags`: that would change every store
# path on the fleet for cosmetic gain.
#
# mini keeps its own copy of the line because it is nix-darwin and cannot import
# a `flake.modules.nixos.*` module; the two definitions never meet, so there is
# no multiple-definition conflict.
{ inputs, ... }:
{
  flake.modules.nixos.system-revision = { ... }: {
    system.configurationRevision = inputs.self.rev or inputs.self.dirtyRev or null;
  };
}
