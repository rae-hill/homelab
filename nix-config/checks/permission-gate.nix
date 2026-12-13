{ ... }:
{
  # permission-gate matcher unit tests as a flake check (pattern:
  # checks/shellcheck.nix). Copies the plugin + its node:test suite (+ the
  # scoped package.json that marks the directory ESM) into the build and runs
  # `node --test` — so `nix flake check` exercises the matcher without any
  # yarn workspace involvement. Manual run: `permission-gate-test` (devshell)
  # or `node --test` inside nix-config/modules/ai/ai-opencode/.
  perSystem =
    { pkgs, ... }:
    let
      src = ../modules/ai/ai-opencode;
    in
    {
      checks.permission-gate =
        pkgs.runCommand "permission-gate-test" { nativeBuildInputs = [ pkgs.nodejs ]; }
          ''
            mkdir -p src
            cp ${src}/package.json src/package.json
            cp ${src}/permission-gate-plugin.js src/permission-gate-plugin.js
            cp ${src}/permission-gate-plugin.test.js src/permission-gate-plugin.test.js
            cd src
            node --test
            touch $out
          '';
    };
}
