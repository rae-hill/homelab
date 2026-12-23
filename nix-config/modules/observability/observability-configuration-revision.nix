# Fleet configuration-revision metric — the "which commit does this host run?" gauge.
#
# WHY THIS EXISTS. `system.configurationRevision` (modules/system/system-revision.nix)
# makes every host KNOW the repo commit it was built from, but nothing REPORTS it. This
# module publishes that value as a Prometheus info gauge so a Grafana drift matrix can
# compare every host against `origin/main` in ONE PromQL query.
#
# WHY A TEXTFILE COLLECTOR AND NOT A JOURNALD LINE (option A over option B). NixOS
# activation already logs `switching to system configuration /nix/store/…` into the
# journal, and that line reaches Loki on every host with a collector — so a log-line
# variant needs zero new services. It was rejected because a drift matrix is a
# LATEST-VALUE-PER-HOST question, and Loki can only answer it with `last_over_time` over a
# bounded window: once a host's last line ages past Loki's 30d retention the host becomes
# INDISTINGUISHABLE from one that never reported at all — the exact "no data vs unknown"
# confusion this change exists to remove. A gauge has well-defined staleness semantics and
# the identical query keeps working forever. The textfile collector also costs no new
# scrape job on the three hosts that already run node_exporter, and gives a real
# `revision=` label a matrix panel can join on directly.
#
# WHY ACTIVATION AND NOT A TIMER. `system.activationScripts` runs BOTH on every
# `nixos-rebuild switch` AND at every boot: nixos/modules/system/boot/stage-2-init.sh runs
# `$systemConfig/activate` before systemd starts, and activation-script.nix documents
# "executed every time you boot the system or run nixos-rebuild". One mechanism therefore
# gives, with no timer and no extra unit:
#   - reboot survival — every boot rewrites the file from the BOOTED generation;
#   - rollback correctness — `nixos-rebuild --rollback` activates an older generation,
#     whose own embedded activation script writes ITS revision, so the gauge follows the
#     rollback instead of reporting the newest build ever produced;
#   - the ACTIVE generation rather than the one being built, because activation IS the act
#     of switching to it.
# A timer was rejected: it self-heals a lost file but will happily rewrite a value after
# the machine has booted a different generation, and it only fires on a schedule.
#
# THE EXPOSITION TEXT IS BUILT AT EVAL TIME. `system.configurationRevision` is known when
# the system is built, so the .prom body is a pure store path (`pkgs.writeText`) and the
# activation step only installs it. No runtime string building, no quoting/injection
# surface from an arbitrary revision value, and the exact bytes are inspectable with
# `nix eval` before anything is deployed.
#
# HONEST FAILURE MODES (a dashboard must show these, not paper over them):
#   - dirty tree -> configurationRevision is "<sha>-dirty". Reported VERBATIM, so it never
#     compares equal to a GitHub SHA, plus `state="dirty"` says why. Never trimmed to a
#     clean-looking SHA.
#   - null       -> revision="unknown", state="unknown", and the series still exists with
#     value 1. Emitting NOTHING would make "this host cannot report a revision" look like
#     "this host is absent from the scrape" — different facts, different fixes.
#
# praeconinus is deliberately absent (no collector at all — owner decision), so it has no
# series here; its absence in the matrix is itself the signal that it is unmonitored.
{ config, ... }@topLevel:
let
  scriptName = "homelab-configuration-revision-writer";

  # Static on purpose: the source path and destination directory arrive as ARGUMENTS, so
  # this text has no per-host interpolation, is identical everywhere, and can be linted
  # at flake level without evaluating a host.
  #
  # The rename is what makes a scrape unable to observe a half-written line; the temp name
  # deliberately does not end in `.prom` so node_exporter's directory glob skips it.
  scriptText = ''
    set -euo pipefail

    if [ "$#" -ne 2 ]; then
      echo "usage: $0 <revision.prom> <textfile-dir>" >&2
      exit 2
    fi

    src="$1"
    dir="$2"
    dest="$dir/homelab_configuration_revision.prom"

    # `install -d`, not a tmpfiles-only directory: activation runs BEFORE
    # systemd-tmpfiles-setup at boot, so on a freshly bootstrapped host the directory
    # would not exist yet and the very first activation would fail.
    install -d -m 0755 "$dir"

    tmp="$dir/.homelab_configuration_revision.prom.tmp"
    install -m 0644 "$src" "$tmp"
    mv -f "$tmp" "$dest"
  '';

  # Prometheus exposition label escaping (backslash, double quote, newline). The value is a
  # git revision in practice, but a single unescaped quote would make the whole textfile
  # unparseable and silently drop EVERY metric in it.
  escapeLabel = s: builtins.replaceStrings [ "\\" "\"" "\n" ] [ "\\\\" "\\\"" "\\n" ] s;
in
{
  # ShellCheck the writer through the repo gate. A bare `nix flake check` only EVALUATES
  # hosts, so registering this spec is what makes `checks.shellcheck` actually build the
  # script and run its checkPhase. Built from the spec's own pkgs, so no host eval is
  # forced just to lint a static script.
  flake.lintedShellScripts = [
    (
      pkgs:
      topLevel.config.constants.shell.mkScript pkgs {
        name = scriptName;
        runtimeInputs = [ pkgs.coreutils ];
        text = scriptText;
      }
    )
  ];

  flake.modules.nixos.configuration-revision-metric =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      cfg = config.services.configuration-revision-metric;

      revision = config.system.configurationRevision;
      isDirty = revision != null && lib.hasSuffix "-dirty" revision;
      state =
        if revision == null then
          "unknown"
        else if isDirty then
          "dirty"
        else
          "clean";

      # One info metric. `host` is explicit (rather than leaning on the scrape's
      # `instance`/`job`) because the fleet's node_exporter jobs are named differently per
      # host (`node`, `cicero-node`, `aedilis-node`, …) and a matrix panel must not depend
      # on that. Value is always 1; the revision lives in a label because a SHA is not a
      # number and must never be coerced into one.
      exposition = ''
        # HELP homelab_configuration_revision_info Repo commit the currently active NixOS generation was built from (system.configurationRevision). Always 1; the revision is carried in the `revision` label and its trustworthiness in `state`.
        # TYPE homelab_configuration_revision_info gauge
        homelab_configuration_revision_info{host="${escapeLabel config.networking.hostName}",revision="${
          escapeLabel (if revision == null then "unknown" else revision)
        }",state="${state}"} 1
      '';

      expositionFile = pkgs.writeText "homelab_configuration_revision.prom" exposition;

      writer = topLevel.config.constants.shell.mkScript pkgs {
        name = scriptName;
        runtimeInputs = [ pkgs.coreutils ];
        text = scriptText;
      };
    in
    {
      options.services.configuration-revision-metric = {
        enable = lib.mkEnableOption "Publishing the repo revision as a Prometheus textfile metric";

        directory = lib.mkOption {
          type = lib.types.path;
          default = "/var/lib/node-exporter/textfile";
          description = ''
            node_exporter textfile-collector directory. Must match the
            `--collector.textfile.directory` flag this module adds to
            `services.prometheus.exporters.node.extraFlags`.
          '';
        };

        # Internal, read-only: the exact bytes installed at activation. Exists so the
        # rendered exposition can be inspected with `nix eval` (and asserted in CI)
        # instead of only being visible on a deployed host at
        # /var/lib/node-exporter/textfile/homelab_configuration_revision.prom.
        _exposition = lib.mkOption {
          type = lib.types.lines;
          readOnly = true;
          internal = true;
          default = exposition;
          description = "Rendered Prometheus exposition text for this host (inspection only).";
        };
      };

      config = lib.mkIf cfg.enable {
        # Fail closed at eval time rather than writing a .prom file no exporter will ever
        # read. A host that enables this module without node_exporter is a configuration
        # mistake, not a host that silently reports nothing.
        assertions = [
          {
            assertion = config.services.prometheus.exporters.node.enable;
            message = "services.configuration-revision-metric requires services.prometheus.exporters.node.enable — the textfile collector lives in node_exporter.";
          }
        ];

        services.prometheus.exporters.node = {
          # `textfile` is enabled by default in node_exporter 1.x, but naming it keeps the
          # dependency explicit if that default ever changes. List options concatenate, so
          # a host's own enabledCollectors (systemd, processes) are preserved.
          enabledCollectors = [ "textfile" ];
          extraFlags = [ "--collector.textfile.directory=${cfg.directory}" ];
        };

        # Runs on every switch AND every boot, from the generation being activated.
        system.activationScripts.configuration-revision-metric = {
          text = ''
            ${lib.getExe writer} ${expositionFile} ${cfg.directory}
          '';
          # A dry-activate must not touch the live generation's metric file.
          supportsDryActivation = false;
        };
      };
    };
}
