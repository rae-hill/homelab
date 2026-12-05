# t3code — managed policy (NixOS side).
#
# /etc/t3code/policy.json (the Linux managed-policy location). The server reads
# it ONLY at startup and REFUSES to start on any schema violation, so this is
# kept minimal and corroborated against the vendored v0.1.8 schema
# (repos/t3code/packages/contracts/src/managedPolicy.ts); after deploy,
# validate with `t3 policy check /etc/t3code/policy.json` and confirm with
# `t3 policy show`.
#
# Decisions (docs/t3code-nixos-plan.md §8): OpenCode is the only allowed
# driver; Nix owns updates (`updates.mode = "off"` — never `t3 update`);
# telemetry off server-side too (the wrapper already defaults
# T3CODE_TELEMETRY_ENABLED=false). The instance pin pre-fills binaryPath to the
# exact store path (locked = false, so it stays user-overridable in Settings);
# pinning the opencode instance also forces serverUrl = "" upstream — always
# the managed local server, never an external opencode server (T3's
# upgrade-and-restart flow for local services is wrong under Nix).
#
# `clients` is deliberately omitted: any clients list without "remote"
# suppresses pairing links, which browsers pairing through the vhost need.
{ inputs, ... }:
{
  flake.modules.nixos.t3code-policy =
    { pkgs-unstable, ... }:
    {
      environment.etc."t3code/policy.json".text = builtins.toJSON {
        schemaVersion = 1;
        organization = "plato-splunk homelab";
        limits = {
          telemetry = false;
          updates.mode = "off";
          providers = {
            allowedDrivers = [ "opencode" ];
            instances.opencode = {
              locked = false;
              binaryPath = "${pkgs-unstable.opencode}/bin/opencode";
            };
          };
        };
      };
    };
}
