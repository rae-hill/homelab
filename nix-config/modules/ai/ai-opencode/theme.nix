{ inputs, ... }:
{
  flake.modules.homeManager.opencode-theme =
    { ... }:
    {
      # OpenCode V2 keeps terminal-client settings (theme, ...) in cli.json.
      # catppuccin/nix release-26.11 contributes theme.name through
      # programs.opencode.cli; adding mode here merges into the same generated
      # cli.json (a manual xdg.configFile."opencode/cli.json" was a conflicting
      # duplicate definition).
      programs.opencode.cli.theme.mode = "dark";
    };
}
