{ inputs, ... }:
{
  flake.modules.homeManager.themes-catppuccin =
    { inputs, pkgs, ... }:
    {
      catppuccin = {
        enable = true;
        # Match enable explicitly: catppuccin release-26.11 warns until
        # autoEnable is set, and future releases gate enrollment on it.
        autoEnable = true;
        flavor = "frappe";
        accent = "sapphire";
        kitty.enable = true;
        ghostty.enable = true;
        vivaldi.enable = true;
        mangohud.enable = true;
        opencode.enable = true;
        # starship theming is applied via an inlined palette in the host home
        # config (programs.starship.settings) rather than catppuccin.starship,
        # because the catppuccin starship module uses Import-From-Derivation
        # (lib.importTOML on a built source), which breaks `nix flake check
        # --no-build` (the lint-staged pre-commit hook). Keep it off here.
        starship.enable = false;
      };
    };
}
