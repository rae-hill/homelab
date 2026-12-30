{
  config,
  inputs,
  lib,
  ...
}:
let
  allow = action: resource: {
    inherit action resource;
    effect = "allow";
  };
  ask = action: resource: {
    inherit action resource;
    effect = "ask";
  };
  deny = action: resource: {
    inherit action resource;
    effect = "deny";
  };

  allowShellCmd = map (cmd: allow "shell" "${cmd} *");

  # Review m1: re-gate the destructive argument forms the prefix-glob
  # allowlist cannot exclude (opencode wildcard patterns cannot express
  # negation). MUST sit after allowShellPrograms in the rules list — rules
  # are ordered and last match wins (AGENTS.md → Harness). Not exhaustive:
  # a glob cannot match a flag in arbitrary position with one pattern, so
  # both the flag-first and the flag-after-path positions are listed; forms
  # that match no allow pattern at all fall to the catch-all ask anyway, and
  # the skills forbid these flags outright.
  askGitDestructive = [
    (ask "shell" "git switch -c * --discard-changes*")
    (ask "shell" "git switch -c * --force*")
    (ask "shell" "git switch -c * -f*")
    (ask "shell" "git worktree remove --force *")
    (ask "shell" "git worktree remove -f *")
    (ask "shell" "git worktree remove * --force*")
    (ask "shell" "git worktree remove * -f*")
  ];

  # GitGuardian MCP triage gating (modules/ai/mcp-gitguardian, runbook:
  # docs/gitguardian-mcp.md). opencode gates every MCP tool call through
  # Permission.assert with action "<server>_<tool>" and resource "*"
  # (repos/opencode packages/core/src/tool/mcp.ts `name()`), and evaluate()
  # is findLast — LAST match wins (packages/core/src/permission.ts, identical
  # in vendored v2.1.4 and deployed v2.4.1). Hence: the catch-all ask comes
  # FIRST and the read allows AFTER it, spliced flat like every other group.
  # Tool names verified against ggmcp v1.0.1
  # src/gg_mcp_server/register_tools.py (2026-12-11).
  #
  # Catch-all: every gitguardian tool asks unless a later rule allows it —
  # TRIAGE WRITES (resolve/ignore/reopen/assign/unassign/severity/custom
  # tags/comments/code-fix requests, internal AND public) are NEVER
  # allowlisted: marking an incident false-positive/resolved is a
  # security-state change on the repo's required status check and must ride
  # the human ask gate. New tools added by a ggmcp bump default to ask too.
  # (Defense in depth: the PAT itself only carries incidents:read +
  # incidents:write, so ggmcp's ScopeFilteringMiddleware hides every other
  # tool class — scan_secrets, revoke_secret, honeytokens, share links,
  # members/teams/sources/custom-tags — before permissions even apply.)
  askGitguardianCatchall = [
    (ask "gitguardian_*" "*")
  ];

  # Allowlisted READS: the internal-incident inspection half of the
  # false-positive triage loop (inspect → confirm ENC[] ciphertext → ask-gated
  # mark → verify the check clears). Deliberately NOT allowed:
  #   * scan_secrets — ships file CONTENTS to the GitGuardian API (and is
  #     scope-hidden anyway without the `scan` scope);
  #   * the Public-Monitoring reads (list/get/list-occurrences *_public_*) —
  #     surface minimization only: this triage loop targets INTERNAL
  #     incidents (the GitHub App check runs). rae-hill/homelab is a PUBLIC
  #     repo, so Public-Monitoring incidents are arguably MORE relevant
  #     here, not less — they ride the ask gate until a workflow needs them.
  allowGitguardianReads = map (tool: allow "gitguardian_${tool}" "*") [
    "count_internal_incidents"
    "get_gitguardian_resource"
    "get_internal_incident"
    "get_my_identity"
    "get_remediation_workflow"
    "list_detectors"
    "list_internal_incident_locations"
    "list_internal_incidents"
    "list_internal_occurrences"
  ];

  # UniFi Network + Protect MCP read-only servers (modules/ai/mcp-unifi,
  # runbook: docs/unifi-mcp.md). Same opencode gate semantics as the
  # GitGuardian block above: action "<server>_<tool>", findLast wins, ask
  # first, allows after.
  #
  # These servers are READ-ONLY at the SERVER (UNIFI_<SERVER>_READ_ONLY=true
  # pinned by the launcher), so this block is defense in depth: the catch-all
  # keeps any future/native write tool behind the human ask gate — a
  # read-only regression must not become a silent write path.
  #
  # Tool names verified 2026-12-14 against the pinned upstream
  # tools_manifest.json (223 network tools, 72 protect tools).
  askUnifiCatchall = [
    (ask "unifi_*" "*")
    (ask "protect_*" "*")
  ];

  # Allowlisted READS — the log-correlation diagnosis surface: inventory,
  # events/alarms, traffic flows, DPI, and stats. Deliberately NOT allowed:
  #   * anything named create/update/delete/set/toggle/rename/reorder/
  #     reboot/upgrade/trigger/block/unblock/forget/adopt/archive/revoke/
  #     power_cycle/locate (mutations — read-only at the server anyway);
  #   * unifi_get_support_bundle / protect_get_support_bundle — a bulk state
  #     bundle (broad surface, rarely needed for RADIUS correlation);
  #   * unifi_execute / unifi_batch / unifi_load_tools / protect_execute /
  #     protect_batch / protect_load_tools — lazy-mode meta-tools that
  #     dispatch ARBITRARY tools by name, so they would bypass the per-tool
  #     allowlists here and must ride the ask gate.
  allowUnifiReads =
    map (tool: allow "unifi_${tool}" "*") [
      "get_alerts"
      "get_anomalies"
      "get_client_details"
      "get_client_dpi_traffic"
      "get_client_sessions"
      "get_client_stats"
      "get_dashboard"
      "get_device_details"
      "get_device_radio"
      "get_device_stats"
      "get_event_types"
      "get_gateway_stats"
      "get_ips_events"
      "get_network_health"
      "get_network_stats"
      "get_port_stats"
      "get_rf_scan_results"
      "get_site_dpi_traffic"
      "get_speedtest_results"
      "get_system_info"
      "get_threat_posture"
      "get_top_clients"
      "get_traffic_flow_statistics"
      "get_traffic_flows"
      "list_active_routes"
      "list_alarms"
      "list_blocked_clients"
      "list_clients"
      "list_devices"
      "list_dpi_applications"
      "list_dpi_categories"
      "list_events"
      "list_networks"
      "list_rogue_aps"
      "list_vpn_clients"
      "list_vpn_servers"
      "list_wlans"
      "lookup_by_ip"
      "recent_events"
      "subscribe_events"
      "tool_index"
    ]
    ++ map (tool: allow "protect_${tool}" "*") [
      "detection_search_labels"
      "get_camera"
      "get_camera_analytics"
      "get_camera_streams"
      "get_event"
      "get_event_thumbnail"
      "get_firmware_status"
      "get_health"
      "get_recording_status"
      "get_snapshot"
      "get_system_info"
      "list_cameras"
      "list_chimes"
      "list_events"
      "list_lights"
      "list_recordings"
      "list_sensors"
      "list_smart_detections"
      "list_viewers"
      "recent_events"
      "search_detections"
      "subscribe_events"
      "tool_index"
    ];

  # Planka MCP (modules/ai/mcp-planka, packages/planka-mcp): ticket management.
  # Same opencode gate semantics: catch-all ask FIRST, read allows AFTER. Ticket
  # writes (create/update/move/comment/task/label/assign/claim) stay ask-gated in
  # plain opencode sessions; OpenClaw's own toolFilter is the autonomous lane's
  # allowlist. New write tools default to ask.
  askPlankaCatchall = [
    (ask "planka_*" "*")
  ];

  allowPlankaReads = map (tool: allow "planka_${tool}" "*") [
    "get_board"
    "get_card"
    "get_task_list"
    "list_board_actions"
    "list_card_actions"
    "list_cards"
    "list_comments"
    "list_projects"
    "list_users"
  ];

  allowRepoEdit = allow "edit" "*";

  # Notification MCP (modules/ai/mcp-notification): the `notify` tool pages the
  # owner's phone. It is ALLOWED deliberately — the doctrine (AGENTS.md
  # "Contacting the owner") tells agents to announce an imminent ask-gated
  # operation, and requiring a permission card to ask for attention before the
  # real card would double-gate the announcement and produce exactly the silence
  # the capability exists to prevent. The tool is write-only toward Pushover
  # (one HTTP POST, no filesystem/repo/credential reach), so the blast radius of
  # an over-eager page is a notification, not a state change. Paging noise is
  # handled by SEVERITY (low = quiet, no sound) rather than by gating.
  allowNotificationNotify = allow "notification_notify" "*";

  askExternalDir = ask "external_directory" "*";
  askWebfetch = ask "webfetch" "*";
  askShell = ask "shell" "*";
  denySops = deny "shell" "sops *";
  denySudo = deny "shell" "sudo *";
  allowShellPrograms = allowShellCmd [
    # read-only inspection
    "cat"
    "cut"
    "date"
    "df"
    "diff"
    "du"
    "echo"
    "fd"
    "file"
    "find"
    "grep"
    "head"
    "hostname"
    "jq"
    "ls"
    "ps"
    "pwd"
    "rg"
    "sort"
    "stat"
    "tail"
    "tr"
    "tree"
    "uname"
    "uniq"
    "wc"
    "which"
    # non-destructive file ops (rm/chmod/chown still ask)
    "cp"
    "ln"
    "mkdir"
    "mv"
    "touch"
    # git inspection + the repo's agent commit convention, plus the
    # worktree/PR-flow plumbing (git switch, ff-only sync of local main)
    # (plain `git commit`/`git push` still ask)
    "git add"
    "git branch"
    "git commit --no-verify"
    "git diff"
    "git fetch"
    "git log"
    "git merge --ff-only"
    "git show"
    "git stash list"
    "git status"
    # Narrowed to the create form (review m1): "git switch -c *" cannot
    # clobber a branch (the destructive -C form does not match and falls to
    # the catch-all ask), and plain `git switch <branch>` now asks. The
    # remaining flag-smuggling forms are re-gated by askGitDestructive below.
    "git switch -c"
    # git worktree plumbing for Controller/reviewer throwaway checkouts
    # (--detach cannot clobber a checked-out branch; remove/prune clean up).
    # CAVEAT (review m1): allowShellCmd expands "<cmd>" to "<cmd> *", which
    # opencode's Wildcard.match compiles to a regex matching ANY trailing
    # args — an allow entry cannot exclude flags by itself ("git worktree
    # remove *" also matches "git worktree remove --force <dir>", destroying
    # a dirty worktree without an ask). The destructive forms are re-gated
    # to ask by askGitDestructive below; agents must never pass --force/-f
    # or --discard-changes regardless (controller-workflow /
    # reviewing-pull-requests skills).
    "git worktree add --detach"
    "git worktree list"
    "git worktree prune"
    "git worktree remove"
    # read-only gh inspection for the PR flow
    # (gh writes — pr create/merge/review — and git push still ask;
    #  sops/sudo remain denied below)
    "gh pr checks"
    "gh pr diff"
    "gh pr list"
    "gh pr view"
    "gh repo view"
    "gh run list"
    "gh run view"
    # headless agent git lane (scripts/agent-git.sh; runbook + threat model:
    # docs/agent-git-1password.md). ONLY the commit subcommand is allowlisted
    # — `agent-git push` and `agent-git approve` (publish-lane writes: branch
    # publication / formal PR approval) deliberately fall through to askShell
    # below, so they stay human gates (same doctrine as plain `git push` /
    # `gh pr review`).
    # Matcher semantics (verified 2026-12-11 against vendored v2.1.4 AND the
    # deployed v2.4.1 binary): the runtime SPLITS each shell invocation into
    # per-command resources (tree-sitter command nodes — tool/plugin/shell.ts
    # `resources: parsed.commands.map(...)` over shell/parse.ts
    # descendantsOfType("command"); shell/scan.ts BASH_LIST_OPERATORS
    # &&/||/|& with fail-closed opaque handling for unparseable forms) and
    # evaluates EVERY resource independently: any-deny → deny, any-ask → ask
    # (permission.ts evaluateInput). An `&&` chain therefore does NOT ride an
    # allow prefix — "allowed-cmd && dangerous-cmd" resolves to ask (or
    # deny). The residual vector is single-command EXECUTOR WRAPPERS
    # ("nix develop -c <anything>" is ONE command matching "nix develop *") —
    # keep this list narrow, and re-verify the final rule ORDER whenever a
    # broader rule is added.
    "agent-git commit"
    "scripts/agent-git.sh commit"
    "./scripts/agent-git.sh commit"
    # nix / node / devshell project tooling
    "dprint check"
    "dprint fmt"
    "nix build"
    "nix develop"
    "nix eval"
    "nix flake check"
    "nix flake metadata"
    "nix fmt"
    "nix run"
    "nixos-rebuild"
    "update-missing-hashes"
    "yarn"
  ];
in
{
  flake.modules.homeManager.opencode-permissions =
    { ... }:
    {
      # FLAT list — REQUIRED: opencode's config normalizer decodes each
      # top-level item against the flat Permission.Rule struct and SILENTLY
      # SKIPS nested arrays (config/normalize.ts, identical in vendored
      # v2.1.4 and deployed v2.4.1; live proof 2026-12-11: 1194
      # "skipped malformed recognized value" warnings at $.permissions.1 in
      # the opencode server log). Splice the groups with ++ instead of
      # nesting them.
      #
      # ORDER IS THE SEMANTICS — AND IT READS INVERTED VS INTUITION.
      # opencode evaluates permissions with findLast(): the LAST matching
      # rule wins, and a catch-all "*" pattern matches EVERY resource.
      # Verified against BOTH regimes (2026-12-11):
      #   - vendored v2.1.4 — repos/opencode packages/core/src/permission.ts
      #     evaluate(): `rulesets.flat().findLast((rule) =>
      #     Wildcard.match(action, rule.action) && Wildcard.match(resource,
      #     rule.resource)) ?? { …, effect: "ask" }`, with Wildcard.match
      #     (packages/core/src/util/wildcard.ts) compiling "*" to /^.*$/s
      #     and a trailing " *" to "( .*)?" (so "<cmd> *" also matches the
      #     bare command).
      #   - deployed v2.4.1 — the identical findLast evaluator + wildcard
      #     matcher, minified as HU/Og in bin/.opencode-wrapped; both were
      #     extracted verbatim and EXECUTED against the emitted rule list:
      #     with the previous order (catch-all ask LAST) every shell allow
      #     was overridden to ask — the whole allowlist was inert in a
      #     second, quieter way; with the order below the allowlist works.
      # Consequence: the catch-all asks are the per-lane DEFAULTS and must
      # come FIRST, because any allow placed before them is overridden.
      # INVARIANT — specificity increases with position; denies are terminal:
      #   1. generic catch-all asks (lane defaults — shell/webfetch/
      #      external_directory, plus the gitguardian and unifi MCP
      #      catch-alls),
      #   2. specific allows (override the defaults by coming later — the
      #      shell allowlist and the gitguardian/unifi READ tools),
      #   3. askGitDestructive (re-gates the destructive flag forms the
      #      prefix-glob allows cannot exclude — rule CONTENT unchanged
      #      from PR #13; only its position relative to the catch-all ask
      #      moved, and it still sits after allowShellPrograms as #13
      #      requires),
      #   4. denySops / denySudo ABSOLUTE LAST — nothing may override a
      #      deny.
      # The edit lane needs no interleaving: allowRepoEdit is the ONLY
      # `edit`-action rule (askExternalDir is the separate
      # `external_directory` action, asserted on its own — it cannot
      # post-dominate edits), and webfetch is ask-only by design.
      programs.opencode.settings.permissions = [
        # 1. catch-all defaults
        askExternalDir
        askShell
        askWebfetch

        # edit-lane default (only `edit`-action rule; external directories
        # are gated by the separate `external_directory` action above)
        allowRepoEdit
      ]
      # gitguardian-lane default: every MCP tool of the gitguardian server
      # asks unless a later rule allows it — the triage writes
      # (ignore/resolve/reopen/…) match ONLY this ask and stay human-gated
      # (see askGitguardianCatchall)
      ++ askGitguardianCatchall
      # unifi-lane default: every tool of BOTH UniFi servers asks unless a
      # later rule allows it (see askUnifiCatchall). Mutations match ONLY this
      # ask — they are additionally refused by the server-side read-only
      # fence.
      ++ askUnifiCatchall
      # planka-lane default: every Planka ticket tool asks unless a later read
      # allow matches; progress writes stay human-gated (see askPlankaCatchall)
      ++ askPlankaCatchall
      # 2. specific allows — override askShell "*" and the MCP catch-alls
      # (later position)
      ++ allowShellPrograms
      ++ allowGitguardianReads
      ++ allowUnifiReads
      ++ allowPlankaReads
      # notification `notify` — an ALLOW, not a gate (see allowNotificationNotify);
      # sits in the specific-allows block for the same findLast ordering reason.
      ++ [ allowNotificationNotify ]
      # 3. destructive-form re-gates — override the allows they shadow
      ++ askGitDestructive
      # 4. absolute denies — TERMINAL
      ++ [
        denySops
        denySudo
      ];
    };
}
