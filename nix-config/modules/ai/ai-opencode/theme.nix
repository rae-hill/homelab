{ inputs, ... }:
{
  flake.modules.homeManager.opencode-theme =
    { ... }:
    {
      # OpenCode V2 keeps terminal-client settings (theme, ...) in cli.json.
      # Set both theme fields explicitly so the frappe theme does not depend on
      # catppuccin's opencode enrollment; Home Manager merges them into the one
      # generated cli.json (no duplicate xdg.configFile declaration).
      programs.opencode.cli.theme = {
        name = "catppuccin-frappe";
        mode = "dark";
      };
    };
}
