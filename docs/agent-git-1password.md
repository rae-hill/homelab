# agent-git — the 1Password Lane for Headless Agent Commits, Pushes & Approvals

> Status: **wiring landed, bot identity confirmed, provisioning pending**
> (2026-12-11). Owner decisions are settled (Violet, 2026-12-11): dedicated
> GitHub machine user, 1Password service-account token in sops, per-invocation
> temporary ssh-agent, human (nano) lane untouched. **Confirmed identity:**
> `rae-hill-bot` (display name "Violet Bot") / `violet-bot@rae-hill.dev` —
> both baked into `scripts/agent-git.sh`; no TODO constants remain. The
> 1Password side **exists**: SSH item **`homelab-agent-ssh-github-key`**,
> service account **`homelab-agent-bot-sa`** (token backed up as 1Password
> item **`homelab-agent-bot-sa-token`**), pubkey registered on the bot as
> **both** Authentication and Signing. **All names are confirmed** (vault
> `homelab-agents` — owner update #4, 2026-12-11). **Scope extension
> (owner-approved):** a third subcommand `approve` posts formal PR approvals
> as the bot via a fine-grained PAT — the PAT item
> **`homelab-agent-github-pat` is OWNER-SETUP-PENDING** (§3.4b); until it
> exists, `approve` fails with a clear pending message and `doctor` reports
> it as pending (not failure). **Remaining before the lanes are live:**
> encrypt the SA token into sops (§3.5), create + store the bot PAT (§3.4b),
> deploy (§3.7), and run the first `agent-git doctor` + smoke test.

## 1. Purpose + threat model

Agents working this repo commit over the owner's YubiKey 5C Nano lane
(`docs/nano-yubikey-ssh-enrollment.md`): commit signing is headless (no-touch
key + PIN via askpass), but **GitHub SSH auth needs a physical touch per new
connection**, amortized by a 15-minute ControlMaster window. When the owner is
not home, agents cannot push. This lane fixes exactly that:

- `scripts/agent-git.sh` (devshell: `agent-git`) commits **and pushes** as a
  **dedicated GitHub machine user (bot)** using an ed25519 SSH keypair that
  lives in **1Password** (vault `homelab-agents`, item
  `homelab-agent-ssh-github-key`).
- `agent-git approve <pr>` posts a **formal PR approval** as the bot via
  `gh pr review --approve`, authenticated with a **fine-grained PAT** for the
  bot (1Password item `homelab-agent-github-pat`, scope: `rae-hill/homelab`
  only, `pull_requests: write`, deliberately **no** `contents: write` —
  approval-only, it cannot push code). Needed because the owner's hardened
  ruleset requires one formal approval per PR (`require_last_push_approval`)
  and the Controller's `gh` identity (`rae-hill`) is the PR **author** — which
  GitHub never lets approve its own PRs. The bot is the designated approver
  identity for delegated reviewer agents (doctrine amendment landing
  separately).
- A **1Password service-account (SA) token** (`homelab-agent-bot-sa`,
  read-only on that one vault, backed up as 1Password item
  `homelab-agent-bot-sa-token`) is the only credential at rest on the
  workstation, deployed by sops-nix
  (`op_agent_sa_token`, 0400, `~/.config/sops-nix/secrets/`, the same landing
  spot as `ssh_sk_pin`).

Why this shape:

| Decision                                    | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Bot machine user, not the owner account** | Blast-radius separation: a leaked lane can write to `rae-hill/homelab` only, as an identity that is visibly _not_ the owner. The owner's account compromise stays catastrophic-class, so its keys stay on hardware. Attribution stays honest: bot-authored commits + `Agent-*` trailers (§7).                                                                                                                                                      |
| **SA token in sops, key in 1Password**      | 1Password is the key's single source of truth: rotation/revocation happens in one place, the **private key never lands in git** (not even encrypted), and the SA token is independently revocable without touching the key. The token grants _read_ on _one vault_.                                                                                                                                                                                |
| **Temporary agent, pipe-only key**          | Every invocation: `op item get … \| ssh-add -` streams the private key straight into a throwaway `ssh-agent` on a `mktemp` socket; an EXIT/INT/TERM trap kills the agent and removes the dir. The plaintext key never touches disk and never enters a shell variable. The approve lane follows the same discipline: the PAT flows `op` → a local variable → the child `gh` process's env (`GH_TOKEN=…`) only — never disk, never argv, never logs. |
| **Owner lane untouched**                    | The lane runs `ssh -F /dev/null` with `ControlMaster=no`/`ControlPath=none` and `IdentitiesOnly=yes` + an explicit bot `IdentityFile`: it **cannot** touch the owner's `~/.ssh/config`, her nano key, or her ControlMaster sockets in `~/.ssh/sockets`. The nano lane keeps working exactly as before; this is additive.                                                                                                                           |
| **Git transport stays SSH**                 | No PAT/HTTPS path for git push/fetch. Same `git@github.com` remote, second identity. The approve lane's PAT is an **API** credential (`gh pr review`), not git transport.                                                                                                                                                                                                                                                                          |
| **Approve lane = approval-only PAT**        | The bot PAT carries `pull_requests: write` on `rae-hill/homelab` and **no `contents: write`** — even a fully leaked approve credential cannot push or merge code, only post reviews. Author-vs-approver separation is GitHub-enforced: the bot cannot approve a PR it authored (and it never authors PRs — Controllers push those as `rae-hill` via the owner lane / `gh`).                                                                        |
| **Push and approve stay ask-gated**         | opencode permissions (`nix-config/modules/ai/ai-opencode/permissions.nix`) allowlist **only `agent-git commit`**. `agent-git push` and `agent-git approve` fall through to the `ask shell *` rule — every publish-lane write still prompts the owner (the human gate in AGENTS.md "Shared-repo git safety").                                                                                                                                       |

Residual risk, stated plainly: the SA token file is jacob-readable (0400), so
anything already running **as jacob** could fetch the bot key (and, once §3.4b
lands, the approve PAT) and push/approve directly, bypassing the harness
ask-gate (e.g. a raw `ssh`/`git`/`gh` invocation outside opencode). The fences
against that are the bot's scope (one repo, write; the PAT even narrower —
reviews only), GitHub-side branch protection on `main` (PR-only landing +
required approval per house doctrine), and auditability (`Agent-*` trailers +
GitHub's bot-account audit log). The ask-gate protects against
_accidental/unattended_ agent pushes, not against a fully hostile same-user
process — same trust model as the nano lane's PIN file.

## 2. Architecture + identity constants

```
agent shell (opencode / T3 worker, runs as jacob@nixos)
  │
  │  agent-git commit -m "…"          agent-git push -u origin HEAD   ← ASK-GATED
  │                                   agent-git approve <pr>          ← ASK-GATED
  ▼                                                                    (permissions.nix)
scripts/agent-git.sh   (devshell command `agent-git`)
  │
  ├─ 1. reads SA token ◄── ~/.config/sops-nix/secrets/op_agent_sa_token
  │                          (sops-nix HM secret, 0400; declared in
  │                           nix-config/modules/ai/ai-opencode/agent-git.nix)
  ├─ 2. OP_SERVICE_ACCOUNT_TOKEN=… op item get homelab-agent-ssh-github-key \
  │        --vault homelab-agents --format json --reveal
  │        (1Password = source of truth for the keypair; SA = read-only)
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

approve lane (no SSH, no temp agent — HTTPS API only):
  op item get homelab-agent-github-pat --vault homelab-agents   (PAT item, §3.4b)
    │   PAT ── local variable ──► GH_TOKEN=… child env ONLY (never disk/argv/logs)
    ▼
  gh pr review <pr> --repo rae-hill/homelab --approve --body "…"
    ▼
  github.com ── review posted as rae-hill-bot
              (fine-grained PAT: pull_requests:write ONLY — no contents:write,
               so this credential can approve but never push/merge code)
```

Identity + 1Password-name constants live at the top of `scripts/agent-git.sh`.
They stay parameterized as good practice (env override per constant; a rename
is a one-line change):

```sh
BOT_USER="${AGENT_GIT_BOT_USER:-rae-hill-bot}"            # ✅ CONFIRMED — live machine user
BOT_EMAIL="${AGENT_GIT_BOT_EMAIL:-violet-bot@rae-hill.dev}" # ✅ CONFIRMED — real-domain address, verified on the bot account
OP_VAULT="${AGENT_GIT_OP_VAULT:-homelab-agents}"          # ✅ CONFIRMED (owner update #4)
OP_ITEM="${AGENT_GIT_OP_ITEM:-homelab-agent-ssh-github-key}" # ✅ CONFIRMED (owner update #3)
OP_ITEM_PAT="${AGENT_GIT_OP_ITEM_PAT:-homelab-agent-github-pat}" # ⚠ name agreed; ITEM OWNER-SETUP-PENDING (§3.4b)
REPO="${AGENT_GIT_REPO:-rae-hill/homelab}"                # approve-lane target repo
```

`BOT_EMAIL` is a **real-domain address** (`violet-bot@rae-hill.dev`), not the
GitHub noreply form — it is **verified on the bot account**, which is what
GitHub requires to show the **Verified** badge (the badge appears only when
the author email is verified on the account whose SSH key signed the commit).

All names are owner-confirmed; should anything ever be renamed in 1Password,
the constants (or one-off `AGENT_GIT_OP_*` exports) are the only edit needed —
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

4. ✅ **Done (owner, 2026-12-11):** vault **`homelab-agents`** (name confirmed)
   holds the SSH item **`homelab-agent-ssh-github-key`** (ed25519 keypair
   generated by 1Password, empty passphrase, `private key` / `public key`
   fields). The script targets exactly these names (kept parameterized;
   overrides: `AGENT_GIT_OP_VAULT` / `AGENT_GIT_OP_ITEM`); the first live
   `agent-git doctor` verifies them end-to-end.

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
   UI if it was created earlier): **`homelab-agents` only**, permission
   **Read Items** (NOT "Manage vault", NOT write; no other vaults).
7. The token (starts with `ops_…`) is shown **once** at creation; the owner
   keeps a **backup copy** as 1Password item **`homelab-agent-bot-sa-token`**
   (a Secure Note / password item in the same vault). ⚠ The script reads the
   token from the **sops-deployed file** (§3.5) — it does **NOT** read this
   backup item; the backup exists only so a human can recover/re-encrypt the
   value. Take the token to §3.5. Set an expiry if the plan supports it and
   diarize the rotation (§5).

### 3.4b Bot GitHub fine-grained PAT — approval lane (⚠ OWNER SETUP PENDING)

The `approve` lane's credential. Expected 1Password item title:
**`homelab-agent-github-pat`** in vault **`homelab-agents`** — until it
exists, `agent-git approve` fails with a clear "OWNER SETUP STEP PENDING"
message and `agent-git doctor` reports it as pending (WARN, not FAIL).

- **Logged in AS `rae-hill-bot`** (not `rae-hill`): **Settings → Developer
  settings → Fine-grained personal access tokens → Generate new token**
  (<https://github.com/settings/personal-access-tokens/new> is the owner
  account's — use the bot's own equivalent under its avatar → Settings).
- Token name: **`homelab-agent-git-approve`**; Expiration: per owner policy
  (calendar-rotate; §5).
- **Repository access: Only select repositories → `rae-hill/homelab`**.
- **Permissions: Pull requests → Read and write.** Nothing else — in
  particular **NO Contents permission** (the approval-only fence: this token
  can review, never push/merge). Metadata: Read-only (forced).
- **Generate token**, copy it NOW (starts with `github_pat_…`, shown once).
- Store it in 1Password: vault **`homelab-agents`**, **New Item** (API
  Credential / Password / Login category all work — the script's field
  selector tries purpose=PASSWORD → id/label in {credential,password,token,pat}
  → any concealed field), title **exactly `homelab-agent-github-pat`**, paste
  the token into the credential/password field.
- The existing SA (`homelab-agent-bot-sa`) already has read access to the
  whole vault — **no new grant needed**.
- Verify: `agent-git doctor` → the "approve lane" block reports PASS for the
  PAT item and `gh authenticates as 'rae-hill-bot'`.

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
temp-agent round-trip (fingerprint match), `ssh -T git@github.com` over the
lane reporting `Hi rae-hill-bot!`, and the **approve lane**: PAT item
`homelab-agent-github-pat` present with a non-empty credential field
(missing item = WARN "pending owner setup §3.4b", not a failure) plus `gh api
user` authenticating as `rae-hill-bot` via the PAT (value never printed).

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

    Approve-lane smoke (after §3.4b): open a throwaway PR from the owner
    account, then `agent-git approve <pr>` — the review must appear as
    **rae-hill-bot ✓ Approved**. (A bot can never approve a PR it authored;
    use an owner-opened PR for the smoke test.) Close + delete afterwards.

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

# Approve a PR as the bot (ASK-GATED — a publish-lane write, like push).
# For delegated reviewer agents per the doctrine amendment; requires the
# §3.4b PAT item. Default body: "Approved via delegated review (agent-git
# approve lane)." — override with --body:
agent-git approve 42
agent-git approve 42 --body "Approved per delegated review: findings 1-3 addressed."

# Diagnostics (anytime; read-only):
agent-git doctor
```

Without the devshell, call the file directly: `scripts/agent-git.sh commit …`
(both spellings are allowlisted for commit; push and approve ask either way).

Expected harness behavior: `agent-git commit` runs silently-approved;
`agent-git push` and `agent-git approve` raise the opencode/T3 ask-prompt
(rule `ask shell *` — nothing allowlists them). If a worker needs a push or an
approval, it stops and reports per the worker contract; the Controller/owner
decides. Note for reviewer agents: a formal approval is a REVIEW OUTCOME —
only post it when the findings contract says approve; `agent-git approve`
never substitutes for the reviewer's own verdict.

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

1. 1Password → `homelab-agents` → `homelab-agent-ssh-github-key` →
   **regenerate the keypair** (or delete the item and recreate it with the
   same title — the script resolves by name).
2. Bot account → Settings → SSH and GPG keys → **delete the OLD key's two
   registrations** (Authentication + Signing), add the NEW public key as both
   types (§3.3).
3. Nothing to redeploy — the next `agent-git` invocation fetches the new key.
   Confirm with `agent-git doctor`.

**Approve PAT compromised / expiry rotation:**

1. GitHub as `rae-hill-bot` → Settings → Developer settings → Fine-grained
   tokens → **revoke** the old `homelab-agent-git-approve` token and
   **generate a new one** with the identical scope (`rae-hill/homelab` only,
   Pull requests R/W, nothing else — §3.4b).
2. 1Password → `homelab-agents` → `homelab-agent-github-pat` → replace the
   credential field value.
3. **Nothing else to do** — no sops re-encryption, no deploy, no repo change:
   the script fetches the PAT from 1Password at every invocation. Confirm
   with `agent-git doctor` (the gh-identity check exercises the new token).

**Full lane kill-switch (emergency):** revoke the SA token (1) — the lane dies
instantly at the `op item get` step; or remove the bot's repo access entirely
(GitHub → Collaborators → remove) — pushes die at GitHub. The owner's nano
lane is unaffected either way.

## 6. Failure modes

| Symptom                                                          | Cause / fix                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-git: SA token file not readable: …/op_agent_sa_token`     | §3.5 not done (encrypted yaml uncommitted) or §3.7 not deployed. Check `git log -- nix-config/modules/ai/ai-opencode/secrets/agent-git.yaml`, then HM-switch. Override path: `OP_AGENT_SA_TOKEN_FILE`.                                              |
| `op item get failed … 401/403 / invalid service account token`   | SA token revoked, expired, or edited wrong (YAML re-typing — keep it quoted). Rotate per §5, re-encrypt, switch.                                                                                                                                    |
| `op … isn't an item in the "homelab-agents" vault`               | Item or vault renamed/deleted in 1Password (confirmed names: `homelab-agent-ssh-github-key` in `homelab-agents`). Restore them, or update the `OP_VAULT`/`OP_ITEM` constants + this doc (one-off runs: `AGENT_GIT_OP_ITEM` / `AGENT_GIT_OP_VAULT`). |
| `jq … no field matching PRIVATE_KEY`                             | Item is not an SSH-category keypair, or fields were renamed. Regenerate per §3.2 (the selector tries purpose → id → label, so stock 1Password SSH items always match).                                                                              |
| `loading the bot private key into the temporary agent failed`    | Key carries a passphrase (must be empty — §3.2), or op returned an error page (check the printed `op:` lines). `op` unreachable (network/DNS) shows here too: 1Password must be up for the lane to work.                                            |
| push: `Permission denied (publickey)`                            | Pubkey not registered on the **bot** account as an **Authentication Key** (§3.3), registered on the wrong account, or bot lost repo access. The `agent-git doctor` github.com check shows which account the lane authenticates as.                  |
| Commits show **Unverified** on GitHub                            | Signing key not registered as **Signing Key** type (§3.3), or the author email is not verified on the bot account — it must be exactly `violet-bot@rae-hill.dev` (§3.1 step 2).                                                                     |
| `ssh-keygen -Y sign failed` during commit                        | The temp agent died mid-run (OOM/kill) or `SSH_AUTH_SOCK` was overridden by the caller. Re-run; if persistent, `agent-git doctor`.                                                                                                                  |
| approve: `PAT item not found — OWNER SETUP STEP PENDING`         | The §3.4b PAT item (`homelab-agent-github-pat`) doesn't exist in the vault yet — owner setup step pending, not a malfunction. `agent-git doctor` reports it as WARN/pending, not FAIL.                                                              |
| approve: `gh pr review failed` with 401 / `Bad credentials`      | PAT expired or revoked → rotate per §5 (revoke + regenerate on GitHub, update the 1Password item; no redeploy needed).                                                                                                                              |
| approve: 403 `Resource not accessible by personal access token`  | PAT scope wrong (needs Pull requests **Read and write** on `rae-hill/homelab` — §3.4b), or the PR number doesn't exist in that repo.                                                                                                                |
| approve: `Can not approve your own pull request`                 | The PAT belongs to the PR's author — the stored token is `rae-hill`'s (or the PR was opened by the bot), not the bot's approval-only PAT. doctor's gh-identity check (`gh api user` → must be `rae-hill-bot`) catches a wrong-token mix-up.         |
| doctor: `gh authenticated as '<other>', expected 'rae-hill-bot'` | Wrong PAT stored in `homelab-agent-github-pat` (e.g. an owner-account token). Replace it with the bot's fine-grained PAT (§3.4b).                                                                                                                   |
| Lane hangs on first push from a fresh machine                    | Host-key pinning prompt — the lane uses `StrictHostKeyChecking=accept-new`, so this should not happen; if it does, `ssh -T git@github.com` once via the owner lane to pin github.com in `~/.ssh/known_hosts`.                                       |
| Stale agents / temp dirs after a `kill -9` of the script         | The trap can't run under SIGKILL. Clean up: `pkill -f 'ssh-agent -a /tmp/agent-git'` and `rm -rf /tmp/agent-git.*`. (Normal exits — including Ctrl-C and errors — always clean up; verified.)                                                       |
| Owner's nano lane misbehaves after using agent-git               | Should be impossible by construction (`-F /dev/null`, own socket, no ControlMaster use). If seen, treat as a bug: capture `GIT_SSH_COMMAND`/`SSH_AUTH_SOCK` from the failing shell and report — do not "fix" by editing the owner's ssh config.     |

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

The same applies to **approvals**: a review posted via `agent-git approve`
shows as **rae-hill-bot ✓ Approved** — GitHub attributes it to the machine
user, not to the delegated reviewer agent that produced the verdict. The
reviewer's findings contract (its report back to the Controller) is the real
attribution record; the approval body should reference the delegated review
(default body does), and the Controller cross-checks approval against the
reviewer's reported verdict before merging. An `agent-git approve` with no
matching delegated-review report is a process failure — surface it.

The owner's own commits (nano lane, `Jacob Alford <violet@rae-hill.dev>`) are
untouched and remain the visually distinct human identity in history.

## 8. File map

| Piece                      | Where                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lane script                | `scripts/agent-git.sh` (devshell command `agent-git` in `flake.nix`; ShellCheck-gated via `flake.lintedShellScripts`)                                   |
| HM sops secret declaration | `nix-config/modules/ai/ai-opencode/agent-git.nix` (pathExists-gated; imported by `program.nix` → jacob@nixos)                                           |
| Encrypted SA token (owner) | `nix-config/modules/ai/ai-opencode/secrets/agent-git.yaml` — **does not exist until §3.5**                                                              |
| SecretSpec declaration     | `nix-config/modules/ai/ai-opencode/secretspec.toml` (`op_agent_sa_token`, profile `nixos`, scope `opencode`)                                            |
| Permission allowlist       | `nix-config/modules/ai/ai-opencode/permissions.nix` (commit allowed; push + approve ask-gated)                                                          |
| Owner lane (unchanged)     | `nix-config/modules/shell/shell-ssh-sk.nix`, `home-configs/jacob-nixos.nix` (github.com ssh block + git signing), `docs/nano-yubikey-ssh-enrollment.md` |
