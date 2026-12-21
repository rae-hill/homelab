# Fleet Deploy Runbook — Browserless SSH Certs + morph (Live Provisioning)

> Companion to `docs/morph-deploy-plan.md` (design + vendored-source citations)
> and `.opencode/skills/deploying-hosts/SKILL.md` (who may deploy, checklists).
> Every step that touches secrets or production is **owner/Controller only** —
> `sops`/`sudo` are denied to coding agents by permission policy, and
> augustus/cicero are LIVE production.
>
> Order matters: phases are dependency-ordered (Kanidm client → step-ca
> provisioner → workstation broker → first issuance → test host → fleet).
>
> **Two paths now exist.** The **CI path** (first section below) is the
> routine one after phase 4: merge ⇒ deploy. Everything from "Phase 0" onward
> is the **manual / break-glass path** and stays fully supported — it needs no
> GitHub or Tailscale control plane and is the recovery lane.

## CI path — deploy on merge (phase 4, docs/agentic-cicd-plan.md §8)

> **Routine path after phase 4:** merging a PR to `main` triggers
> `.github/workflows/deploy.yml`, which joins the tailnet as an ephemeral
> `tag:client-deploy` node (Tailscale workload identity federation) and runs
> `morph deploy deploy/fleet-ci.nix switch` on the self-hosted workstation
> runner (label `homelab`). No human shell is involved. Everything ABOVE in
> this runbook is the **break-glass / manual path** — it stays fully working
> and is the recovery lane when CI cannot run (GitHub/Tailscale outage,
> workstation down, runner broken).

### What CI does, step by step

1. `actions/checkout@v4` on the self-hosted runner (`nixos-homelab`), giving a
   real `.git` — `deploy/lib.nix`'s `builtins.getFlake ("git+file://…")`
   needs it, and a dirty tree is refused by homelab-api's deploy guard.
2. **Tailnet join** with **workload identity federation** (`oauth-client-id` +
   `audience`, no secret) → ephemeral node tagged `tag:client-deploy`. On the
   self-hosted runner the workflow does this inline with a **root-free
   userspace `tailscaled`** (`--tun=userspace-networking`: no TUN device, no
   capabilities, no sudo); `ssh`/`scp` reach the tailnet through
   `tailscale nc` as a ProxyCommand. The GitHub-hosted escape path may use
   `tailscale/github-action@v4` instead — its `sudo` is harmless on a
   disposable VM. Then `tailscale ping` to all four hosts.
3. `nix develop --command morph deploy deploy/fleet-ci.nix switch`.
   - Target user `deployer` on aedilis/augustus/cicero/praeconinus.
   - Target hosts are the **MagicDNS names** (`<host>.neko-bicolor.ts.net`).
   - Tag order `dns→idm→ca→app` and the "no failed systemd units" health
     check are shared with the manual path (`deploy/lib.nix`), so a broken
     host stops the rollout exactly as before.
   - `--passwd`/`--passcmd` are NOT passed: morph uses `sudo -n`, satisfied by
     `deployer-sudoers.nix` (activation commands only).

### Owner checklist — one-time bring-up (ordered)

> Each step is owner/admin-console only. Nothing below is an agent action.

**A. Tailscale admin console** (https://login.tailscale.com/admin)

1. **Settings → Tailnet lock**: confirm Tailnet Lock is OFF. If it is ever
   turned on, this workflow needs pre-signed auth keys and federation stops
   working (action README "Tailnet Lock") — record the decision before enabling.
2. **Access controls → Tags**: TWO tags, matching the live tailnet policy
   (owner-configured 2026-12-19): `tag:client-deploy` identifies the ephemeral
   CI node, `tag:server-deploy` identifies the deploy targets. `tagOwners` for
   both = your user (`jacobalford1995@gmail.com`). Keep the existing
   `tag:client-*`/`tag:server-*` pairs for other services as-is.
   **Apply `tag:server-deploy` to exactly aedilis, augustus, cicero and
   praeconinus** (Machines → ⋯ → Edit tags) and to NOTHING else — not `nixos`
   (it runs the runner and must never be a target of its own CI) and not
   `mini` (manual until phase 5).
   CAVEAT: if one of those four is currently UNTAGGED (user-owned), adding a
   tag moves its ownership to the tag and `autogroup:self` rules stop matching
   it (screen-sharing, steam remote play, the `autogroup:self` dst in your own
   ssh rule). Confirm each already carries a tag before adding this one.
3. **Settings → OAuth clients → Federated identity**: create a federated
   identity credential:
   - Issuer: GitHub; Repository: `rae-hill/homelab`; Workflow: `deploy.yml`.
   - **Environment: select `github-actions-deploy` — and select it INSTEAD OF
     a branch.** The environment form of the OIDC `sub` claim _replaces_ the
     ref form; GitHub's precedence is environment > pull_request > ref. A
     credential built for a branch can therefore NEVER match a job that
     declares an environment, and the failure looks like a tag problem
     (`400: invalid request` at the token exchange) rather than what it is.
     This is the live configuration.
     _Counterfactual:_ only if you deliberately drop `environment:` from the
     job (reverting to repository-level secrets) would you instead set
     Branch: `main` and allow the `workflow_dispatch` ref — never both.
   - **The Subject string for THIS repo is the IMMUTABLE form**, captured live
     on 2026-12-20 from the credential's own rejection message:

     `repo:rae-hill@7153123/homelab@1146976419:environment:github-actions-deploy`

     — owner ID `7153123` and repo ID `1146976419` embedded, joined with `@`
     (which cannot appear in a GitHub user or repo name, so the string cannot be
     forged by a crafted name). The IDs exist because names are recyclable: a
     name-only subject would let a different repository that later acquired the
     same name satisfy the trust policy.
     **Do NOT derive this from `created_at`.** GitHub applies the immutable
     format to repos created after 2026-07-15 _and_ to any repo **renamed or
     transferred** after that date. This repo was created 2026-02-01 and still
     uses the immutable form, because of a later rename/transfer — a Controller
     made exactly that bad derivation and wrote the classic form into this
     runbook, which cost three failed CI runs.
     **Discovery beats derivation.** A Subject mismatch makes Tailscale answer
     `403: {"message":"Unauthorized. Visit …/trust-credentials/view/<id> for
     details"}`, and that credential page quotes what it actually received
     (`Received "repo:…" from issuer`). Read it there and paste it verbatim
     rather than computing it. Both IDs are public and cheap to confirm:
     `gh api repos/rae-hill/homelab --jq '{owner_id: .owner.id, repo_id: .id}'`.
   - **Tags: select `tag:client-deploy`.** This is the step that is easiest to
     miss and hardest to diagnose: the tags passed to `--advertise-tags` MUST
     match the tags selected on the credential, or registration fails with
     `requested tags [...] are invalid or not permitted`.
   - Scopes: **`auth_keys` (writable)** — required for node registration;
   - Copy the **client ID** and the **audience** it shows. Neither is secret.
4. **Access controls → SSH rules** (the `ssh` block of the policy file). Add,
   and make sure NOTHING else grants `tag:client-deploy` reach:

   ```jsonc
   "ssh": [
     // …existing rules…
     {
       "action": "accept",
       "src":    ["tag:client-deploy"],
       "dst":    ["tag:server-deploy"],
       "users":  ["deployer"]
     }
   ]
   ```

   That is the rule exactly as it is live in the tailnet policy
   (2026-12-19). **Do not** grant `tag:client-deploy` anything else — no
   `autogroup:self`, no workstation (`nixos`), no `mini`, no service ports.
   A rule naming `*` as destination would silently widen this; audit the
   whole file. Two properties verified against Tailscale's docs, both of
   which make this narrower than it first looks:
   - An `ssh` block in the policy **replaces** the built-in default
     (`autogroup:member → autogroup:self` as `autogroup:nonroot, root`, check
     mode) — "modifying the access control policy for SSH overrides this
     default configuration". So there is no blanket non-root self-access, and
     the CI node is a TAGGED node (not user-owned), so it is in nobody's
     `autogroup:self` either.
   - SSH rules are a **queue, not a union**: the destination checks rules in
     order and stops at the first one matching BOTH the source device and the
     requested login. In THIS policy no human-src rule names `deployer`, so a
     human cannot log in as `deployer` even on a host carrying both
     `tag:server-ssh` and `tag:server-deploy`. That conclusion is only as good
     as the `users` lists: a human-src rule naming `autogroup:nonroot` (the
     default's value, quoted above) WOULD match `deployer`, since it is a
     non-root local user. If you ever edit the human rule, re-check its
     `users` list before relying on this.
5. **Access controls → Grants — REQUIRED, not optional.** An `ssh` rule
   authenticates the login; it does not carry the packets. Tailscale's docs
   are explicit that a Tailscale SSH connection needs BOTH a network rule for
   port 22 AND the ssh rule ("A Tailscale SSH connection also needs network
   access to port `22` from a grant"). This tailnet policy is grants-only (no
   legacy `acls` section) and default-deny, so the deploy path needs:

   ```jsonc
   // CI deploy path: port 22 to the deploy targets, and nothing else.
   {
     "src": ["tag:client-deploy"],
     "dst": ["tag:server-deploy"],
     "ip":  ["22"],
   },
   ```

   This mirrors the existing "Permit Jacob SSH" grant. **Symptom when it is
   missing:** the workflow's `tailscale ping` step SUCCEEDS for all four hosts
   (disco pings are path discovery, not user traffic — they prove nothing
   about port 22) and then ssh fails with a timeout or refused connection. Do
   not read a green ping step as proof of the grant.
   **Related trap in that same ping step (two layers):** `tailscale ping`
   defaults to `--until-direct=true` and **exits 1 when the pong comes back via
   a DERP relay**, printing "direct connection not established"; under the
   workflow's `set -euo pipefail` that aborts the job before morph runs. The
   workflow therefore passes `--until-direct=false`. The load-bearing argument
   is structural, not a measurement: a fresh **ephemeral** node is DERP-first by
   definition (hole punching has not happened yet), so the default would fail
   every run. _(Path state is transient and host-specific — at measurement time
   on tailscale 1.104.5 from the runner host, praeconinus answered via DERP with
   rc=1 and so did augustus, until the owner allowed UDP 41641 between the
   workstation and server VLANs and augustus became a 1 ms direct LAN path. Do
   not treat any particular host's relay state as fixed.)_
   The second layer: `-c 1` **also** exits 1 instantly with "no matching peer"
   when the target is not yet in the local netmap — the same flake class one
   layer deeper. The workflow wraps the loop in a bounded retry (3 attempts, 5 s
   apart), so a single failure is retried and only a persistent one is real; a
   genuinely unreachable host still fails, after ~15 s. If you ever see the
   reachability step fail while `tailscale ping` "works" by hand, suspect first
   a DERP-relayed pong, then netmap non-convergence, and only then the ACL.
6. **Access controls → policy `tests`** (recommended: free, validated when
   you save, and pins the blast radius against future policy edits). If the
   console rejects a tag as a test `src`, drop this block — it is a
   regression net, not a requirement. The `mbp` / `ipad` names are the
   policy's own `hosts`-map aliases (not MagicDNS node names, which are
   `jacobs-macbook-pro` / `ipad174`) and are already used by the live policy's
   existing tests, so they resolve; if a future policy drops the `hosts`
   section, switch these to the real node names:

   ```jsonc
   {
     "src":    "tag:client-deploy",
     "accept": ["aedilis:22", "augustus:22", "cicero:22", "praeconinus:22"],
     "deny":   ["nixos:22", "mini:22", "mbp:22", "ipad:22", "augustus:443"],
   },
   ```

**B. GitHub Actions repository settings** (Settings → Actions)

1. **General → Runner groups / Self-hosted runners**: the runner appears after
   the workstation deploy (step C). No click needed to _create_ it — the
   module registers it — but if "Require approval for first-time
   contributors" or runner-group restrictions exist, allow the default group.
2. **Secrets — these are ENVIRONMENT secrets, and that has consequences.**
   `TS_OAUTH_CLIENT_ID` (the federated identity client ID from A.3) and
   `TS_AUDIENCE` (its audience) live on the **`github-actions-deploy`
   environment**, not at repository level. Both are non-secret identifiers, so
   storing them in Actions _at all_ is convenience (plan §10.1) — but their
   **SCOPE is not convenience, it is load-bearing**: they must live on the
   `github-actions-deploy` environment, because that scope is what puts the
   environment form into the OIDC `sub` claim that the Tailscale credential
   matches. Moving them to repository-level secrets, or to Actions _variables_,
   silently reverts the subject to the ref form (variables are additionally
   invisible to the `secrets.` context the workflow reads) and breaks a join
   that previously worked. GitHub
   injects environment secrets **only** into a job that declares
   `environment:`, so `deploy.yml`'s `fleet` job declares
   `github-actions-deploy` — without that line both expand to empty strings
   and the OIDC exchange fails with a confusing curl/audience error (the
   workflow now fails fast with an explicit message instead).
   **Declaring an environment changes the OIDC `sub` claim.** GitHub's
   precedence is environment > pull_request > ref, so the subject becomes
   `repo:rae-hill@7153123/homelab@1146976419:environment:github-actions-deploy`
   INSTEAD OF a `…:ref:refs/heads/main` form, and the Tailscale federated
   identity's Subject must match it **exactly** — including the immutable
   `owner@id/repo@id` segment. Read that string from the credential's own
   rejection message rather than deriving it: A.3 explains why (a rename or
   transfer after 2026-07-15 forces the immutable form regardless of
   `created_at`), and deriving it wrong cost three failed CI runs.
   The trade: the subject no longer names a branch,
   so without a compensating control a `workflow_dispatch` from ANY branch
   would present an identical subject and get the same `tag:client-deploy`
   fleet access.
   **Compensating control (required):** the environment's _Deployment branches
   and tags_ rule allows `main` only — either the "Default branch" preset
   (`protected_branches: true`) or a `main` custom pattern. Then GitHub refuses
   the environment on other branches, so those runs get neither the secrets nor
   a matching subject. Note `can_admins_bypass: true` on the environment: this
   is a guardrail, not a hard boundary.
   **Do NOT add required reviewers** to this environment — every
   merge-triggered deploy would then wait for a human click, defeating
   unattended deploys (which is the point of phase 4).
   _(If you ever fall back to an OAuth client secret instead of federation, add
   `TS_OAUTH_SECRET` to the same environment and change the workflow's
   `audience:` to `oauth-secret:` — a deviation from option A, prefer
   federation.)_
3. **General → Workflow permissions**: leave at "Read repository contents"
   (the workflow's top-level `permissions: {}` + per-job block already scope
   it; this setting is a backstop).
4. **Environments → `github-actions-deploy`** is NOT optional — the job
   references it (see B.2). Keep its protection rules to the `main` branch
   rule only. If you additionally want a manual click before every deploy,
   that is a deliberate trade against unattended operation; the §13 Q10 note
   covers it.

**C. Runner registration token (sops-provisioned — owner only)**

The runner module (`nix-config/modules/ai/ai-github-runner/github-runner.nix`)
reads `/run/secrets/github-runner-token`. It must contain a **fine-grained
PAT** (`github_pat_…`, "Read and write" on _Repository self-hosted runners_,
repo `rae-hill/homelab`), **not** a 1-hour registration token: ephemeral mode
re-registers after every job and a registration token dies in an hour.

Verified 2026-12-19: the agent's stored `gh` OAuth token (`gho_…`, scopes
`gist`, `read:org`, `repo`) **can** mint a registration token —
`gh api -X POST repos/rae-hill/homelab/actions/runners/registration-token`
succeeded — but that token is 1-hour-lived and is therefore **not** what the
module should consume. The PAT cannot be minted by an agent (it needs
**Settings → Developer settings → Fine-grained tokens** on the owner account);
the owner creates it:

1. GitHub → Settings → Developer settings → **Fine-grained tokens** → Generate
   new token. Repository access: only `rae-hill/homelab`. Permissions →
   Repository permissions → **Self-hosted runners: Read and write**. Expiry:
   90 days (calendar-rotate).
2. Store it in sops (owner, `sops` is agent-denied):
   `nix-config/system-configs/nixos/secrets/github-runner.yaml`, key
   `github_runner_token`. Then declare it in
   `nix-config/system-configs/nixos/deploy.nix` following the existing
   `pathExists`-gated pattern (the file documents the exact snippet):

   ```nix
   sops.secrets.github_runner_token = {
     sopsFile = ./secrets/github-runner.yaml;
     owner = "root";
     mode = "0400";
     path = "/run/secrets/github-runner-token";
   };
   ```

3. `deploy nixos` (workstation) — or let step D's fleet rollout include it.
   The runner unit is `ConditionPathExists`-gated, so it stays inactive (not
   crash-looping) until the secret exists.
4. Verify: `systemctl status github-runner-homelab`; Settings → Actions →
   Runners shows `nixos-homelab` with labels `self-hosted, Linux, X64, homelab`.
   _(Rotating the PAT: regenerate, `sops` edit, re-run the runner module's
   activation — the module re-registers when the token file content changes.)_

**D. Final manual deploy window** (before the first CI deploy)

Deploy the phase-4 Nix changes with the **manual path** (this runbook above),
in this order — it is the same dependency order CI will use:

```sh
deploy aedilis        # dns — deployer user, sudoers, --ssh
deploy augustus       # idm
deploy cicero         # ca
deploy praeconinus    # app (aarch64; substituteOnDestination still on)
deploy nixos          # workstation — installs the runner module (needs C done)
deploy mini           # darwin — manual until phase 5 (§8.4)
```

Then verify the CI ingress by hand **before** trusting the workflow:

```sh
# from a workstation shell that is NOT in the tailnet ACL as tag:client-deploy this only
# proves the host side; the real proof is the first workflow run's ping step.
tailscale status | grep -E 'aedilis|augustus|cicero|praeconinus'
```

**E. First supervised CI deploy**

1. Merge the phase-4 PR. Do NOT walk away.
2. Watch Actions → `Deploy`. Expected: runner picks it up (`nixos-homelab`),
   tailnet join, `tailscale ping` all four hosts, then morph.
3. **First run recommendation:** use **Run workflow** (`workflow_dispatch`)
   with `dry_run: true` on `main` _before_ relying on the push trigger — it
   evaluates, builds and pushes nothing that activates (morph `dry-activate`)
   and surfaces auth/ACL/build problems without touching production. Then run
   it again with `dry_run: false`.
4. Watch **three consecutive merge-triggered deploys** before calling the path
   routine (plan §12 phase 4).

### Verifying a CI deploy landed

```sh
gh run list --workflow=deploy.yml --limit 5
gh run view <id> --log          # per-host activation lines + health checks
# per-host confirmation (manual path shell, cert auth):
ssh deployer@aedilis.neko-bicolor.ts.net 'readlink /run/current-system'
# compare against the workflow commit
```

### Rollback on the CI path

- **Revert-commit:** revert the offending merge on `main` → open a PR → merge
  → CI redeploys the previous configuration. This is the normal lane; the
  workflow serializes so the revert deploy cannot race a broken one.
- **Per-host generation rollback** is unchanged from the manual path:
  `ssh <host> sudo nixos-rebuild switch --rollback` (owner/Controller; CI
  never runs it).
- **CI credentials must be revoked, not rotated blindly**, if the workflow or
  runner is suspected: Tailscale console → delete the federated identity
  (kills all future `tag:client-deploy` joins); Actions → delete the runner; rotate the
  PAT. Those three are independent, so revoke in that order.
- **Workstation runner down** → the workflow queues; deploy manually with the
  path above, or flip `runs-on` to `ubuntu-latest` (cold build, 1–3 h).

### Known limitations of the CI path (by design, phase 4)

- **mini is NOT deployed by CI** (phase 5). After a merge, run `deploy mini`
  manually — it pulls `origin/main`, so ordering is already safe.
- **The workstation (`nixos`) and home-manager configs are NOT deployed by
  CI** (owner requirement, `deploy/fleet-ci.nix` drops the entry). The runner
  itself only takes effect after a manual `deploy nixos`.
- **No `--reboot`**: kernel/boot changes activate but do not reboot. Schedule
  reboots manually if a change needs one.
- **One runner = one deploy at a time** (concurrency group + single runner).

## Phase 0 — Prerequisites

- [ ] The deploy work is merged to `origin/main` (PR flow —
      `.opencode/skills/controller-workflow/SKILL.md`) and validation is green
      on the merged tree.
- [ ] **Nano enrollment complete** — `docs/nano-yubikey-ssh-enrollment.md`
      steps 1–6 executed: `~/.ssh/yk_ssh_keys/id_ed25519_sk_nano{,.pub}`
      exists, `ssh_sk_pin` sops secret provisioned and activated (askpass
      feeds the PIN), and `ssh -T git@github.com` / commit signing verified.
      Everything below authenticates SSH with this key; without it, deploys
      cannot proceed.
- [ ] Workstation home-manager generation with the new ssh host entries is
      activated (`deploy nixos` covers it, or `home-manager switch`). Note:
      a missing cert file is tolerated by ssh (plain key offered, cert-only
      servers refuse) — nothing breaks before Phase 5.

## Phase 1 — Generate + provision the M2M client secret (owner/Controller)

ONE secret, ONE sops file, two consumers (augustus `basicSecretFile`,
workstation broker). `.sops.yaml`'s single key group (all six host age keys)
makes the shared file decryptable on both hosts.

```sh
cd ~/git/homelab                                   # PRIMARY checkout
umask 077
TMP=$(mktemp /tmp/step-deploy-secret.XXXXXX)
head -c 48 /dev/random | base64 | tr -d '\n=/' | head -c 64 > "$TMP"   # random 64-char secret
sops nix-config/modules/identity/identity-kanidm/secrets/step-deploy-m2m.yaml
#   add exactly one key, value from `cat $TMP` (read it in YOUR terminal):
#     step_deploy_oidc_client_secret: <value>
shred -u "$TMP"
git add nix-config/modules/identity/identity-kanidm/secrets/step-deploy-m2m.yaml
git commit -m "chore(secrets): add step-deploy M2M client secret (encrypted)"
```

Committing the file flips the `builtins.pathExists` gates in
`identity-kanidm/deploy-client.nix` and `system-configs/nixos/deploy.nix` —
both declarations become active on the next eval.

- Optional human backup (1Password Secure Note titled
  `secretspec/homelab/step_deploy_oidc_client_secret`), mirroring the
  `ssh_sk_pin` convention. The secretspec chain is **sops-only** (no 1Password
  provider): deploys must keep working with 1Password down.
- Verify resolution after both profiles are wired:
  `secrets-check augustus --scope step-deploy-m2m` and
  `secrets-check nixos --scope deploy-broker-nixos`.
- **Rotation later** = same file, new value, then deploy augustus + nixos.

## Phase 2 — Deploy augustus (creates the Kanidm M2M client) — OWNER APPROVAL

The nixpkgs kanidm secret-provisioning creates oauth2 client `step-deploy`
and sets its basic secret from the sops file. **Must precede cicero**: the
step-ca provisioner's `Init` fetches this client's well-known document at
startup; a missing client leaves the provisioner disabled until restart
(`repos/step-ca/authority/authority.go:270-282`).

```sh
deploy augustus          # TTY → morph adds --passwd; or remote-build-augustus (legacy)
```

Verify (as an idm admin):

```sh
kanidm system oauth2 show-basic-secret step-deploy   # matches the sops value
```

(The client is declarative; nothing to create by hand. Manual equivalent, if
ever needed: `kanidm system oauth2 create-basic step-deploy "Step SSH Deploy (M2M)" http://127.0.0.1:10001`.)

## Phase 3 — Deploy cicero (activates the step-ca `kanidm-deploy` provisioner) — OWNER APPROVAL

```sh
deploy cicero            # or remote-build-cicero (legacy)
```

Verify:

```sh
step ca provisioner list --ca-url https://ca.plato-splunk.media \
  --root certs/alford-root.crt | jq -r '.[].name'    # expect: kanidm-deploy present
journalctl -u step-ca -n 50 | grep -i "failed to initialize" || true
#   a "failed to initialize OIDC provisioner kanidm-deploy" line here means
#   Phase 2 didn't land — fix, then `systemctl restart step-ca` on cicero.
```

Optional template sandbox (recommended before trusting principals): spin a
throwaway CA per the `adding-client-certs` skill and confirm the custom SSH
template renders `principals: [jacob admin]` and certType user only.

## Phase 4 — Deploy the workstation (broker socket + `deploy-ssh-cert`)

```sh
deploy nixos             # local nixos-rebuild switch (sudo prompt is local)
```

Verify:

```sh
systemctl status deploy-token-broker.socket          # active (listening)
ls -l /run/deploy-token-broker/token.sock            # srw-rw---- deploy-token-broker
getent group deploy-token-broker                     # members: jacob
command -v deploy-ssh-cert                           # on PATH
```

⚠️ **Group membership needs a fresh login**: jacob's existing sessions
(including the T3/opencode service session and agent shells) do NOT carry the
new `deploy-token-broker` supplementary group until re-login/reboot.
Interim one-liner: `sg deploy-token-broker -c "deploy-ssh-cert"`. If the
broker returns "Permission denied" on the socket, this is why.

## Phase 5 — First issuance (the live claim verification)

```sh
# 0. Both steps below need the deploy-token-broker GROUP (the socket is
#    srw-rw---- to it) AND a session that actually carries it — supplementary
#    groups do not apply to sessions started before the workstation deploy.
#    Prefix with `sg deploy-token-broker -c '…'`, or re-login. A failure here
#    looks like "token broker returned no token" with NO new journalctl entry,
#    because the connection dies at the socket before systemd spawns a unit.
#
# NOTE: use `nc -U`, NOT `socat`. socat is not in the operator's shell PATH —
# it is only in deploy-ssh-cert's own runtimeInputs (deploy-ssh-cert.nix:39),
# so the helper itself is unaffected. The system nc is libressl's and supports
# -U (Use UNIX domain socket).
# 1. Broker smoke test — prints a JWT (ey…) with no trailing newline:
nc -U /run/deploy-token-broker/token.sock </dev/null | head -c 40; echo

# 2. VERIFY the client-credentials token claims (plan §3.5 is doc-derived —
#    this is the live proof). Each connection burns one SINGLE-USE token, so
#    capture once and do not reuse it for issuance:
T="$(nc -U /run/deploy-token-broker/token.sock </dev/null)"
step crypto jwt show <<< "$T"        # or: cut -d. -f2 <<<"$T" | base64 -d 2>/dev/null | jq
#    EXPECT:  iss = https://idm.plato-splunk.media/oauth2/openid/step-deploy
#             aud = step-deploy   (string or single-element list)
#             sub non-empty; NO email, NO groups, NO azp
#    If aud/iss differ, STOP — the step-ca provisioner clientID/endpoint must
#    match (identity-step-ca.nix kanidm-deploy) before issuance can work.

# 3. Issue the cert (uses a FRESH token; the one above is now burned —
#    step-ca tokens are single-use):
deploy-ssh-cert --force

# 4. Inspect:
step ssh inspect ~/.ssh/yk_ssh_keys/id_ed25519_sk_nano-cert.pub
#    EXPECT: Type: user cert; Key: sk-ssh-ed25519-cert-v01@openssh.com;
#            Principals: jacob, admin; Valid: ~2h; KeyId: <token sub>
```

## Phase 6 — Test deploy (harmless-first)

```sh
ssh jacob@augustus.plato-splunk.media true   # non-interactive: PIN via askpass, no touch, no browser
deploy praeconinus                           # least-critical remote NixOS host
```

If ssh auth fails: check cert validity (`step ssh inspect`), group membership
(Phase 4 note), and that the target's `sshd -T | grep -i trustedusercakeys`
points at the step-ca SSH user CA (`certs/ssh_user_ca_key.pub`). mini's
macOS sshd config is NOT nix-managed — verify its `TrustedUserCAKeys` once
before the first mini deploy (plan §11.6).

A queued deploy waits for the running one; nothing is cancelled.

## Phase 7 — Fleet rollout

```sh
deploy all        # morph tag order: aedilis(dns) → augustus(idm) → cicero(ca) → praeconinus(app), then nixos, mini
```

- **mini requires pushed state**: `deploy mini` sshes in and runs
  `git pull --ff-only && darwin-rebuild switch --flake .#mini` on mini —
  the work must be merged to `origin/main` first (controller-workflow
  skill), otherwise mini builds stale config.
- Per-host deploys remain available (`deploy <host>`); legacy
  `remote-build-*` devshell commands stay in place as the rollback path
  until morph is proven over a few cycles.

## Post-rollout cleanup (separate, after morph is proven)

1. Remove retired yk1/yk3 static keys from server `authorized_keys`
   (`docs/nano-yubikey-ssh-enrollment.md` §10 tracked item) — cert auth is
   the only path then.
2. Consider retiring the `step ssh proxycommand` interactive flow entirely
   (the `kanidm` OIDC provisioner stays for `step ssh login` emergencies).
3. Rotate the legacy plaintext `clientSecret` of the interactive `kanidm`
   provisioner into sops (pre-existing wart; plan §3.4 — deliberately NOT
   extended by this work).

## Rollback / failure notes

| Situation                                     | Action                                                                                                                                                                                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| morph misbehaves                              | Legacy `remote-build-<host>` devshell commands are untouched and keep working (they use the same ssh identity — keep a valid cert via `deploy-ssh-cert`)                                                                                                      |
| Broker dead / secret wrong                    | `systemctl restart deploy-token-broker.socket`; `journalctl -u 'deploy-token-broker@*.service'`; re-check Phase 1–2 (secret equal on both ends)                                                                                                               |
| Cert expired mid-session                      | Established connections survive (cert checked at auth only); run `deploy-ssh-cert` and reconnect                                                                                                                                                              |
| Broker + cert both unavailable, deploy urgent | Emergency interactive path: `step ssh login --provisioner kanidm <host>` (browser OIDC — the OLD flow, intentionally left working)                                                                                                                            |
| Revert everything                             | Revert the branch commits; deploy augustus (kanidm-provision `autoRemove = true` deletes the `step-deploy` client when its declaration disappears), cicero (provisioner gone), nixos (broker/helper gone); HM generation rollback restores the old ssh config |
| Bad activation on a host                      | morph stops the fleet on a failed health check; roll back that host: `ssh <host> sudo nixos-rebuild switch --rollback` (or the generation picker in `/nix/var/nix/profiles/system`)                                                                           |
