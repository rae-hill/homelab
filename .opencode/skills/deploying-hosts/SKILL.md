---
name: deploying-hosts
description: Deploying homelab hosts (deploy <host> / morph / nixos-rebuild / darwin-rebuild) — ONLY for the owner and the Controller agent (top-level T3 thread). Workers (subagents / child threads) NEVER deploy and never solicit sudo secrets. Use when work merged to origin/main needs to reach augustus/cicero/praeconinus/aedilis/nixos/mini, for the pre-deploy checklist, deploy order constraints, the request_secret sudo mechanics, and post-deploy verification/reporting.
---

# Deploying hosts (owner + Controller only)

## Who may deploy

- **The owner** (interactive, `deploy <host>` auto-adds morph `--passwd` at a
  TTY) and **the Controller agent (top-level T3 thread)** — the same agent
  that merges work into `origin/main` via PR (`controller-workflow` skill).
  Deploying, like publishing, pushes state to the live fleet; it is a
  Controller-level act.
- **Workers (subagents / child threads) and ordinary coding-agent sessions:
  NEVER deploy.** They stop at "committed on my worktree branch" and report
  that a deploy is pending. They must not run `deploy`, `morph`,
  `nixos-rebuild switch`, `darwin-rebuild switch`, or the legacy
  `remote-build-*` commands against any host, and must not solicit a sudo
  password or a `request_secret` for one.
- There is no technical Controller-vs-worker gate in the permission policy
  (`sudo` is denied to agents outright; morph/ssh are not). **This skill +
  AGENTS.md are the policy**; the human gates are the owner approving the
  deploy plan and supplying the one-shot sudo password.

## What runs

- `deploy <host|all|list>` (devshell → `scripts/deploy.sh`,
  `docs/morph-deploy-plan.md`): cert freshness gate (`deploy-ssh-cert`:
  needs-renewal → token-broker socket → `step ssh certificate`), then
  - remote NixOS (aedilis, augustus, cicero, praeconinus): `morph deploy
    deploy/fleet.nix switch --on <host>` — builds the COMMITTED git tree,
    pushes, activates under sudo, runs the no-failed-units health check;
  - nixos (workstation): local `nixos-rebuild switch --flake .#nixos`;
  - mini: ssh → `git pull --ff-only && darwin-rebuild switch --flake .#mini`
    ON mini ⇒ **the work must be merged to `origin/main` first** (Controller
    PR flow) or mini builds stale config.
- Legacy `remote-build-*` devshell commands remain the rollback path until
  morph is proven (`docs/deploy-runbook.md`).

## Pre-deploy checklist (every deploy)

1. **What tree am I deploying?** morph/nix evaluate the committed git state
   of the checkout the command runs from. Deploy from the PRIMARY checkout
   (`~/git/homelab`) after syncing `main` ff-only from `origin/main`
   (`controller-workflow` skill); never deploy an unmerged worktree branch to
   production hosts unless the owner explicitly asked for that branch.
   `git status` clean, `git log -1` is the expected tip.
2. **Validation green on that exact tree**: `yarn lint` / `yarn typecheck` /
   `yarn test` (if TS touched), `nix build .#checks.x86_64-linux.shellcheck`,
   `nix build .#checks.x86_64-linux.formatting`, and `nix eval` of every
   host/home config the merged work touched (`validation` skill).
3. **Deploy order constraints** (`docs/morph-deploy-plan.md` §8, encoded as
   morph tags `dns→idm→ca→app`):
   - **aedilis FIRST** when anything adds/changes DNS records or vhosts —
     Technitium must serve names before other hosts' Caddy asks step-ca for
     ACME certs (2026-11-09 incident, `docs/openclaw-mini-progress.md`).
   - **augustus before cicero** when identity/step-ca M2M pieces change —
     step-ca's OIDC provisioner Init needs the Kanidm client to exist
     (else the provisioner starts disabled until step-ca restarts).
   - **mini LAST and only after the work is merged to `origin/main`** (it
     pulls origin).
   - `deploy all` already encodes this order for a full-fleet rollout.
4. **Owner informed / approval for production**: augustus (Kanidm IDM) and
   cicero (step CA) are live production — the owner approves those deploys
   (the sudo password handoff below is the concrete gate). First-time
   provisioning steps live in `docs/deploy-runbook.md`.
5. **Cert state**: `deploy-ssh-cert` runs automatically; if it fails, fix the
   cause (nano plugged in, broker socket active, secrets provisioned) — do
   NOT reach for `DEPLOY_SKIP_CERT=1` on production hosts (that path exists
   for migration emergencies only and auth will fail anyway without a cert).

## Sudo mechanics (Controller)

`sudo` shell commands are DENIED to agents by permission policy, and morph
needs remote root for activation. **Cross-ref (2026-12-11 audit,
`docs/permission-gates.md`):** under T3 full-access the config-level `deny`
was itself overridden by the injected session wildcard — `request_secret`
was and remains the REAL sudo gate (an agent with no password cannot
activate regardless of permission rules), and the `homelab-permission-gate`
plugin enforces the `sudo`/`sudoedit` DENY at the hook layer where the
config deny could be outvoted (POST-DEPLOY; interim posture per
`docs/permission-gates.md` — until the plugin is deployed, `request_secret`
alone is the gate). The Controller path is a **one-shot secret,
never a standing grant**:

1. `request_secret` with `delivery: "file"` — the owner supplies the remote
   sudo password into a file the agent can read but that never appears in
   chat/logs.
2. `deploy <host> --passcmd "cat <secret-file>"` — morph runs
   `sudo -S -p '' -k --` feeding the password on stdin (`repos`-verified
   morph behavior: flags are `--passwd`/`--passcmd`, NOT
   `--ask-sudo-password`).
3. `shred -u <secret-file>` immediately after; never `cat` it to output,
   never reuse across sessions.

- Humans at a TTY just run `deploy <host>` (morph `--passwd` is added
  automatically when stdin/stderr are TTYs and no sudo flag was given).
- **NOPASSWD sudo is NOT configured anywhere and must not be added** without
  an explicit owner decision (`docs/morph-deploy-plan.md` §9).
- Local `deploy nixos`: `nixos-rebuild` invokes sudo locally — interactive
  for the owner; a Controller uses the same request_secret → `sudo -S` file
  pattern documented in the orchestration rules.

## Post-deploy verification + reporting

- morph already gates on the per-host health check (no failed systemd
  units); a failed check stops a fleet rollout — triage before continuing,
  roll back that host if the activation is bad (`sudo nixos-rebuild switch
  --rollback` on the target).
- **Tailscale upgrades defer to reboot:** `deployer-target` sets
  `systemd.services.tailscaled.restartIfChanged = false` because the CI deploy
  transport is Tailscale SSH — allowing switch-to-configuration to restart
  `tailscaled` kills the activation session itself (hit on the 26.05→26.11
  rollout, tailscale 1.104.5→1.106.3). After a deploy that bumps the tailscale
  package, the running daemon stays on the old binary until the host is
  rebooted or `tailscaled` is restarted manually (not from inside a
  Tailscale SSH deploy command); confirm/plan that reboot after such a bump.
- Spot-check the payload that changed (service responds, cert issued,
  `systemctl status <unit>`, `journalctl -u <unit> -n 50`).
- mini: `openclaw config validate` style app-level checks per
  `docs/openclaw-mini-progress.md` when openclaw changed.
- Report plainly: which hosts, which commit(s)/tree, health-check outcome,
  anything waived by the owner, and whether anything still awaits merge to
  `origin/main`.

## Still forbidden for everyone (Controller included)

- Workers (subagents/children) deploying anything, anywhere, at all.
- Deploying an unvalidated or unmerged tree to production hosts without an
  explicit owner instruction naming that tree.
- Parallel deploys to the same host; deploying while another thread is
  mid-deploy.
- `DEPLOY_SKIP_CERT=1` on production hosts outside a documented emergency.
- Adding NOPASSWD sudo, or persisting sudo passwords anywhere.
- Skipping the mini merged-to-`origin/main`-first rule (stale deploys are
  silent failures).
