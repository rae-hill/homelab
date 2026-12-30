# openclaw — user-level OpenClaw AI-agent gateway (darwin, mini).
#
# Runs `openclaw gateway run` as jacob via launchd.user.agents (upstream supports per-user
# LaunchAgents only — no root daemons).
#
# Config model — Nix-rendered BASE + user-owned overrides (replaced the former
# immutable-config layout of copy-at-start + OPENCLAW_NIX_MODE=1):
# - Nix renders the base SECTIONS (gateway, logging, mcp, skills, update) into the
#   store. environment.etc exposes them at /etc/openclaw/base/ (kept for other tooling
#   and docs), and the gateway wrapper SYNCS them as REAL copies into
#   ~/.openclaw/base/*.json5 at every start (openclawBase below).
# - The gateway wrapper SEEDS ~/.openclaw/openclaw.json exactly once (a real file —
#   openclaw avoids symlinked config layouts). The seed $includes each base section by
#   RELATIVE path ("base/gateway.json5", …) and authors the user-owned sections
#   directly; the wrapper never rewrites it afterwards (except the one-time
#   base-include migration described below).
# - Why copies inside the config dir instead of $including /etc/openclaw/base: on
#   nix-darwin, /etc/openclaw/base/X is a DOUBLE symlink chain
#   (/etc/openclaw/base/X → /etc/static/… → /nix/store/…; per-file ln -s in nix-darwin
#   modules/system/etc.nix). The guarded include reader (repos/openclaw v2026.10.5
#   src/config/includes.ts readConfigIncludeFileWithGuards) pins its open to the
#   REALPATH-matched root (/nix/store) while opening the /etc spelling, so macOS
#   rejects it: "Include file failed security checks (regular file, max 2097152 bytes,
#   no hardlinks)". REAL files inside the config dir pass trivially: lexical root =
#   config dir, realpath inside it, regular file, nlink 1.
# - TRADEOFF vs the former read-only /etc design: ~/.openclaw/base/ sits inside the
#   config dir, so the wrapper rewrites the files from Nix at every start — a manual
#   edit survives only until the next gateway start — and openclaw's writer boundary no
#   longer classifies the includes as exterior ("would flatten $include-owned config"
#   no longer fires; write-through would target base/). The copies keep the store's
#   0444 mode, so ordinary writers fail at the OS with a permission error instead; see
#   gatewayWrapper. Treat base/ as read-only; overrides belong in sibling keys in
#   openclaw.json.
# - The user file is LIVE. Sibling keys next to a section's $include deep-merge OVER the
#   base (objects recurse, sibling wins; arrays CONCATENATE — a base array cannot be
#   replaced by a sibling, only by dropping that $include and authoring the section).
#   `openclaw config set`, Control UI saves, and doctor write into this file for every
#   section that is not Nix-owned; gateway.reload.mode is "hybrid" so edits hot-apply.
# - Base changes flow via the restart tie: the wrapper embeds the base derivation path
#   (OPENCLAW_NIX_CONFIG_BASE), so a new base (or new openclawSkills / proton-mail-mcp
#   inputs) changes the launchd plist command → nix-darwin reloads the agent → the
#   wrapper re-syncs ~/.openclaw/base and the gateway re-reads the includes.
# - OPENCLAW_NIX_MODE is deliberately NOT set — it makes the WHOLE config immutable
#   (resolveIsConfigReadOnly, vendored src/config/paths.ts). What we still need without
#   it: service lifecycle stays external (OPENCLAW_SERVICE_REPAIR_POLICY=external, both
#   wrapper and system-wide), and the update-check/auto-apply campaign that Nix mode
#   used to suppress is disabled via base update.json5 (update.checkOnStart=false —
#   the package updates through darwin-rebuild, never self-update; don't run
#   `openclaw update` by hand either). Telemetry rides the update check and is
#   off by default, so it stays silent too.
# - $include caveats verified against vendored v2026.10.5 (src/config/includes.ts,
#   io.read-helpers.ts, include-write-boundary.ts + @openclaw/fs-safe root-file.ts):
#   includes resolve inside the config dir plus OPENCLAW_INCLUDE_ROOTS, and every read
#   is re-validated after realpath resolution and at open time by the fs-safe guarded
#   reader (regular file, ≤ 2 MiB, no hardlinks — rejectHardlinks defaults true). The
#   include targets here are REAL copies inside ~/.openclaw (see the double-symlink
#   diagnosis above), so all checks pass trivially; the file-specific header comments
#   stay anyway (identification, and a safety belt should anything ever $include the
#   /etc/openclaw/base path directly — store auto-optimisation hardlinks byte-identical
#   files). Env substitution (${VAR} secret refs) runs AFTER include resolution, so base
#   sections keep using the wrapper-exported vars. Configs using $include are exempt
#   from openclaw's automatic startup migrations — schema changes on version bumps must
#   be made in this file (as before).
#
# Mutable state (sessions, credentials, workspace) lives in ~jacob/.openclaw. Secrets
# come from sops (/run/secrets, owner jacob) and are exported by the wrapper — the
# config references them via ${VAR} substitution only. Declarative agent skills live in
# the repo-root openclaw-skills/ directory, are packaged into the store (openclawSkills
# below) and wired via the base skills section — see
# .opencode/skills/adding-openclaw-skills.
#
# Config schema is STRICT (unknown keys refuse startup, exit 78); keys verified against
# vendored openclaw v2026.10.5 (repos/openclaw: src/config/zod-schema.root-shape.ts and
# bundled docs gateway/configuration.md, config-gateway.md, configuration/common-tasks.md
# "$include", providers/openrouter.md, config-extensions.md). See docs/openclaw-mini-plan.md
# (D1–D8) for history.
{ ... }:
{
  flake.modules.darwin.openclaw-service =
    {
      inputs,
      lib,
      pkgs,
      pkgs-unstable,
      config,
      ...
    }:
    let
      # Declarative OpenClaw skills — the repo-root openclaw-skills/ directory (one subdir
      # per skill, each with a SKILL.md) copied verbatim into the store and wired into the
      # base config below via skills.load.extraDirs (lowest precedence; workspace/bundled
      # skills win on name collisions). Adding a skill = adding a directory there +
      # redeploying mini; see .opencode/skills/adding-openclaw-skills/SKILL.md. The path
      # must be git-tracked to be visible to flake evaluation.
      openclawSkills = pkgs.runCommand "openclaw-skills" { } ''
        mkdir -p "$out"
        cp -R ${../../../../openclaw-skills}/. "$out/"
        shopt -s nullglob
        found=0
        for d in "$out"/*/; do
          if [ -f "$d/SKILL.md" ]; then
            found=1
          else
            echo "openclaw-skills: $d has no SKILL.md" >&2
            exit 1
          fi
        done
        [ "$found" = 1 ] || { echo "openclaw-skills: no skill directories found" >&2; exit 1; }
      '';

      # Non-secret runtime env for the jellyfin skill, rendered into the base skills
      # section below. OpenClaw injects these into the host agent process for the duration
      # of a run (exec shells inherit them) and they also satisfy the skill's
      # metadata.openclaw.requires.env gating (config-provided env counts —
      # repos/openclaw src/skills/loading/config.ts isSkillEnvRequirementSatisfied).
      # Secrets never go here; they flow through the wrapper's ${VAR} export pattern.
      # NOTE: share layout values are placeholders until verified against the real
      # UNAS-Pro mount on mini — confirm before first deploy.
      skillEnv = {
        JELLYFIN_MOVIE_DIRECTORY = "/Volumes/Media/Jellyfin/movies";
        JELLYFIN_TV_DIRECTORY = "/Volumes/Media/Jellyfin/shows";
        JELLYFIN_MUSIC_DIRECTORY = "/Volumes/Media/Jellyfin/music";
        JELLYFIN_BOOK_DIRECTORY = "/Volumes/Media/Jellyfin/books";
        JELLYFIN_BACKUP_DIRECTORY = "/Volumes/Backup-2"; # placeholder external drive
      };
      skillEnvJson5 = lib.concatStringsSep "\n          " (
        lib.mapAttrsToList (k: v: "${k}: ${builtins.toJSON v},") skillEnv
      );

      # OpenClaw from nixpkgs-unstable SOURCE, with the Control-UI build-stamp mismatch fixed
      # by pinning the build identity env. Why the pin is required (verified against vendored
      # repos/openclaw @ v2026.10.5):
      #   - The gateway refuses to serve the Control UI when dist/control-ui/index.html's stamp
      #     disagrees with dist/build-info.json's buildId ("Stale Control UI assets",
      #     src/infra/control-ui-assets.ts:332-334).
      #   - `pnpm build` (scripts/write-build-info.ts) and `pnpm ui:build` (scripts/ui.mts →
      #     resolveBuildIdentityEnvironment) each fall back to new Date() when no identity env
      #     is set — in the Nix sandbox they stamp DIFFERENT wall-clock ids minutes apart
      #     (and the ui.mts reuse path fails on `existing.commit !== buildEnv.GIT_COMMIT`
      #     because the sandbox has no git). Result: stock nixpkgs openclaw's Control UI is
      #     permanently "stale".
      #   - Both sides honor GIT_COMMIT (full 40-hex) + OPENCLAW_BUILD_TIMESTAMP (ISO-8601 UTC)
      #     via the SAME normalizer (ui/src/build-info-normalizers.ts), so pinning them yields
      #     identical buildIds — the way upstream CI builds releases. Values = the official
      #     v2026.10.5 release identity (tag commit + published build-info builtAt), making our
      #     build-info byte-equivalent to the npm artifact's.
      # On version bump: set GIT_COMMIT to the new tag's full sha
      # (`git ls-remote https://github.com/openclaw/openclaw.git 'refs/tags/vX^{}'`) and
      # OPENCLAW_BUILD_TIMESTAMP to the published artifact's builtAt (npm registry
      # openclaw-<ver> tarball → dist/build-info.json) — or any fixed valid ISO timestamp
      # (consistency between the two phases is what matters).
      # Fallback if a future bump breaks the source path: flake package `openclaw-npm`
      # (modules/ai/ai-openclaw/package.nix) wraps the published npm artifact — validated working.
      openclaw = pkgs-unstable.openclaw.overrideAttrs (prev: {
        env = (prev.env or { }) // {
          GIT_COMMIT = "1b58cb9a1b4f4353e1add63c8506db4d890962e8"; # tag v2026.10.5
          OPENCLAW_BUILD_TIMESTAMP = "2026-10-18T17:23:40.943Z"; # official release builtAt
        };
      });
      protonMailMcp = inputs.self.packages.aarch64-darwin.proton-mail-mcp;

      # 1Password MCP server for mini — the community SA-token server
      # (@takescake/1password-mcp, packaged in modules/ai/mcp-1password/package.nix):
      # the official desktop-app relay cannot run headless, and a service-account
      # token is the only auth 1Password offers without the app. Gated OFF until the
      # owner provisions the homelab-mini vault + service account and stores the
      # token in modules/ai/ai-openclaw/secrets/mini.yaml under the key
      # op_service_account_token — sops-nix FAILS ACTIVATION on a declared secret
      # whose key is missing from the yaml, so flip this only after the sops key
      # exists. Full runbook: docs/1password-agent-integration.md.
      onepasswordMcpEnabled = false;
      onepasswordMcpSa = inputs.self.packages.aarch64-darwin.onepassword-mcp-sa;

      # Re-indent the gated mcp.json5 block so it lines up with its sibling
      # server entries: Nix strips a nested ''…'' literal's common indent, and
      # an interpolation result is spliced into the outer heredoc verbatim.
      indent4 =
        s:
        lib.concatMapStringsSep "\n" (line: if line == "" then line else "    " + line) (
          lib.splitString "\n" s
        );

      onepasswordMcpJson5 = lib.optionalString onepasswordMcpEnabled (indent4 ''
        // 1Password — community @takescake/1password-mcp (SA-token auth; the official
        // desktop-app relay cannot run headless). Gated by onepasswordMcpEnabled in
        // modules/ai/ai-openclaw/service.nix; provisioning runbook:
        // docs/1password-agent-integration.md. The token reaches the rendered config
        // only as an env substitution resolved from the gateway process env (wrapper
        // exports it from sops).
        "1password": {
          command: "${onepasswordMcpSa}/bin/1password-mcp",
          env: {
            OP_SERVICE_ACCOUNT_TOKEN: "''${OP_SERVICE_ACCOUNT_TOKEN}",
            // Second fence on top of the SA's own vault scoping (1Password web UI):
            // the server refuses vaults outside this list even if the token could
            // reach them. Vault naming per docs/secretspec-migration-plan.md §4.4.
            OP_MCP_ALLOWED_VAULTS: "homelab-mini",
          },
          // Conservative allowlist: metadata browsing + secret PROVISIONING only.
          // Deliberately excludes value-revealing tools (item_get/password_read/
          // op_run can put plaintext in model context) and destructive ones
          // (item_delete/item_archive) — openclaw is an autonomous gateway.
          // Owner-tunable; tool semantics: github.com/CakeRepository/1Password-MCP.
          toolFilter: { include: [
            "vault_list",
            "item_list",
            "item_lookup",
            "op_check_ref",
            "note_create",
            "password_create",
            "password_update",
            "item_edit",
          ] },
        },
      '');

      # Grafana MCP server for mini — mcp-grafana (nixpkgs-unstable) wrapped
      # READ-ONLY by flake package `mcp-grafana` (modules/ai/mcp-grafana/package.nix:
      # --disable-write + curated diagnosis categories + GRAFANA_URL baked in),
      # giving the gateway dashboards/Prometheus/Loki/Tempo/alerting READ access
      # for diagnosing production issues. Gated OFF until the owner creates the
      # `agents-mcp` Grafana service account (Viewer role) and stores the token in
      # modules/ai/ai-openclaw/secrets/mini.yaml under the key `grafana_sa_token`
      # — sops-nix FAILS ACTIVATION on a declared secret whose key is missing
      # from the yaml, so flip this only after the sops key exists. Full
      # runbook: docs/grafana-mcp.md.
      grafanaMcpEnabled = false; # flip to true AFTER the sops key exists (docs/grafana-mcp.md)
      grafanaMcp = inputs.self.packages.aarch64-darwin.mcp-grafana;

      grafanaMcpJson5 = lib.optionalString grafanaMcpEnabled (indent4 ''
        // Grafana — mcp-grafana read-only wrapper (flake package modules/ai/
        // mcp-grafana: --disable-write + curated categories; GRAFANA_URL baked in).
        // Gated by grafanaMcpEnabled in modules/ai/ai-openclaw/service.nix;
        // provisioning runbook: docs/grafana-mcp.md. The service-account token
        // reaches the rendered config only as an env substitution resolved from
        // the gateway process env (wrapper exports it from sops).
        "grafana": {
          command: "${grafanaMcp}/bin/mcp-grafana",
          env: {
            GRAFANA_SERVICE_ACCOUNT_TOKEN: "''${GRAFANA_SERVICE_ACCOUNT_TOKEN}",
          },
          // Second fence on top of the wrapper's server-side read-only scoping
          // (--disable-write): the exact 38 tools mcp-grafana v2.3.0 registers
          // under the wrapper's flags (tools/list verified 2026-12-06). All are
          // read/diagnosis: dashboard + datasource browsing, PromQL/LogQL/
          // TraceQL queries, alert rule/silence/routing READS, annotation reads,
          // docs search, deeplinks, and identity (user_info). Re-enumerate
          // after a version bump (docs/grafana-mcp.md §Caveats).
          toolFilter: { include: [
            "alerting_manage_routing",
            "alerting_rules_read",
            "alerting_silences_read",
            "analyze_loki_labels",
            "check_datasources_health",
            "diff_tempo_traces",
            "generate_deeplink",
            "get_annotation_tags",
            "get_annotations",
            "get_dashboard_by_uid",
            "get_dashboard_panel_queries",
            "get_dashboard_property",
            "get_dashboard_summary",
            "get_datasource",
            "get_doc",
            "get_tempo_trace",
            "get_tempo_traceql_docs",
            "list_dashboard_versions",
            "list_datasources",
            "list_loki_label_names",
            "list_loki_label_values",
            "list_prometheus_label_names",
            "list_prometheus_label_values",
            "list_prometheus_metric_metadata",
            "list_prometheus_metric_names",
            "list_tempo_attribute_names",
            "list_tempo_attribute_values",
            "query_loki_logs",
            "query_loki_patterns",
            "query_loki_stats",
            "query_prometheus",
            "query_prometheus_histogram",
            "query_tempo_metrics",
            "search_dashboards",
            "search_docs",
            "search_folders",
            "search_tempo_traces",
            "user_info",
          ] },
        },
      '');

      # Planka MCP server for mini — first-party Effect-TS stdio server
      # (packages/planka-mcp; modules/ai/mcp-planka) for ticket management. Gated OFF
      # until the owner provisions the Planka agent API key in
      # modules/ai/ai-openclaw/secrets/mini.yaml under `planka_agent_api_key`.
      # Runbook: docs/planka-mcp.md.
      plankaMcpEnabled = false;
      plankaMcp = inputs.self.packages.aarch64-darwin.planka-mcp;

      plankaMcpJson5 = lib.optionalString plankaMcpEnabled (indent4 ''
        // Planka — first-party ticket management MCP server. Gated by
        // plankaMcpEnabled in modules/ai/ai-openclaw/service.nix; provisioning
        // runbook: docs/planka-mcp.md. Only the credential PATH reaches the gateway
        // env; the server reads PLANKA_API_KEY_FILE at startup.
        "planka": {
          command: "${plankaMcp}/bin/planka-mcp",
          env: {
            PLANKA_BASE_URL: "https://planka.plato-splunk.media/api",
            PLANKA_API_KEY_FILE: "''${PLANKA_API_KEY_FILE}",
          },
          // Conservative allowlist: all read + ticket-progress write tools from
          // packages/planka-mcp (no delete/admin/project or webhook tools exist).
          toolFilter: { include: [
            "list_projects",
            "get_board",
            "list_cards",
            "get_card",
            "list_comments",
            "list_users",
            "list_board_actions",
            "list_card_actions",
            "get_task_list",
            "create_card",
            "update_card",
            "move_card",
            "add_comment",
            "create_task_list",
            "add_task",
            "update_task",
            "add_card_label",
            "remove_card_label",
            "assign_card",
            "unassign_card",
            "claim_card",
          ] },
        },
      '');

      # Nix-managed BASE config sections, rendered into the store under
      # /etc/openclaw/base (environment.etc below — kept for other tooling and docs) and
      # SYNCED by the gateway wrapper as real copies into ~/.openclaw/base/, which the
      # user-owned ~/.openclaw/openclaw.json $includes by relative path ("base/X.json5").
      # Copies instead of /etc include reads: on nix-darwin the /etc path is a double
      # symlink chain into the store, which the guarded include reader rejects on macOS
      # ("failed security checks") — files inside the config dir pass trivially. See the
      # module header for the full diagnosis and the user-writable tradeoff (a base/ edit
      # survives only until the next gateway start, which rewrites from Nix).
      #
      # The files live in ~/.openclaw (not the store) at read time, so the hardlink
      # rejection no longer applies; the store-unique file headers stay as identification
      # and a safety belt (never $include the /etc spelling directly — nix store
      # auto-optimisation hardlinks byte-identical files and the guarded reader rejects
      # nlink > 1).
      #
      # JSON5, comments allowed (// only, never #). Secrets are NEVER rendered here —
      # only ${VAR} env substitution (uppercase names; wrapper exports them; inside the
      # heredoc strings below they are written ''${VAR} to escape Nix interpolation).
      openclawBase = pkgs.runCommand "openclaw-config-base" { } ''
        mkdir -p "$out"

        cat > "$out/gateway.json5" <<'EOF'
        // openclaw-config-base gateway.json5 — Nix-managed gateway section
        // (nix-config modules/ai/ai-openclaw/service.nix). Do not edit; change Nix.
        // Override from ~/.openclaw/openclaw.json via sibling keys next to $include.
        {
          mode: "local",
          port: 18789,
          bind: "loopback", // WS control + Control UI on 127.0.0.1 only; Caddy fronts it
          // Reverse-proxy requirements (verified vs v2026.10.5 docs: gateway/security/
          // network-exposure.md, config-gateway.md, rate-limiting.md):
          // - trustedProxies: without it, same-host proxy traffic gets 403
          //   proxy_attribution_required (loopback socket + XFF from unlisted proxy).
          // - publicOrigin: feeds controlUi.allowedOrigins — plato-splunk.media is NOT in
          //   the auto-accepted set (loopback/RFC1918/.ts.net/.local/CGNAT), so browser
          //   origin checks would reject the vhost without it.
          publicOrigin: "https://openclaw.plato-splunk.media",
          trustedProxies: ["127.0.0.1"],
          auth: { mode: "token" }, // token supplied via OPENCLAW_GATEWAY_TOKEN env;
          // NOT trusted-proxy mode: our Caddy is a plain TLS terminator, not identity-aware
          // (docs: "When NOT to use trusted-proxy"). /v1/* bearer = full operator access —
          // treat the vhost as admin-grade exposure on the tailnet.
          reload: { mode: "hybrid" }, // user edits hot-apply; restarts only when critical
        }
        EOF

        cat > "$out/logging.json5" <<'EOF'
        // openclaw-config-base logging.json5 — Nix-managed logging section
        // (nix-config modules/ai/ai-openclaw/service.nix). Do not edit; change Nix.
        {
          file: "/Users/jacob/Library/Logs/openclaw/gateway.log",
        }
        EOF

        cat > "$out/mcp.json5" <<'EOF'
        // openclaw-config-base mcp.json5 — Nix-managed MCP servers (nix-config
        // modules/ai/ai-openclaw/service.nix). Do not edit; change Nix. Bearer/credential
        // placeholders below are openclaw env substitutions resolved from the gateway
        // process env at read time (wrapper exports them from sops).
        {
          servers: {
            kagi: {
              url: "https://mcp.kagi.com/mcp",
              transport: "streamable-http",
              headers: { Authorization: "Bearer ''${KAGI_API_KEY}" },
              requestTimeoutMs: 20000,
              toolFilter: { include: ["kagi_search_fetch", "kagi_extract"] },
            },
            protonmail: {
              command: "${protonMailMcp}/bin/proton-mail-mcp",
              env: {
                PROTON_BRIDGE_USERNAME: "''${PROTON_BRIDGE_USERNAME}",
                PROTON_BRIDGE_PASSWORD: "''${PROTON_BRIDGE_PASSWORD}",
                // Read + label (jacob 2026-11-09). Whitelist = exact Proton label names
                // (case-sensitive, comma-separated; spaces OK, slashes/NUL rejected at
                // startup). Enforced 3x: tool visibility gates, handler checks, IMAP layer —
                // see packages/proton-mail-mcp + docs/openclaw-mini-plan.md.
                PROTON_MCP_OPERATIONS: "read,label",
                PROTON_MCP_ALLOWED_LABELS: "Declined,Applied,Needs Follow-Up,Job Hunt,Violet-Bot,GitHub Thread,Finances,Subscriptions,Calendar Invite,Phishing,Security Alert",
              },
              toolFilter: { include: ["mail_*"] },
            },
        ${onepasswordMcpJson5}
        ${grafanaMcpJson5}
        ${plankaMcpJson5}
          },
        }
        EOF

        cat > "$out/skills.json5" <<'EOF'
        // openclaw-config-base skills.json5 — Nix-managed skills wiring (nix-config
        // modules/ai/ai-openclaw/service.nix). Do not edit; change Nix (repo-root
        // openclaw-skills/ + the skillEnv attrset).
        {
          load: {
            // Declarative skills packaged from the repo-root openclaw-skills/ directory
            // (openclawSkills derivation in modules/ai/ai-openclaw/service.nix). Store
            // path is a configured root itself, so no allowSymlinkTargets needed.
            // Lowest precedence tier.
            extraDirs: ["${openclawSkills}"],
          },
          entries: {
            // Keyed by the skill's frontmatter name. env is injected into the host agent
            // process per run (NOT a secret channel — never put credentials here).
            "jellyfin-media-organizer": {
              env: {
                ${skillEnvJson5}
              },
            },
          },
        }
        EOF

        cat > "$out/update.json5" <<'EOF'
        // openclaw-config-base update.json5 — Nix-managed update policy (nix-config
        // modules/ai/ai-openclaw/service.nix). The package is Nix-managed, so the
        // gateway's own update-check/auto-apply campaign must stay off (this also
        // keeps the anonymous-stats ping that rides the daily update check silent —
        // telemetry is off by default regardless).
        {
          checkOnStart: false,
        }
        EOF
      '';

      # One-time seed for the USER-OWNED config (~/.openclaw/openclaw.json), written only
      # when that file is absent (or right after the one-time migrations in
      # gatewayWrapper — the former Nix-rendered layout, and the former absolute
      # /etc/openclaw/base $include paths), so later seed edits never clobber user
      # data. NOTE: openclaw persists writes as plain JSON — the explanatory comments
      # below are stripped the first time `config set`/Control UI writes this file; the
      # override rules live durably in .opencode/skills/adding-openclaw-skills/SKILL.md.
      # The first line must never match the migration pattern in gatewayWrapper.
      openclawSeed = pkgs.writeText "openclaw-seed.json5" ''
        // ~/.openclaw/openclaw.json — USER-OWNED OpenClaw config (seeded once by the
        // nix-config gateway wrapper; safe to edit; `openclaw config set` writes here).
        //
        // Nix-managed sections load from ~/.openclaw/base via relative $include. The
        // wrapper re-syncs those files from Nix at EVERY gateway start — treat base/
        // as read-only (a local edit or a write-through there survives only until the
        // next start). Override in THIS file instead:
        //   override a Nix key:  add it as a SIBLING next to the section's $include —
        //                        siblings deep-merge over the base (arrays CONCATENATE)
        //   own a whole section: delete its $include line and author the section here
        // `openclaw config set` on a Nix-owned key writes through into base/ (the
        // relative include is inside the config dir), so avoid it for those keys.
        {
          gateway: { $include: "base/gateway.json5" },
          logging: { $include: "base/logging.json5" },
          mcp: { $include: "base/mcp.json5" },
          skills: { $include: "base/skills.json5" },
          update: { $include: "base/update.json5" },

          // User-owned from the start: agent/model/session/channel preferences.
          agents: {
            defaults: {
              model: { primary: "openrouter/auto" }, // OPENROUTER_API_KEY exported by wrapper
            },
          },
        }
      '';

      secretNames = [
        "openclaw_gateway_token"
        "openrouter_api_key"
        "kagi_api_key"
        "proton_bridge_username"
        "proton_bridge_password"
      ]
      ++ lib.optional onepasswordMcpEnabled "op_service_account_token"
      ++ lib.optional grafanaMcpEnabled "grafana_sa_token"
      ++ lib.optional plankaMcpEnabled "planka_agent_api_key";
      secretPath = name: config.sops.secrets.${name}.path;

      # Waits for sops-install-secrets (boot race with the login agent), syncs the
      # Nix-managed base sections into ~/.openclaw/base (real copies — the /etc
      # double-symlink chain is rejected by the guarded include reader on macOS; see the
      # module header), seeds the user-owned config on first run (with one-time
      # migrations off the former Nix-rendered layout and the former absolute
      # /etc/openclaw/base $include paths), then execs the gateway. The config file is
      # never rewritten after seeding — base updates re-sync base/ at the next start
      # (OPENCLAW_NIX_CONFIG_BASE restart tie) and the gateway re-reads the includes.
      gatewayWrapper = pkgs.writeShellScript "openclaw-gateway" ''
        set -eu

        i=0
        while [ $i -lt 120 ]; do
          ok=1
        ${builtins.concatStringsSep "\n      " (map (n: ''[ -r "${secretPath n}" ] || ok=0'') secretNames)}
          [ "$ok" = 1 ] && break
          sleep 1
          i=$((i + 1))
        done

        mkdir -p "$HOME/.openclaw" "$HOME/Library/Logs/openclaw"

        # The launchd plist gives us a coreutils-only PATH; broaden it for the gateway,
        # the migrations/sync below (sed), and any stdio MCP servers it spawns
        # (NIX_PROFILES also folds in at runtime).
        export PATH="$HOME/.nix-profile/bin:/run/current-system/sw/bin:${openclaw}/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

        config="$HOME/.openclaw/openclaw.json"
        # One-time migration #1: under the former layout this file was re-copied from
        # /etc/openclaw/openclaw.json at EVERY start and every openclaw writer refused
        # (OPENCLAW_NIX_MODE=1), so a file carrying the old render marker provably
        # contains no user data. Back it up and re-seed with the $include layout.
        if [ -e "$config" ]; then
          case "$(head -n 1 "$config")" in
            "// Rendered by nix-config (modules/ai/ai-openclaw/service.nix)"*)
              mv "$config" "$config.nix-rendered.bak"
              ;;
          esac
        fi
        # One-time migration #2: rewrite absolute /etc/openclaw/base $include paths to
        # the relative base/ form (real files inside the config dir — /etc is a double
        # symlink chain on nix-darwin that the guarded include reader rejects). Plain
        # quoted-prefix substitution on the include values only, backed up first; a
        # config already on base/ (including a hand-fixed one) matches nothing and is a
        # NO-OP. The backup is refreshed only when the migration actually fires.
        if [ -e "$config" ] && grep -q '"/etc/openclaw/base/' "$config"; then
          cp -p "$config" "$config.pre-base-migration.bak"
          sed 's#"/etc/openclaw/base/#"base/#g' "$config" > "$config.tmp"
          chmod 0600 "$config.tmp"
          mv "$config.tmp" "$config"
        fi
        # Seed only when absent: from here on the file is USER-OWNED and survives
        # deploys and restarts.
        if [ ! -e "$config" ]; then
          cat "${openclawSeed}" > "$config"
          chmod 0600 "$config"
        fi

        # Sync the Nix-managed base sections as REAL copies inside the config dir (must
        # happen before openclaw reads the config). Idempotent: the files are rewritten
        # from the store at EVERY start, so a local edit to base/ survives only until
        # the next gateway start — nix-config owns that directory. The copies keep the
        # store's read-only mode (0444), so `openclaw config set` on a Nix-owned key
        # fails with a permission error instead of silently diverging until restart;
        # the guarded include reader only needs a readable regular file (nlink 1).
        # Tradeoff (accepted): the former /etc design refused such writes inside
        # openclaw; here the OS refuses them, with the same net effect.
        baseDir="$HOME/.openclaw/base"
        mkdir -p "$baseDir"
        cp -f "${openclawBase}"/*.json5 "$baseDir/"

        export OPENCLAW_CONFIG_PATH="$HOME/.openclaw/openclaw.json"
        # $include confinement: openclaw resolves include paths only inside the config
        # directory plus OPENCLAW_INCLUDE_ROOTS. The seed's relative base/ includes need
        # no extra root; these exports are retained for the /etc/openclaw/base spelling
        # (other tooling/docs reference it, and older configs may still use it) and for
        # the store realpath leg. Also set system-wide (environment.variables) so the
        # interactive CLI resolves them.
        export OPENCLAW_INCLUDE_ROOTS="/etc/openclaw:/nix/store"
        # Restart tie: the wrapper re-syncs ~/.openclaw/base from this derivation at
        # every start, so embedding it here changes THIS wrapper's hash whenever the
        # base changes (skills and proton-mail-mcp included — both are base inputs) →
        # the launchd plist command changes → nix-darwin reloads the agent.
        export OPENCLAW_NIX_CONFIG_BASE="${openclawBase}"
        # OPENCLAW_NIX_MODE is deliberately NOT set (it would make the whole config
        # immutable). Service lifecycle stays external so doctor never installs its own
        # LaunchAgent; the update campaign is off via base update.json5.
        export OPENCLAW_SERVICE_REPAIR_POLICY=external
        export OPENCLAW_GATEWAY_TOKEN="$(cat "${secretPath "openclaw_gateway_token"}")"
        export OPENROUTER_API_KEY="$(cat "${secretPath "openrouter_api_key"}")"
        export KAGI_API_KEY="$(cat "${secretPath "kagi_api_key"}")"
        # Proton Mail Bridge mailbox creds (Bridge GUI → "Mailbox details"); consumed by the
        # proton-mail-mcp stdio server via ''${PROTON_*} substitution in the rendered base.
        export PROTON_BRIDGE_USERNAME="$(cat "${secretPath "proton_bridge_username"}")"
        export PROTON_BRIDGE_PASSWORD="$(cat "${secretPath "proton_bridge_password"}")"
        ${lib.optionalString onepasswordMcpEnabled ''
          # 1Password service-account token (mini-scoped SA) — consumed by the
          # "1password" stdio MCP server in the rendered base mcp.json5 via env
          # substitution from this process env. Gated: docs/1password-agent-integration.md.
          export OP_SERVICE_ACCOUNT_TOKEN="$(cat "${secretPath "op_service_account_token"}")"
        ''}
        ${lib.optionalString grafanaMcpEnabled ''
          # Grafana service-account token (agents-mcp SA, Viewer role on the augustus
          # Grafana) — consumed by the "grafana" stdio MCP server in the rendered base
          # mcp.json5 via env substitution from this process env. Gated: docs/grafana-mcp.md.
          export GRAFANA_SERVICE_ACCOUNT_TOKEN="$(cat "${secretPath "grafana_sa_token"}")"
        ''}
        ${lib.optionalString plankaMcpEnabled ''
          # Planka agent API key PATH (value stays in the sops secret file; the
          # planka-mcp server reads PLANKA_API_KEY_FILE itself). Gated: docs/planka-mcp.md.
          export PLANKA_API_KEY_FILE="${secretPath "planka_agent_api_key"}"
        ''}

        exec ${openclaw}/bin/openclaw gateway run
      '';
    in
    {
      environment.systemPackages = [
        openclaw
        protonMailMcp
      ]
      ++ lib.optional onepasswordMcpEnabled onepasswordMcpSa
      ++ lib.optional grafanaMcpEnabled grafanaMcp
      ++ lib.optional plankaMcpEnabled plankaMcp;

      # Nix-managed base config sections, still exposed as /etc/openclaw/base (a symlink
      # into the store) for other tooling and docs — the GATEWAY reads the copies the
      # wrapper syncs into ~/.openclaw/base instead (the /etc double-symlink chain is
      # rejected by openclaw's guarded include reader on nix-darwin). See
      # openclawBase/openclawSeed above for the merge + override semantics.
      environment.etc."openclaw/base".source = openclawBase;

      # Include confinement for EVERY openclaw process on mini (gateway via the wrapper,
      # interactive CLI via the login environment): includes resolve inside the config
      # directory unless OPENCLAW_INCLUDE_ROOTS lists extra roots. The seed's relative
      # base/ includes need no extra root; the exports stay so the /etc/openclaw/base
      # spelling keeps working for other tooling and legacy configs. /nix/store covers
      # the realpath recheck leg (/etc entries are store symlinks and the guarded
      # reader re-validates canonical paths against the roots).
      environment.variables.OPENCLAW_INCLUDE_ROOTS = "/etc/openclaw:/nix/store";

      # Per-service sops file (module-local secrets/<host>.yaml), consumed by the
      # gateway wrapper's ${VAR} exports below.
      sops.secrets = builtins.listToAttrs (
        map (name: {
          inherit name;
          value = {
            sopsFile = ./secrets + "/${config.networking.hostName}.yaml";
            owner = "jacob";
            group = "staff";
            mode = "0400";
          };
        }) secretNames
      );

      # Interactive CLI ergonomics: EVERY shell on mini must know the service is externally
      # managed. The wrapper exports this for the daemon itself, but without it system-wide,
      # `openclaw gateway status`/`doctor` run from a shell look for upstream's own LaunchAgent
      # (ai.openclaw.gateway), don't find it, and flag our healthy launchd agent as a foreign
      # squatter ("Port 18789 already in use", PID = nix-store node). With it, the CLI is
      # diagnostic-only for service lifecycle (docs: gateway/index.md, install/nix.md).
      environment.variables.OPENCLAW_SERVICE_REPAIR_POLICY = "external";

      # CLI token access: the gateway token lives ONLY in the launchd wrapper's env
      # (never in the config file or the store), so `openclaw gateway auth-token --show`,
      # `openclaw devices list/approve`, and `openclaw dashboard` run from a shell find no
      # token and fail ("No configured Gateway token is available"). Wrap the CLI in
      # interactive zsh so it reads the sops secret at invocation time (file is 0400
      # jacob — same trust boundary; the token only ever enters jacob's own processes).
      # The secret is read per-call, not exported globally: nothing outside an explicit
      # `openclaw` invocation ever sees it.
      programs.zsh.interactiveShellInit = ''
        openclaw() {
          if [ -r "${secretPath "openclaw_gateway_token"}" ]; then
            OPENCLAW_GATEWAY_TOKEN="$(cat "${secretPath "openclaw_gateway_token"}")" command openclaw "$@"
          else
            command openclaw "$@"
          fi
        }
      '';

      # Headless persistence: the user LaunchAgent only runs inside jacob's Aqua session.
      # FileVault caveat: with FileVault on, boot stops at the unlock screen first (plan D2).
      system.defaults.loginwindow.autoLoginUser = "jacob";

      # launchd opens StandardOutPath before the wrapper's mkdir can run — pre-create the dir.
      system.activationScripts.openclawLogDir.text = ''
        mkdir -p /Users/jacob/Library/Logs/openclaw
        chown jacob:staff /Users/jacob/Library/Logs/openclaw
      '';

      launchd.user.agents.openclaw = {
        command = "${gatewayWrapper}";
        path = [ pkgs.coreutils ];
        serviceConfig = {
          KeepAlive = true;
          RunAtLoad = true;
          StandardOutPath = "/Users/jacob/Library/Logs/openclaw/gateway.out.log";
          StandardErrorPath = "/Users/jacob/Library/Logs/openclaw/gateway.err.log";
        };
      };
    };
}
