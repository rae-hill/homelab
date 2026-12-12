{ inputs, ... }:
{
  flake.modules.homeManager.opencode-program =
    { pkgs, pkgs-unstable, ... }:
    {
      imports = with inputs.self.modules.homeManager; [
        opencode-formatter
        opencode-mcp
        opencode-permissions
        opencode-permission-gate
        opencode-theme
        opencode-web
        opencode-providers
        opencode-agent-git
      ];

      programs.opencode = {
        enable = true;
        package = pkgs-unstable.opencode;
      };
    };
}
