# agent-git — the 1Password SSH Lane for Headless Agent Commits/Pushes

> Status: **wiring landed, bot identity confirmed, provisioning pending**
> (2026-12-11). Owner decisions are settled (Violet, 2026-12-11): dedicated
> GitHub machine user, 1Password service-account token in sops, per-invocation
> temporary ssh-agent, human (nano) lane untouched. **Confirmed identity:**
> `rae-hill-bot` (display name "Violet Bot") / `violet-bot@rae-hill.dev` —
> both baked into `scripts/agent-git.sh`; no TODO constants remain. The
> 1Password side **exists**: SSH item **`homelab-agent-ssh-github-key`**,
> service account **`homelab-agent-bot-sa`** (token backed up as 1Password
> item **`homelab-agent-bot-sa-token`**), pubkey registered on the bot as
> **both** Authentication and Signing. **One name pending confirmation:** the
> VAULT (script default `homelab-agents` — a one-line constant; the first live
> `agent-git doctor` verifies it). **Remaining before the lane is live:**
> encrypt the SA token into sops (§3.5), deploy it (§3.7), and run the first
> `agent-git doctor` + smoke test.

## 1. Purpose + threat model

Agents working this repo commit over the owner's YubiKey 5C Nano lane
(`docs/nano-yubikey-ssh-enrollment.md`): commit signing is headless (no-touch
key + PIN via askpass), but **GitHub SSH auth needs a physical touch per new
connection**, amortized by a 15-minute ControlMaster window. When the owner is
not home, agents cannot push. This lane fixes exactly that:

- `scripts/agent-git.sh` (devshell: `agent-git`) commits **and pushes** as a
  **dedicated GitHub machine user (bot)** using an ed25519 SSH keypair that
  lives in **1Password** (item `homelab-agent-ssh-github-key`; vault default
  `homelab-agents` — the one name still pending owner confirmation).
- A **1Password service-account (SA) token** (`homelab-agent-bot-sa`,
  read-only on that one vault, backed up as 1Password item
  `homelab-agent-bot-sa-token`) is the only credential at rest on the
  workstation, deployed by sops-nix
  (`op_agent_sa_token`, 0400, `~/.config/sops-nix/secrets/`, the same landing
  spot as `ssh_sk_pin`).

Why this shape:

| Decision                                    | Rationale                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Bot machine user, not the owner account** | Blast-radius separation: a leaked lane can write to `rae-hill/homelab` only, as an identity that is visibly _not_ the owner. The owner's account compromise stays catastrophic-class, so its keys stay on hardware. Attribution stays honest: bot-authored commits + `Agent-*` trailers (§7).                            |
| **SA token in sops, key in 1Password**      | 1Password is the key's single source of truth: rotation/revocation happens in one place, the **private key never lands in git** (not even encrypted), and the SA token is independently revocable without touching the key. The token grants _read_ on _one vault_.                                                      |
| **Temporary agent, pipe-only key**          | Every invocation: `op item get …                                                                                                                                                                                                                                                                                         |
| **Owner lane untouched**                    | The lane runs `ssh -F /dev/null` with `ControlMaster=no`/`ControlPath=none` and `IdentitiesOnly=yes` + an explicit bot `IdentityFile`: it **cannot** touch the owner's `~/.ssh/config`, her nano key, or her ControlMaster sockets in `~/.ssh/sockets`. The nano lane keeps working exactly as before; this is additive. |
| **Transport stays SSH**                     | No PAT/HTTPS push path is introduced. Same `git@github.com` remote, second identity.                                                                                                                                                                                                                                     |
| **Push stays ask-gated**                    | opencode permissions (`nix-config/modules/ai/ai-opencode/permissions.nix`) allowlist **only `agent-git commit`**. `agent-git push` falls through to the `ask shell *` rule — every push still prompts the owner (the human gate in AGENTS.md "Shared-repo git safety").                                                  |

Residual risk, stated plainly: the SA token file is jacob-readable (0400), so
anything already running **as jacob** could fetch the bot key and push
directly, bypassing the harness ask-gate (e.g. a raw `ssh`/`git` invocation
outside opencode). The fences against that are the bot's scope (one repo,
write), GitHub-side branch protection on `main` (PR-only landing per house
doctrine), and auditability (`Agent-*` trailers + GitHub's bot-account audit
log). The ask-gate protects against _accidental/unattended_ agent pushes, not
against a fully hostile same-user process — same trust model as the nano lane's
PIN file.

## 2. Architecture + identity constants

```
agent shell (opencode / T3 worker, runs as jacob@nixos)
  │
  │  agent-git commit -m "…"          agent-git push -u origin HEAD   ← ASK-GATED
  ▼                                                                    (permissions.nix)
scripts/agent-git.sh   (devshell command `agent-git`)
  │
  ├─ 1. reads SA token ◄── ~/.config/sops-nix/secrets/op_agent_sa_token
  │                          (sops-nix HM secret, 0400; declared in
  │                           nix-config/modules/ai/ai-opencode/agent-git.nix)
  ├─ 2. OP_SERVICE_ACCOUNT_TOKEN=… op item get homelab-agent-ssh-github-key \
  │        --vault homelab-agents --format json --reveal
  │        (1Password = source of truth for the keypair; SA = read-only;
  │         vault name pending confirmation — script constant OP_VAULT)
  ├─ 3. private key ── op | jq | ssh-add - ──► TEMPORARY ssh-agent
  │        public  key ─────────────────────►  $tmp/agent-git.XXXX/bot.pub
  │        (mktemp socket; trap kills agent + removes dir on exit)
  ▼
git -c user.name=rae-hill-bot -c user.email=violet-bot@rae-hill.dev -c gpg.format=ssh
    -c user.signingkey=$tmp/bot.pub -c commit.gpgsign=true
    commit --no-verify …
git push …   (GIT_SSH_COMMAND: ssh -F /dev/null -o IdentityAgent=$tmp/sock
              -o IdentityFile=$tmp/bot.pub -o IdentitiesOnly=yes
              -o ControlMaster=no -o ControlPath=none
              -o StrictHostKeyChecking=accept-new)
  ▼
github.com ── authenticates + verifies as the rae-hill-bot machine user
              (collaborator: Write on rae-hill/homelab, nothing else)
```

Identity + 1Password-name constants live at the top of `scripts/agent-git.sh`
(env overrides exist for every one — a late vault-name correction is a
one-line change):

```sh
BOT_USER="${AGENT_GIT_BOT_USER:-rae-hill-bot}"            # ✅ CONFIRMED — live machine user
BOT_EMAIL="${AGENT_GIT_BOT_EMAIL:-violet-bot@rae-hill.dev}" # ✅ CONFIRMED — real-domain address, verified on the bot account
OP_VAULT="${AGENT_GIT_OP_VAULT:-homelab-agents}"          # ⚠ PENDING — the one name awaiting owner confirmation
OP_ITEM="${AGENT_GIT_OP_ITEM:-homelab-agent-ssh-github-key}" # ✅ CONFIRMED (owner update #3)
```

`BOT_EMAIL` is a **real-domain address** (`violet-bot@rae-hill.dev`), not the
GitHub noreply form — it is **verified on the bot account**, which is what
GitHub requires to show the **Verified** badge (the badge appears only when
the author email is verified on the account whose SSH key signed the commit).

If the owner's actual vault name differs from `homelab-agents`, edit the
`OP_VAULT` default (or export `AGENT_GIT_OP_VAULT`) — nothing else changes;
`agent-git doctor` reports the exact vault/item it tried on any mismatch.

## 3. ONE-TIME OWNER SETUP

All steps are owner-only (browser + 1Password + `sops`; sops and sudo are
denied to agents by policy). Copy-paste in order.

### 3.1 Bot GitHub account — ALREADY CREATED (`rae-hill-bot`)

1. ✅ **Done (owner, 2026-12-11):** the machine user **`rae-hill-bot`** (display
   name "Violet Bot") is live. GitHub's terms permit machine-user accounts for
   automation.
2. ✅ **Done:** the bot's commit email is **`violet-bot@rae-hill.dev`** — a
   real-domain address (not the GitHub noreply form), **verified on the bot
   account**. This is the `BOT_EMAIL` now baked into `scripts/agent-git.sh`.
3. As `rae-hill`: **rae-hill/homelab → Settings → Collaborators → Add people**
   → invite `rae-hill-bot` → role **Write**. Nothing more (no admin, no org
   access).

### 3.2 1Password vault + SSH key item — ALREADY CREATED

4. ✅ **Done (owner, 2026-12-11):** the SSH item
   **`homelab-agent-ssh-github-key`** exists (ed25519 keypair generated by
   1Password, empty passphrase, `private key` / `public key` fields). It lives
   in the vault the script targets as `OP_VAULT` — default **`homelab-agents`**,
   which is the **one name still pending owner confirmation** (§2). The script
   resolves the item/vault by name (overrides: `AGENT_GIT_OP_VAULT` /
   `AGENT_GIT_OP_ITEM`); the first live `agent-git doctor` verifies them
   authoritatively — if the vault name differs, correct the `OP_VAULT` default
   (one line) or export the override.

### 3.3 Pubkey registration on the bot account — ALREADY DONE

5. ✅ **Done (owner, 2026-12-11):** the item's public key is registered on
   `rae-hill-bot`. For the record, it must be registered **twice** — Key type
   **Authentication Key** (makes pushes work) and Key type **Signing Key**
   (makes commits show the **Verified** badge); same two-registration pattern
   as the nano runbook §5. `agent-git doctor` + the §3.7 smoke test verify
   both legs.

### 3.4 Service account — ALREADY CREATED (`homelab-agent-bot-sa`)

6. ✅ **Done (owner, 2026-12-11):** the 1Password service account
   **`homelab-agent-bot-sa`** exists. Intended grant (verify in the 1Password
   UI if it was created earlier): the agent vault (default name
   `homelab-agents`, pending confirmation) **only**, permission **Read Items**
   (NOT "Manage vault", NOT write; no other vaults).
7. The token (starts with `ops_…`) is shown **once** at creation; the owner
   keeps a **backup copy** as 1Password item **`homelab-agent-bot-sa-token`**
   (a Secure Note / password item in the same vault). ⚠ The script reads the
   token from the **sops-deployed file** (§3.5) — it does **NOT** read this
   backup item; the backup exists only so a human can recover/re-encrypt the
   value. Take the token to §3.5. Set an expiry if the plan supports it and
   diarize the rotation (§5).

### 3.5 Encrypt the token into the repo (sops — owner only)

8. In the PRIMARY checkout (or this PR's branch, before merge):

```sh
cd ~/git/homelab
sops nix-config/modules/ai/ai-opencode/secrets/agent-git.yaml
```

New file — sops picks recipients from the root `.sops.yaml` (creation rule
`secrets/([^/]+/)?[^/]+\.(yaml|json|env|ini)$` matches this path; encrypts to
all six host age keys). The value is the `ops_…` token of the service account
**`homelab-agent-bot-sa`** (§3.4; backup copy: 1Password item
`homelab-agent-bot-sa-token`). The file contents must be exactly one key —
**the value MUST be a quoted string**: unquoted scalars are typed by YAML
(`type:int` has bitten this repo twice — a leading `ops_` is safe today, but
quote it so a future token format can't regress):

```yaml
op_agent_sa_token: "ops_PASTE-THE-SERVICE-ACCOUNT-TOKEN-HERE"
```

9. Save, then commit the ciphertext (safe for git):

```sh
git add nix-config/modules/ai/ai-opencode/secrets/agent-git.yaml
git commit --no-verify -m "chore(secrets): add agent-git 1Password SA token (encrypted)"
```

Committing the file flips the `builtins.pathExists` gate in
`nix-config/modules/ai/ai-opencode/agent-git.nix` — the sops declaration
becomes active on the next eval. **Until this file is committed, the wiring in
this PR is inert by design** (everything builds and evaluates green; the lane
just reports "SA token file not readable").

### 3.6 Confirm the bot identity constants — DONE

10. ✅ **Done (owner, 2026-12-11):** both constants are baked into
    `scripts/agent-git.sh` — `BOT_USER=rae-hill-bot`,
    `BOT_EMAIL=violet-bot@rae-hill.dev`. No TODO constants remain. To test
    other identities without editing the file:
    `AGENT_GIT_BOT_USER=… AGENT_GIT_BOT_EMAIL=… agent-git doctor`.

### 3.7 Deploy the token file + verify

11. On the workstation (owner/Controller only — deploys are restricted):
    `deploy nixos` (or a jacob-only `home-manager switch` on the flake's
    `jacob@nixos`), then:

```sh
ls -l ~/.config/sops-nix/secrets/op_agent_sa_token   # -r-------- jacob (0400)
zsh -c 'echo $OP_AGENT_SA_TOKEN_FILE'                # → the same path
agent-git doctor                                     # → ALL PASS (§4)
```

`agent-git doctor` checks, in order: required commands, token file, bot
identity (INFO), SA auth + vault/item reachability, key fields non-empty,
temp-agent round-trip (fingerprint match), and `ssh -T git@github.com` over
the lane reporting `Hi rae-hill-bot!`.

12. Smoke test end-to-end (scratch branch, then delete it):

```sh
git switch -c scratch/agent-git-smoke
echo ok > /dev/null
agent-git commit --allow-empty -m "chore(agent-git): lane smoke test" \
  -m "Agent-Model: owner-manual"
agent-git push -u origin scratch/agent-git-smoke   # ask-prompt expected under an agent harness
# → GitHub: commit authored BY the bot, "Verified" badge, signature = bot signing key
git push origin --delete scratch/agent-git-smoke   # (owner lane)
```

13. Optional: `secrets-check nixos --scope opencode` now resolves
    `op_agent_sa_token` (it reports it missing until step 9 lands).

## 4. Agent usage

Workers/Controllers keep following AGENTS.md ("Commits", "Shared-repo git
safety") — this lane changes _how_ the git plumbing authenticates, not the
doctrine (workers still never push; Controllers still gate on reviews).

```sh
# Commit (allowlisted — no ask-prompt). All git-commit args pass through;
# identity + signing are injected per-invocation via `git -c` (repo/user
# config is never mutated). Always add the Agent-Model trailer yourself:
agent-git commit -m "feat(x): …" -m "Agent-Model: <provider>/<model>"
agent-git commit -a --no-edit          # amend-style flows work too

# Push (ASK-GATED — the owner sees a prompt; that is deliberate):
agent-git push -u origin feat/my-branch

# Diagnostics (anytime; read-only):
agent-git doctor
```

Without the devshell, call the file directly: `scripts/agent-git.sh commit …`
(both spellings are allowlisted for commit; push asks either way).

Expected harness behavior: `agent-git commit` runs silently-approved;
`agent-git push` raises the opencode/T3 ask-prompt (rule `ask shell *` —
nothing allowlists push). If a worker needs a push, it stops and reports per
the worker contract; the Controller/owner decides.

## 5. Rotation + revocation

Neither procedure requires any git-history change — signatures on old commits
keep verifying while the old signing key stays registered on the bot account;
remove it only if the key itself is compromised (old commits then show
_Unverified_, which is the honest signal).

**SA token compromised / expiry rotation:**

1. 1Password → Service Accounts → `homelab-agent-bot-sa` →
   **rotate/regenerate** the token (the old token dies immediately).
2. Update the 1Password backup item **`homelab-agent-bot-sa-token`** with the
   new value (keep the human-recovery copy current).
3. Owner: `sops nix-config/modules/ai/ai-opencode/secrets/agent-git.yaml`,
   replace the quoted value, save, commit the ciphertext.
4. `deploy nixos` (or HM switch) → `agent-git doctor` → ALL PASS.

**Bot SSH key compromised:**

1. 1Password → the agent vault → `homelab-agent-ssh-github-key` →
   **regenerate the keypair** (or delete the item and recreate it with the
   same title — the script resolves by name).
2. Bot account → Settings → SSH and GPG keys → **delete the OLD key's two
   registrations** (Authentication + Signing), add the NEW public key as both
   types (§3.3).
3. Nothing to redeploy — the next `agent-git` invocation fetches the new key.
   Confirm with `agent-git doctor`.

**Full lane kill-switch (emergency):** revoke the SA token (1) — the lane dies
instantly at the `op item get` step; or remove the bot's repo access entirely
(GitHub → Collaborators → remove) — pushes die at GitHub. The owner's nano
lane is unaffected either way.

## 6. Failure modes

| Symptom                                                        | Cause / fix                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-git: SA token file not readable: …/op_agent_sa_token`   | §3.5 not done (encrypted yaml uncommitted) or §3.7 not deployed. Check `git log -- nix-config/modules/ai/ai-opencode/secrets/agent-git.yaml`, then HM-switch. Override path: `OP_AGENT_SA_TOKEN_FILE`.                                                                             |
| `op item get failed … 401/403 / invalid service account token` | SA token revoked, expired, or edited wrong (YAML re-typing — keep it quoted). Rotate per §5, re-encrypt, switch.                                                                                                                                                                   |
| `op … isn't an item in the "<vault>" vault`                    | Vault name differs from the pending default (`homelab-agents` — confirm + fix the `OP_VAULT` constant), or item/vault renamed/deleted (expected names: `homelab-agent-ssh-github-key` in the agent vault). Overrides for one-off runs: `AGENT_GIT_OP_ITEM` / `AGENT_GIT_OP_VAULT`. |
| `jq … no field matching PRIVATE_KEY`                           | Item is not an SSH-category keypair, or fields were renamed. Regenerate per §3.2 (the selector tries purpose → id → label, so stock 1Password SSH items always match).                                                                                                             |
| `loading the bot private key into the temporary agent failed`  | Key carries a passphrase (must be empty — §3.2), or op returned an error page (check the printed `op:` lines). `op` unreachable (network/DNS) shows here too: 1Password must be up for the lane to work.                                                                           |
| push: `Permission denied (publickey)`                          | Pubkey not registered on the **bot** account as an **Authentication Key** (§3.3), registered on the wrong account, or bot lost repo access. The `agent-git doctor` github.com check shows which account the lane authenticates as.                                                 |
| Commits show **Unverified** on GitHub                          | Signing key not registered as **Signing Key** type (§3.3), or the author email is not verified on the bot account — it must be exactly `violet-bot@rae-hill.dev` (§3.1 step 2).                                                                                                    |
| `ssh-keygen -Y sign failed` during commit                      | The temp agent died mid-run (OOM/kill) or `SSH_AUTH_SOCK` was overridden by the caller. Re-run; if persistent, `agent-git doctor`.                                                                                                                                                 |
| Lane hangs on first push from a fresh machine                  | Host-key pinning prompt — the lane uses `StrictHostKeyChecking=accept-new`, so this should not happen; if it does, `ssh -T git@github.com` once via the owner lane to pin github.com in `~/.ssh/known_hosts`.                                                                      |
| Stale agents / temp dirs after a `kill -9` of the script       | The trap can't run under SIGKILL. Clean up: `pkill -f 'ssh-agent -a /tmp/agent-git'` and `rm -rf /tmp/agent-git.*`. (Normal exits — including Ctrl-C and errors — always clean up; verified.)                                                                                      |
| Owner's nano lane misbehaves after using agent-git             | Should be impossible by construction (`-F /dev/null`, own socket, no ControlMaster use). If seen, treat as a bug: capture `GIT_SSH_COMMAND`/`SSH_AUTH_SOCK` from the failing shell and report — do not "fix" by editing the owner's ssh config.                                    |

## 7. Attribution (read this before trusting a bot commit)

Commits made through this lane are **authored and committed by the bot**
(`user.name`/`user.email` = bot identity) and carry the bot's **Verified**
badge — GitHub attributes them to the machine user, _not_ to the owner and
_not_ to the model that wrote them. The real actor attribution stays in the
trailers: husky's `prepare-commit-msg` appends `Agent-Tool` /
`Agent-Session` / `Agent-Host` (it runs even under `--no-verify`), and agents
must supply `Agent-Model: <provider>/<model>` in the message themselves
(AGENTS.md "Commits"). Controllers verify trailers before merge — a bot
commit without `Agent-*` trailers is a process failure; surface it.

The owner's own commits (nano lane, `Jacob Alford <violet@rae-hill.dev>`) are
untouched and remain the visually distinct human identity in history.

## 8. File map

| Piece                      | Where                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lane script                | `scripts/agent-git.sh` (devshell command `agent-git` in `flake.nix`; ShellCheck-gated via `flake.lintedShellScripts`)                                   |
| HM sops secret declaration | `nix-config/modules/ai/ai-opencode/agent-git.nix` (pathExists-gated; imported by `program.nix` → jacob@nixos)                                           |
| Encrypted SA token (owner) | `nix-config/modules/ai/ai-opencode/secrets/agent-git.yaml` — **does not exist until §3.5**                                                              |
| SecretSpec declaration     | `nix-config/modules/ai/ai-opencode/secretspec.toml` (`op_agent_sa_token`, profile `nixos`, scope `opencode`)                                            |
| Permission allowlist       | `nix-config/modules/ai/ai-opencode/permissions.nix` (commit allowed, push ask-gated)                                                                    |
| Owner lane (unchanged)     | `nix-config/modules/shell/shell-ssh-sk.nix`, `home-configs/jacob-nixos.nix` (github.com ssh block + git signing), `docs/nano-yubikey-ssh-enrollment.md` |
