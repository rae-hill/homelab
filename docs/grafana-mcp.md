# Grafana MCP Server — Runbook

> Owner feature #1. Status: **declarations landed, provisioning pending** (2026-12-06).
> Read-only production-diagnosis access (dashboards, datasources, PromQL/LogQL/TraceQL
> queries, alerting state) for all three agent stacks. Cross-stack pattern:
> `docs/mcp-servers.md` — this is the SECOND server built along it (the 1Password
> integration, `docs/1password-agent-integration.md`, was the first).

## 1. What exists now

| Piece                              | Where                                                                                                                            | Auth                                            | State                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Wrapper flake pkg `mcp-grafana`    | `modules/ai/mcp-grafana/package.nix` (x86_64-linux + aarch64-darwin; wraps nixpkgs-unstable mcp-grafana 2.3.0, stdio)             | Grafana SA token, resolved at exec (env or file) | **built + smoke-tested** (handshake, 38 read-only tools, clean failure without token)                   |
| opencode entry (workstation)       | `modules/ai/ai-opencode/mcp.nix` (`mcp.servers.grafana` + HM sops secret `grafana_sa_token`)                                       | token FILE path via `environment`               | **declared, pathExists-GATED** — absent from `opencode.json` until `modules/ai/mcp-grafana/secrets/nixos.yaml` exists |
| — inherited by t3code              | (none — t3's opencode driver spawns `opencode serve` with `extendEnv:true`)                                                       | same                                            | automatic (`docs/mcp-servers.md` §3)                                                                     |
| openclaw entry (mini)              | `modules/ai/ai-openclaw/service.nix` (`grafanaMcpJson5` + gated wrapper export + gated sops declaration)                           | `${GRAFANA_SERVICE_ACCOUNT_TOKEN}` env subst.   | **declared, gated OFF** (`grafanaMcpEnabled = false`) until the sops key exists in `secrets/mini.yaml`   |
| SecretSpec declarations            | `modules/ai/mcp-grafana/secretspec.toml` (profile `nixos`) + `modules/ai/ai-openclaw/secretspec.toml` (profile `mini`)             | n/a (declaration only)                          | **declared; NOT provisioned** — `secrets-check nixos`/`mini` report this secret missing until §4 runs    |

## 2. Design decisions

- **Standalone mcp-grafana over stdio, NOT Grafana's built-in remote `/api/mcp`
  endpoint.** The built-in server needs a recent Grafana with the MCP feature toggle
  enabled on augustus and puts a `Bearer …` header in each client's config; the
  standalone binary works against Grafana 9+, keeps the token out of EVERY config file
  (the wrapper resolves it from a secret file / gateway env at exec time), and enforces
  the tool scope **server-side via flags** — which matters because opencode has no
  `toolFilter` equivalent. The remote form remains documented as the shape example in
  `docs/mcp-servers.md` §4.2.
- **`GRAFANA_SERVICE_ACCOUNT_TOKEN(_FILE)`, not `GRAFANA_API_KEY`** — the latter is
  deprecated upstream and logs warnings (verified against the v2.3.0 binary + Grafana
  docs). `…_TOKEN_FILE` is re-read on every request, so workstation-side rotation needs
  no restart.
- **Read-only by THREE fences** (owner's requirement: diagnosis, least privilege):
  1. Grafana service account `agents-mcp` with the built-in **Viewer** role — the
     authoritative server-side fence (writes are 403 regardless of client config);
  2. wrapper flags `--disable-write` (mcp-grafana's read-only mode) + a curated
     `--enabled-tools` category list — identical surface on both stacks;
  3. openclaw `toolFilter.include` = the exact 38 tools the wrapper registers
     (second fence for the autonomous gateway; drifts SAFE — new tools after a version
     bump are excluded until the list is refreshed).
- **Query execution is deliberately KEPT** (no `--disable-query`): running
  PromQL/LogQL/TraceQL queries against Prometheus/Loki/Tempo is the whole point of
  production diagnosis, and those datasources are read-only backends for a Viewer.
- **Categories excluded** from `--enabled-tools`: `incident`, `oncall`, `asserts`,
  `pyroscope` (Grafana-Cloud-only — our Grafana is OSS), `rendering`, `snapshot`
  (heavy/write-adjacent), `plugin`, `api`, `config`, `provisioning` (raw-API escape
  hatches that would undermine least privilege), `admin` (not in the default set).
  Kept: `search,datasource,prometheus,loki,alerting,dashboard,folder,tempo,annotations,navigation,docs,user`
  — matching the homelab stack (observability-grafana provisions Prometheus, Loki,
  Tempo datasources on augustus).
- **Telemetry off**: `--usage-stats disabled` baked into the wrapper (house style;
  mirrors Grafana's own `analytics.reporting_enabled=false`).

## 3. Agent usage (once provisioned)

The 38 registered tools are all read/diagnosis: `search_dashboards`,
`get_dashboard_by_uid`, `get_dashboard_summary`, `get_dashboard_panel_queries`,
`list_datasources`, `get_datasource`, `check_datasources_health`, `query_prometheus`,
`query_prometheus_histogram`, `list_prometheus_metric_names`/`_metadata`/`_label_*`,
`query_loki_logs`, `query_loki_patterns`, `query_loki_stats`, `analyze_loki_labels`,
`list_loki_label_*`, `search_tempo_traces`, `get_tempo_trace`, `diff_tempo_traces`,
`query_tempo_metrics`, `list_tempo_attribute_*`, `get_tempo_traceql_docs`,
`alerting_rules_read`, `alerting_silences_read`, `alerting_manage_routing` (GET-only
operations under `--disable-write`), `get_annotations`, `get_annotation_tags`,
`search_folders`, `list_dashboard_versions`, `get_dashboard_property`, `get_doc`,
`search_docs`, `generate_deeplink`, `user_info`.

Example agent asks: "why did the disk-space alert fire on augustus?", "show the last
hour of homelab-api error logs", "is Grafana seeing the Prometheus datasource as
healthy?", "find the node-exporter dashboard and link it".

- **opencode (workstation):** `/mcp` shows server `grafana`.
- **t3code:** same config via inheritance — after a config change use T3 **Settings →
  Providers → Refresh provider status**.
- **openclaw (mini):** Control UI session → tool picker lists the allowlisted tools.

## 4. Owner manual steps (in order)

### 4.1 Grafana UI — service account + token(s)

1. Sign in to <https://grafana.plato-splunk.media> (Kanidm OIDC, admin user).
2. Left menu → **Administration → Users and access → Service accounts → Add service
   account**.
3. Display name: **`agents-mcp`**; Role: **Viewer** (least privilege for diagnosis —
   do NOT use Editor/Admin); click **Create**.
4. On the service account's page: **Add service account token** → name
   **`agents-mcp-nixos`** → optionally set an expiration (recommended, e.g. 180 days)
   → **Generate token**. Copy the token NOW (starts with `glsa_`, shown once).
5. Recommended: **Add service account token** again → name **`agents-mcp-mini`** →
   generate. One token per host gives separate audit trails and lets you revoke one
   leg (e.g. mini) without touching the other. (One shared token also works.)

### 4.2 Workstation secret (owner only — agents never run sops or see the value)

```sh
sops nix-config/modules/ai/mcp-grafana/secrets/nixos.yaml
# the root .sops.yaml creation rule (secrets/<dir>/<file>.yaml) already covers this
# path — it encrypts to all host age keys on save.
# add key:  grafana_sa_token: <paste the agents-mcp-nixos token>
git add nix-config/modules/ai/mcp-grafana/secrets/nixos.yaml && git commit  # ciphertext only
```

Committing the file OPENS the pathExists gate: the next `home-manager switch` declares
the HM sops secret and adds `grafana` to `~/.config/opencode/opencode.json`.

### 4.3 mini secret + gate flip

```sh
sops nix-config/modules/ai/ai-openclaw/secrets/mini.yaml
# add key:  grafana_sa_token: <paste the agents-mcp-mini token>
git add … && git commit
```

Then flip **`grafanaMcpEnabled = true;`** in `modules/ai/ai-openclaw/service.nix`
(ordering hazard: flipping BEFORE the key exists breaks mini's activation — sops-nix
fails on a declared-but-missing key), commit, and verify declarations:

```sh
secrets-check mini    # grafana_sa_token now resolves (op_service_account_token still
                      # red until feature #3 provisioning — docs/1password-agent-integration.md)
secrets-check nixos   # grafana_sa_token resolves
```

### 4.4 1Password recovery backup

Per `docs/1password-agent-integration.md` §4 conventions — a human backup copy so a
lost token means re-generating, not re-archaeology. Until the Phase-4 `homelab-*`
vaults exist, use your PERSONAL vault; value via stdin so it never hits shell history:

```sh
printf '%s' "$TOKEN" | op item create --category 'Secure Note' \
  --title 'secretspec/homelab/nixos/grafana_sa_token' notesPlain=-
# repeat with title 'secretspec/homelab/mini/grafana_sa_token' for the mini token
```

### 4.5 Deploy

```sh
# workstation:
home-manager switch --flake ~/git/homelab#jacob@nixos
# on mini:
darwin-rebuild switch --flake ~/git/homelab#mini
```

(The mini base change flips the gateway wrapper hash → launchd reloads openclaw →
it re-resolves the `$include`d `mcp.json5` — see `docs/mcp-servers.md` §6.)

## 5. Verification

1. **Auth smoke without any client** (workstation): point the wrapper at the live
   secret and run the handshake from `docs/mcp-servers.md` §5:

   ```sh
   W=$(nix build .#packages.x86_64-linux.mcp-grafana --no-link --print-out-paths)/bin/mcp-grafana
   GRAFANA_TOKEN_FILE=~/.config/sops-nix/secrets/grafana_sa_token \
     echo '{"jsonrpc":"2.0","id":1,"method":"initialize",…}' | $W   # expect serverInfo mcp-grafana
   ```

2. **opencode:** start a session → `/mcp` shows `grafana` connected → ask the agent to
   call **`user_info`**: it must report the `agents-mcp` service-account identity with
   the Viewer role — proves auth end-to-end WITHOUT touching production data. Then a
   real read: `search_dashboards` or `check_datasources_health`.
3. **t3code:** Settings → Providers → Refresh provider status; the grafana tools appear.
4. **mini:** `~/Library/Logs/openclaw/gateway.log` shows the `grafana` server
   connecting; Control UI tool picker lists exactly the 38 allowlisted tools; sample
   read-only call (`user_info`, `list_datasources`).
5. **Read-only proof:** ask an agent to update a dashboard → no such tool exists
   (unregistered by `--disable-write`); a raw API write attempt with the token →
   `403` (Viewer role).

## 6. Caveats / risks

- **Version bumps:** re-enumerate `tools/list` after bumping `pkgs-unstable.mcp-grafana`
  and refresh the openclaw `toolFilter` list + the wrapper's category flags (drift
  direction is safe: unknown/new tools are excluded by the include-list until updated).
  Re-verify `--help` flag names at the same time.
- **Token expiry:** an expired token surfaces as 401s in tool calls. Rotation = new
  token in BOTH sops files (or the one being rotated). Workstation leg needs no restart
  (`…_TOKEN_FILE` is re-read per request); mini leg needs a gateway restart (the token
  is exported into the gateway env at launch): `sudo launchctl kickstart -k
  gui/$(id -u)/openclaw` or the next `darwin-rebuild switch`.
- **`secrets-check nixos` / `secrets-check mini` are intentionally red** on
  `grafana_sa_token` until §4.2/§4.3 provision it (same accepted state as mini's
  `op_service_account_token` today). Nix evaluation stays green throughout: the
  workstation leg is `builtins.pathExists`-gated (pattern: `modules/shell/shell-ssh-sk.nix`),
  the mini leg is flag-gated.
- **OIDC is irrelevant to this path:** `auth.disable_login_form=true` + Kanidm OAuth on
  augustus only gate interactive logins; service-account tokens authenticate at the API
  directly.
- **mini reachability:** `grafana.plato-splunk.media` resolves for mini via the tailnet
  (Technitium DNS + Caddy on augustus) — same path the browser uses.
- **Diagnostic data sensitivity:** Viewer-scoped queries can still surface log CONTENT
  from Loki (e.g. error lines). That is intended (diagnosis), but keep the mini
  `toolFilter` in mind if that ever changes — dropping `query_loki_logs`/
  `query_loki_patterns` removes log content while keeping metrics/alerting.

## 7. Phase 4 preview (out of scope)

Delivery stays sops-only for now. When `docs/secretspec-migration-plan.md` Phase 4
flips `host_op_*`, `grafana_sa_token`'s chains (`["host_op_nixos", "sops_mcp_grafana_nixos"]`,
`["host_op_mini", "sops_openclaw_mini"]`) pick up the 1Password leg automatically and
`secretspec import onepassword` migrates the values; the runtime delivery (wrapper
token-file / gateway export) does not change.
