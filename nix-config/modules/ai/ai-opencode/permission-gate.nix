# homelab permission-gate plugin — home-manager side (docs/permission-gates.md).
#
# Deploys permission-gate-plugin.js into opencode's GLOBAL config plugin
# directory (~/.config/opencode/plugin/), which opencode auto-discovers at
# server start (vendored v2.1.4 plugin/source-directory.ts: names =
# ["plugin","plugins"]; discover() accepts .js/.ts files AND symlinks to
# files — home.file creates a store symlink, which is exactly that; the same
# loader strings exist in the deployed v2.4.1 binary).
#
# WHY A PLUGIN (and not just permissions.nix rules): every T3 thread runs
# runtimeMode "full-access", whose adapter injects a session-level
# { action:"*", resource:"*", effect:"allow" } rule AFTER all HM config rules
# (repos/t3code provider-opencode v2/adapter.ts sessionRules()). opencode
# evaluates with findLast (last match wins), so under T3 the injected
# wildcard outvotes the entire HM permission policy — allowlist, catch-all
# asks, even the sops/sudo denies. The `permission.evaluate` plugin hook
# fires AFTER all rule layers (config + session + savedRules) and its
# returned event.effect/message is authoritative (permission.ts
# evaluateInput :160-177; identical in the deployed v2.4.1 binary), making
# it the one enforcement point that is mode-independent. One HM-deployed
# plugin gates the Controller + all delegates + scheduled tasks through the
# single shared opencode server.
#
# The plugin is INERT until deployed: home-manager switch materializes the
# symlink, and the opencode server (incl. T3's) must restart to load it
# (`systemctl --user restart t3code` for the T3 driver) — runbook §6.
#
# Matcher unit tests live next to the plugin (permission-gate-plugin.test.js;
# `permission-gate-test` devshell command + the `permission-gate` flake
# check in nix-config/checks/permission-gate.nix).
{ ... }:
{
  flake.modules.homeManager.opencode-permission-gate =
    { ... }:
    {
      home.file.".config/opencode/plugin/homelab-permission-gate.js".source = ./permission-gate-plugin.js;
    };
}
