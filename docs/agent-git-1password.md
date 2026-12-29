# agent-git — the 1Password Lane for Headless Agent Commits, Pushes & Approvals

> Status: **wiring landed, identities confirmed, SA tokens encrypted
> (`fa35e548fe`) — deploy pending**
> (2026-12-11). Owner decisions are settled (Violet, 2026-12-11): dedicated
> GitHub machine users, 1Password service-account tokens in sops,
> per-invocation temporary ssh-agent, human (nano) lane untouched. **Write
> lane (confirmed):** `rae-hill-bot` (display name "Violet Bot") /
> `violet-bot@rae-hill.dev`; SSH item `homelab-agent-ssh-github-key` in
> vault `homelab-agents`; SA `homelab-agent-bot-sa` (token backed up as
> 1Password item `homelab-agent-bot-sa-token`); pubkey registered on the
> bot as **both** Authentication and Signing. **Review lane (TWO-BOT
> separation of duties, owner amendments 2026-12-11):** `approve` posts as
> a SECOND bot **`rae-hill-bot-reviewer`** (name confirmed; suggested email
> `violet-bot-reviewer@rae-hill.dev`) using an approval-only **classic** PAT
> (`public_repo` scope only — fine-grained PATs cannot target
> collaborator-access repos on another user's repo, §3.4b; item
> `homelab-agent-reviewer-pat`, owner is creating it) in the SEPARATE
> vault **`homelab-agent-reviewers`** (already created) behind the SEPARATE
> SA **`homelab-agent-reviewer-sa`**. ✅ Both SA token keys **LANDED**
> (commit `fa35e548fe`, 2026-12-11) in the module's existing
> `secrets/nixos.yaml` — the wiring is **activation-safe** to deploy.
> (Ordering discipline retained as doctrine: the declarations are
> unconditional, so any FUTURE key removal/rename must land before a
> deploy — sops-nix hard-fails activation on declared-but-missing keys.)
> **Remaining:** deploy (§3.7), then `agent-git doctor` + smoke tests; the
> reviewer-bot PAT item is still pending owner setup (§3.4b) — until then,
> `approve` fails with a clear pending message and `doctor` reports the
> review lane as pending (not failure).

> **2026-12-29 identity update:** `agent-git commit` now sets the commit **author**
> to the owner (`Violet-Ræ <violet@rae-hill.dev>`) so contributions land on her
> contribution graph; the **committer + SSH signer** stays `rae-hill-bot`.
> PRs are created as **`rae-hill-bot`** via `agent-git pr create` using the
> bot's classic `public_repo` PAT from the home-manager sops secret
> `github_pat_author` (declared in `nix-config/modules/ai/ai-opencode/mcp.nix`,
> provisioned per `docs/github-mcp.md` §4). `agent-git approve` is disabled;
> approvals come from PR-Agent (`.github/workflows/pr-agent.yml`) or the owner.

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
- `agent-git approve <pr>` posts a **formal PR approval** as a SECOND,
  structurally separate bot — **`rae-hill-bot-reviewer`**. Reality check
  (API-verified): on a PERSONAL-account repo every collaborator is
  unavoidably `role_name=write` — per-collaborator roles (Read/Triage/…)
  are an **organization-repo feature only**, so GitHub-side least privilege
  is NOT enforceable for the reviewer bot under current repo ownership.
  Least privilege comes from **compensating controls** instead (§3.4b):
  no SSH key on the reviewer account ever, `public_repo`-only classic PAT,
  ruleset-protected `main`, ask-gated lane, vault isolation. It approves via
  `gh pr review --approve`, authenticated with that bot's **classic PAT**
  scoped to **`public_repo` only**. (Fine-grained PATs are NOT usable here:
  GitHub does not let them target repos where the account is an
  outside/repository collaborator on another **user**'s (non-org) repo — the
  fine-grained repo picker is empty for the bots **by design**, not
  misconfiguration; §3.4b.) The PAT lives in
  1Password item `homelab-agent-reviewer-pat` in the SEPARATE vault
  `homelab-agent-reviewers`, readable ONLY by the SEPARATE service account
  `homelab-agent-reviewer-sa` (→ second sops secret `op_reviewer_sa_token`).
  Why: the owner's hardened ruleset requires one formal approval per PR
  (`require_last_push_approval=true`), the Controller's `gh` identity
  (`rae-hill`) is the PR **author** (GitHub never lets authors approve their
  own PRs), and the author/approver identities must be **different accounts**
  — delegated reviewer agents submit their formal GitHub approval through
  this lane (attribution-honest: the approving identity IS the reviewer
  side), while their findings still flow to the Controller in the report
  (doctrine amendment landing separately).
- A **1Password service-account (SA) token** (`homelab-agent-bot-sa`,
  read-only on that one vault, backed up as 1Password item
  `homelab-agent-bot-sa-token`) is the only credential at rest on the
  workstation, deployed by sops-nix
  (`op_agent_sa_token`, 0400, `~/.config/sops-nix/secrets/`, the same landing
  spot as `ssh_sk_pin`).

Why this shape:

| Decision                                    | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Bot machine user, not the owner account** | Blast-radius separation: a leaked lane can write to `rae-hill/homelab` only, as an identity that is visibly _not_ the owner. The owner's account compromise stays catastrophic-class, so its keys stay on hardware. Attribution stays honest: bot-authored commits + `Agent-*` trailers (§7).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **SA token in sops, key in 1Password**      | 1Password is the key's single source of truth: rotation/revocation happens in one place, the **private key never lands in git** (not even encrypted), and the SA token is independently revocable without touching the key. The token grants _read_ on _one vault_.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Temporary agent, pipe-only key**          | Every invocation: `op item get … \| ssh-add -` streams the private key straight into a throwaway `ssh-agent` on a `mktemp` socket; an EXIT/INT/TERM trap kills the agent and removes the dir. The plaintext key never touches disk and never enters a shell variable. The review lane follows the same discipline: the PAT flows `op` → a local variable → the child `gh` process's env (`GH_TOKEN=…`) only — never disk, never argv, never logs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Owner lane untouched**                    | The lane runs `ssh -F /dev/null` with `ControlMaster=no`/`ControlPath=none` and `IdentitiesOnly=yes` + an explicit bot `IdentityFile`: it **cannot** touch the owner's `~/.ssh/config`, her nano key, or her ControlMaster sockets in `~/.ssh/sockets`. The nano lane keeps working exactly as before; this is additive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Git transport stays SSH**                 | No PAT/HTTPS path for git push/fetch. Same `git@github.com` remote, second identity. The review lane's PAT is an **API** credential (`gh pr review`), not git transport.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Review lane = approval-only PAT**         | The reviewer PAT is a **classic** PAT scoped to **`public_repo` ONLY** — explicitly NOT the full `repo` scope (which would grant private-repo write across the account). ⚠ The reviewer bot's collaborator role on this PERSONAL repo is unavoidably **write** (per-collaborator roles are an org-repo feature; both bots are `role_name=write`, API-verified, and cannot be demoted) — GitHub-side least privilege is not enforceable here, so the fence is the **compensating-control stack** (next row). Approvals from a write-role collaborator **count toward the required-review rule** (write ≥ triage) — the design goal holds. Fine-grained PATs would be the tighter tool but GitHub does not support them for outside/repository collaborators on another user's (non-org) repo (§3.4b).                                                                                                                                                                                                                                                                                                                                                              |
| **Reviewer-bot compensating controls**      | What DOES hold despite the write role: **(1)** the `main` ruleset's require-PR rule blocks ALL direct pushes to `main` for non-bypass actors — **both bots included** — so a compromised reviewer credential cannot touch `main`; **(2)** **NO SSH key is registered for `rae-hill-bot-reviewer` and none ever may be** — its only credential is the classic `public_repo` PAT (this is load-bearing, not incidental: without an SSH key the git-over-SSH lane simply doesn't exist for that account); **(3)** `agent-git approve` is ask-gated and the PAT is vault-isolated (`homelab-agent-reviewers` behind its own SA) from the write lane; **(4)** residual risk: a leaked PAT could theoretically push over HTTPS to **feature branches** — annoying, not doctrine-breaking (`main` is ruleset-locked; PR-only landing stands), and rotation (§5) kills it instantly. **Long-term fix (owner backlog, NOT implemented here):** migrate the repo to an **org account** — that unlocks real per-collaborator Triage roles, fine-grained PATs (replacing the classic-PAT compromise), and GitHub Apps.                                                        |
| **Two bots, two vaults, two SAs**           | Author (`rae-hill-bot`) and approver (`rae-hill-bot-reviewer`) are **structurally different GitHub accounts**, and their credentials sit in **separate 1Password vaults behind separate service accounts** (`homelab-agents` + `homelab-agent-bot-sa` vs `homelab-agent-reviewers` + `homelab-agent-reviewer-sa`). Deliberate requirement: one SA reaching both credentials would collapse the separation — a single leaked token must never yield both "push code" and "approve PR". Honest caveat: both sops token files are readable by the same unix user (jacob, 0400), so for a process already running as jacob the split is a **speed bump, not a wall** — the real gates are the **permission-gate plugin's** ask cards on push/approve (post-deploy, `docs/permission-gates.md`; INTERIM, until the plugin is deployed: chat authorization is the gate — plain opencode ask-prompts alone are overridden under T3 full-access) plus doctrine. What the split does buy: per-lane blast radius, independent rotation/revocation, and an unambiguous GitHub-side audit trail (author identity ≠ approving identity, backed by GitHub's self-approval ban). |
| **Push and approve stay ask-gated**         | opencode permissions (`nix-config/modules/ai/ai-opencode/permissions.nix`) allowlist **only `agent-git commit`**. `agent-git push` and `agent-git approve` fall through to the `ask shell *` rule in plain opencode, and under T3 (where config rules are overridden — `docs/permission-gates.md`) are enforced by the **permission-gate plugin** (`agent-git-publish` class, post-deploy) — every publish-lane write prompts the owner (the human gate in AGENTS.md "Shared-repo git safety").                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Residual risk, stated plainly: both SA token files are jacob-readable (0400),
so anything already running **as jacob** could fetch the bot key and the
reviewer PAT and push/approve directly, bypassing the harness ask-gate (e.g.
raw `ssh`/`git`/`gh` invocations outside opencode). The two-vault/two-SA split
does not change that — same-unix-user file access is a speed bump, not a wall.
The honest **in-harness** vector: single-command _executor wrappers_ already
on the allowlist can carry arbitrary subcommands inside ONE resource —
`nix develop -c agent-git push …` evaluates as allow via `nix develop *` (same
class: `nix run`, `yarn <script>`) — pre-existing allowlist entries, inside
the conceded same-user trust model, stated here explicitly. (`&&`/`||`/`|`
chains do NOT ride allow prefixes: the runtime splits them into per-command
resources and any-ask → ask.)
The fences are the per-lane credential shapes (write bot: SSH key, one repo;
reviewer bot: `public_repo`-only classic PAT, **no SSH key on that account at
all**), the `main` ruleset's require-PR rule (blocks direct pushes for both
bots — non-bypass actors), and auditability (`Agent-*` trailers + GitHub's
per-account audit log showing author ≠ approver). Worst case for a leaked
reviewer PAT: HTTPS pushes to feature branches — annoying, not
doctrine-breaking, instantly killed by rotation (§5). The ask-gates
protect against _accidental/unattended_ agent publishes, not against a fully
hostile same-user process — same trust model as the nano lane's PIN file.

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

review lane (approve — no SSH, no temp agent; HTTPS API only, SEPARATE identity):
  reads REVIEWER SA token ◄── ~/.config/sops-nix/secrets/op_reviewer_sa_token
    │                          (second sops secret; SA homelab-agent-reviewer-sa)
  op item get homelab-agent-reviewer-pat --vault homelab-agent-reviewers  (§3.4b)
    │   PAT ── local variable ──► GH_TOKEN=… child env ONLY (never disk/argv/logs)
    ▼
  gh pr review <pr> --repo rae-hill/homelab --approve --body "…"
    ▼
  github.com ── review posted as rae-hill-bot-reviewer
              (CLASSIC PAT: public_repo scope ONLY — never full `repo`;
               fine-grained PATs cannot target collaborator repos on another
               user's repo, GitHub gap, §3.4b. Collaborator role on this
               PERSONAL repo is unavoidably write — per-collaborator roles
               are an org-repo feature — so least privilege is NOT a GitHub
               ACL here; it comes from the compensating controls in §3.4b:
               NO SSH key on this account ever, main locked by the require-PR
               ruleset for both bots, ask-gated lane, vault isolation.
               author bot ≠ approver bot — GitHub's self-approval ban is
               structurally guaranteed, not policy-dependent)
```

Identity + 1Password-name constants live at the top of `scripts/agent-git.sh`.
They stay parameterized as good practice (env override per constant; a rename
is a one-line change):

```sh
# WRITE lane (commit/push) — rae-hill-bot
BOT_USER="${AGENT_GIT_BOT_USER:-rae-hill-bot}"            # ✅ CONFIRMED — live machine user
BOT_EMAIL="${AGENT_GIT_BOT_EMAIL:-violet-bot@rae-hill.dev}" # ✅ CONFIRMED — real-domain address, verified on the bot account
OP_VAULT="${AGENT_GIT_OP_VAULT:-homelab-agents}"          # ✅ CONFIRMED (owner update #4)
OP_ITEM="${AGENT_GIT_OP_ITEM:-homelab-agent-ssh-github-key}" # ✅ CONFIRMED (owner update #3)
TOKEN_FILE="${OP_AGENT_SA_TOKEN_FILE:-…/op_agent_sa_token}"  # sops secret (write-lane SA)

# REVIEW lane (approve) — rae-hill-bot-reviewer, separate vault + SA
REVIEW_BOT_USER="${AGENT_GIT_REVIEW_BOT_USER:-rae-hill-bot-reviewer}" # ⚠ names agreed; ACCOUNT OWNER-SETUP-PENDING (§3.4b)
REVIEW_OP_VAULT="${AGENT_GIT_REVIEW_OP_VAULT:-homelab-agent-reviewers}"
REVIEW_OP_ITEM_PAT="${AGENT_GIT_REVIEW_OP_ITEM_PAT:-homelab-agent-reviewer-pat}"
REVIEW_TOKEN_FILE="${OP_REVIEWER_SA_TOKEN_FILE:-…/op_reviewer_sa_token}" # sops secret (§3.5)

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

### 3.4b Reviewer bot + its PAT — review lane (⚠ OWNER SETUP IN PROGRESS)

The whole `approve` lane is pending this section. Until it exists,
`agent-git approve` fails with a clear "OWNER SETUP PENDING" message and
`agent-git doctor` reports the review lane as pending (WARN, not FAIL).
Status (owner, 2026-12-11): account name **confirmed**, **both bot accounts
confirmed accepted as collaborators**, vault **created**, PAT item **being
created**. ⚠ Two live-verified GitHub realities shape this section: (i) the
**fine-grained** PAT repo picker is EMPTY for both bots — **by design, not
misconfiguration** (GitHub gap, see b below), so the review lane uses a
**classic** PAT; and (ii) on a PERSONAL-account repo every collaborator is
automatically `role_name=write` — per-collaborator roles (Read/Triage/…) are
an **organization-repo feature only**, so both bots are `write` and **cannot
be demoted** (see a below).

**a. Reviewer bot GitHub account — `rae-hill-bot-reviewer`** (a SECOND
machine user, deliberately separate from `rae-hill-bot`):

- GitHub account **`rae-hill-bot-reviewer`** (suggested display name "Violet
  Bot (Reviewer)"; suggested email **`violet-bot-reviewer@rae-hill.dev`**,
  verified — same pattern as §3.1).
- Repo role: **write, unavoidably** (API-verified `role_name=write` for both
  bots). Do NOT chase a Read/Triage demotion — GitHub grants every
  collaborator on a personal-account repo the write role automatically; the
  role dropdown only exists for org repos. Least privilege for this account
  is therefore enforced by **compensating controls, not the repo ACL**:
  1. **`main` is ruleset-locked**: the require-PR rule blocks ALL direct
     pushes to `main` for non-bypass actors — both bots included. A
     compromised reviewer credential cannot touch `main`.
  2. **NO SSH key is registered for `rae-hill-bot-reviewer`, and none ever
     may be.** Its ONLY credential is the classic `public_repo` PAT below.
     This is load-bearing, not incidental: with no SSH key, the
     git-over-SSH push lane simply does not exist for this account. (Audit
     periodically: bot Settings → SSH and GPG keys → must be empty.)
  3. `agent-git approve` is **ask-gated** (publish-lane write, like push),
     and the PAT is **vault-isolated** (`homelab-agent-reviewers` behind its
     own SA) from the write lane.
  4. **Residual risk, accepted:** a leaked PAT could push over HTTPS to
     FEATURE branches (write role + `public_repo` scope). Annoying, not
     doctrine-breaking — `main` stays ruleset-locked and PR-only landing
     stands — and rotation (§5) kills it instantly.
     Approvals from a write-role collaborator **count toward the
     required-review rule** (write ≥ triage), so the design goal holds.
     **Long-term fix (owner backlog — do NOT implement here):** migrating the
     repo to an **org account** would enable real per-collaborator Triage
     roles, fine-grained PATs (replacing the classic-PAT compromise), and
     GitHub Apps.
- **2FA (recommended, both bots):** enable two-factor auth on
  `rae-hill-bot` AND `rae-hill-bot-reviewer`, storing the recovery codes in
  1Password. The SSH and PAT lanes are **unaffected by 2FA** (classic/fine-
  grained PATs and SSH keys keep working); 2FA only hardens interactive
  account access.

**b. Create its CLASSIC PAT — logged in AS `rae-hill-bot-reviewer`:**

> ⚠ **Why classic, not fine-grained (live-verified GitHub limitation):**
> fine-grained PATs **cannot** be scoped to repos where the account is an
> **outside/repository collaborator** on another **user**'s (non-org) repo —
> documented GitHub gap ("Using fine-grained personal access token to
> contribute to repositories where the user is an outside or repository
> collaborator"); the fine-grained repo picker stays empty for both bots by
> design. Classic PATs are the only path for collaborator write on public
> repos not owned by the token's account. **Long-term fix (owner backlog,
> NOT implemented here):** migrate the repo to an **org account** — that
> unlocks real per-collaborator Triage roles, fine-grained PATs (replacing
> this classic-PAT compromise), and **GitHub Apps** (the docs-endorsed fix
> for the collaborator gap).

- **Settings → Developer settings → Tokens (classic) → Generate new token
  (classic)** (under the reviewer bot's avatar → Settings — NOT the owner's
  and NOT `rae-hill-bot`'s).
- Note: **`homelab-agent-git-approve`**.
- **Scopes: `public_repo` ONLY.** ⚠ **Do NOT tick the full `repo` scope** —
  it would grant private-repo read/write across the whole account; the
  approval lane needs nothing beyond `public_repo`. No other scopes.
- **Expiration: REQUIRED — 90–365 days** (GitHub may enforce a maximum per
  its current policy). Rotation (§5): generate a new token → update the
  1Password item `homelab-agent-reviewer-pat` → delete the old token.
  Nothing else changes — the script reads the item at runtime.
- **Generate token**, copy it NOW (starts with `ghp_…` for classic tokens,
  shown once).

**c. Store it in 1Password — vault ALREADY CREATED (`homelab-agent-reviewers`):**

- ✅ Vault **`homelab-agent-reviewers`** exists (owner-confirmed). It is
  deliberately SEPARATE from `homelab-agents` — one SA reaching both
  credentials would collapse the author/approver separation (§1).
- ℹ️ The owner also created an **SSH key item** in this vault — it is **NOT
  used by anything**: the review lane is API-only (PAT + gh). The script
  reads exactly one item here: `homelab-agent-reviewer-pat`. The stray SSH
  item can be ignored or deleted.
- **New Item** (owner is creating it): API Credential / Password / Login
  category all work — the script's field selector tries purpose=PASSWORD →
  id/label in {credential,password,token,pat} → any concealed field — title
  **exactly `homelab-agent-reviewer-pat`**, PAT in the credential/password
  field.
- Create service account **`homelab-agent-reviewer-sa`** with **Read Items**
  on **`homelab-agent-reviewers` only** (no access to `homelab-agents`; the
  write-lane SA must likewise NOT gain access to this vault). Copy its `ops_…`
  token (shown once) → §3.5.
- Verify (after §3.5 + §3.7): `agent-git doctor` → the "review lane" block
  reports PASS for the PAT item and `gh authenticates as
  'rae-hill-bot-reviewer'`.

### 3.5 Encrypt BOTH SA tokens into the repo (sops — owner only) — ✅ DONE (`fa35e548fe`)

Owner direction (2026-12-11): both tokens live as two KEYS in the module's
EXISTING encrypted file `secrets/nixos.yaml` (alongside `qwen_openai_key` /
`openrouter_api_key`) — added in ONE sops session.

> ⚠ **ACTIVATION ORDERING:** because `nixos.yaml` already exists, the Nix
> declarations in `agent-git.nix` are **unconditional** (pathExists cannot
> see KEYS inside an encrypted file), and sops-nix **hard-fails activation**
> on a declared-but-missing key. So this step's commit MUST land in the git
> tree **BEFORE** this branch's wiring is deployed (`deploy nixos` /
> home-manager switch). Nix eval / `nix flake check` / builds stay green
> either way — the breakage is activation-only.

8. In the branch's checkout — for this pre-merge flow, the **agent worktree**
   the Controller points you at (NOT `~/git/homelab`, which is on `main` and
   does not yet carry the wiring). The sops file is the EXISTING Nov-17
   `nixos.yaml`; edit it **in place**, preserving the existing keys
   (`qwen_openai_key`, `openrouter_api_key`):

```sh
cd <the agent-git worktree path the Controller gives you>
sops nix-config/modules/ai/ai-opencode/secrets/nixos.yaml
```

Existing file — sops decrypts it with the age keys from `.sops.yaml`. Add
exactly these two keys (keep the existing ones untouched). **Values MUST be
quoted strings**: unquoted scalars are typed by YAML (`type:int` has bitten
this repo twice — a leading `ops_` is safe today, but quote them so a future
token format can't regress):

```yaml
# write lane — SA homelab-agent-bot-sa (§3.4; backup copy: 1Password item
# homelab-agent-bot-sa-token)
op_agent_sa_token: "ops_PASTE-THE-WRITE-LANE-SA-TOKEN-HERE"
# review lane — SA homelab-agent-reviewer-sa (§3.4b)
op_reviewer_sa_token: "ops_PASTE-THE-REVIEWER-SA-TOKEN-HERE"
```

9. Save, then commit the ciphertext (safe for git):

```sh
git add nix-config/modules/ai/ai-opencode/secrets/nixos.yaml
git commit --no-verify -m "chore(secrets): add agent-git write+review SA tokens (encrypted)"
```

✅ **Landed** (commit `fa35e548fe`, 2026-12-11): both keys are in the tree,
so deploying (§3.7) puts both tokens at
`~/.config/sops-nix/secrets/op_agent_sa_token` and
`~/.config/sops-nix/secrets/op_reviewer_sa_token` (0400, jacob) — the wiring
is activation-safe. Doctrine for any FUTURE edit of these keys: because the
declarations are unconditional, a key removal/rename must land **before** the
next deploy, or activation fails with
`secret op_agent_sa_token in …/nixos.yaml is not valid` (recovery: restore
the keys, re-switch; see §6).

### 3.6 Confirm the bot identity constants — DONE

10. ✅ **Done (owner, 2026-12-11):** both constants are baked into
    `scripts/agent-git.sh` — `BOT_USER=rae-hill-bot`,
    `BOT_EMAIL=violet-bot@rae-hill.dev`. No TODO constants remain. To test
    other identities without editing the file:
    `AGENT_GIT_BOT_USER=… AGENT_GIT_BOT_EMAIL=… agent-git doctor`.

### 3.7 Deploy the token files + verify

11. ⚠ **Only after the §3.5 secrets commit is in the deployed tree**
    (sops-nix hard-fails activation on the declared-but-missing keys).
    On the workstation (owner/Controller only — deploys are restricted):
    `deploy nixos` (or a jacob-only `home-manager switch` on the flake's
    `jacob@nixos`), then:

```sh
ls -l ~/.config/sops-nix/secrets/op_agent_sa_token      # -r-------- jacob (0400)
ls -l ~/.config/sops-nix/secrets/op_reviewer_sa_token   # (after §3.5)
zsh -c 'echo $OP_AGENT_SA_TOKEN_FILE $OP_REVIEWER_SA_TOKEN_FILE'  # → the same paths
agent-git doctor                                        # → ALL PASS (§4)
```

`agent-git doctor` checks **both lanes independently**. Write lane: required
commands, token file, identities (INFO), SA auth + vault/item reachability,
key fields non-empty, temp-agent round-trip (fingerprint match), `ssh -T
git@github.com` reporting `Hi rae-hill-bot!`. Review lane: reviewer token
file deployed, PAT item `homelab-agent-reviewer-pat` present in
`homelab-agent-reviewers` with a non-empty credential field, and `gh api user`
via the PAT reporting login **`rae-hill-bot-reviewer`** (value never
printed). Any missing review-lane piece = WARN "PENDING OWNER SETUP"
(§3.4b), NOT counted as a failure — doctor still ends ALL PASS while
the write lane is healthy.

12. Smoke test end-to-end (scratch branch, then delete it):

```sh
git switch -c scratch/agent-git-smoke
agent-git commit --allow-empty -m "chore(agent-git): lane smoke test" \
  -m "Agent-Model: owner-manual"
agent-git push -u origin scratch/agent-git-smoke   # ask-prompt expected under an agent harness
# → GitHub: commit authored BY the bot, "Verified" badge, signature = bot signing key
git push origin --delete scratch/agent-git-smoke   # (owner lane)
```

    Review-lane smoke (after §3.4b + §3.5): open a throwaway PR from the
    owner account, then `agent-git approve <pr>` — the review must appear as
    **rae-hill-bot-reviewer ✓ Approved** (NOT `rae-hill-bot`: author and
    approver are different accounts). Close + delete afterwards.

13. Optional: `secrets-check nixos --scope opencode` resolves
    `op_agent_sa_token` and `op_reviewer_sa_token` — keys landed
    (`fa35e548fe`).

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

# Merge the current origin/main INTO the branch, SIGNED (the branch-currency
# verb — never `git rebase`, which rewrites commits and drops their
# signatures; AGENTS.md → Shared-repo git safety, currency bullet). Step 1
# stages the merge, step 2 signs it with the bot identity. Verified
# 2026-12-23: two parents, original commits' SHAs/signatures unchanged, merge
# commit carries one signature block, `%G?`=U. A plain `git merge` under this
# repo's config FAILS ("Couldn't sign message: invalid format?") because the
# nano key is not usable from an agent shell.
git merge --no-commit --no-ff origin/main
agent-git commit --no-edit

# Push (ASK-GATED — the owner sees a prompt; that is deliberate):
agent-git push -u origin feat/my-branch

# Approve a PR as the REVIEWER bot (ASK-GATED — a publish-lane write, like
# push). For delegated reviewer agents per the doctrine amendment; requires
# the §3.4b review lane (separate bot/vault/SA — the author bot CANNOT
# approve). Default body: "Approved via delegated review (agent-git approve
# lane)." — override with --body:
agent-git approve 42
agent-git approve 42 --body "Approved per delegated review: findings 1-3 addressed."

# Diagnostics (read-only; NOT allowlisted in the harness permissions, so it
# resolves to ask there — conservative by design):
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

**Write-lane SA token compromised / expiry rotation:**

1. 1Password → Service Accounts → `homelab-agent-bot-sa` →
   **rotate/regenerate** the token (the old token dies immediately).
2. Update the 1Password backup item **`homelab-agent-bot-sa-token`** with the
   new value (keep the human-recovery copy current).
3. Owner: `sops nix-config/modules/ai/ai-opencode/secrets/nixos.yaml`,
   replace the quoted `op_agent_sa_token` value, save, commit the ciphertext.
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

**Reviewer PAT compromised / expiry rotation (review lane):**

1. GitHub as `rae-hill-bot-reviewer` → Settings → Developer settings →
   **Tokens (classic) → Generate new token (classic)**: note
   `homelab-agent-git-approve`, scope **`public_repo` ONLY** (never full
   `repo`), expiration **90–365 days** (§3.4b).
2. 1Password → `homelab-agent-reviewers` → `homelab-agent-reviewer-pat` →
   replace the credential field value with the new token.
3. **Delete/revoke the OLD token** on GitHub (after the item is updated —
   order matters so the lane never references a dead token).
4. **Nothing else changes** — no sops re-encryption, no deploy, no repo
   change: the script reads the item at runtime, every invocation. Confirm
   with `agent-git doctor` (the review-lane gh-identity check exercises the
   new token). On expiry the same flow applies (generate → update → delete);
   GitHub also emails the account before a classic token expires.

**Reviewer SA token compromised (review lane):**

1. 1Password → Service Accounts → `homelab-agent-reviewer-sa` →
   **rotate/regenerate** (the old token dies immediately; the write lane's SA
   is untouched — that is the point of the separation).
2. Owner: `sops nix-config/modules/ai/ai-opencode/secrets/nixos.yaml`,
   replace the quoted `op_reviewer_sa_token` value, save, commit the
   ciphertext.
3. `deploy nixos` (or HM switch) → `agent-git doctor` → review lane ALL PASS.

**Full lane kill-switch (emergency):** each lane dies independently — revoke
the write-lane SA token (`homelab-agent-bot-sa`) and commit/push die at the
`op item get` step; revoke the reviewer SA token
(`homelab-agent-reviewer-sa`) or the reviewer PAT and approve dies the same
way. Nuclear option: remove the bots' repo access entirely (GitHub →
Collaborators → remove) — pushes die at GitHub, approvals die at GitHub. The
owner's nano lane is unaffected either way.

## 6. Failure modes

| Symptom                                                                                                | Cause / fix                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-git: SA token file not readable: …/op_agent_sa_token`                                           | §3.5 not done (keys not added to `secrets/nixos.yaml`) or §3.7 not deployed. Check `git log -- nix-config/modules/ai/ai-opencode/secrets/nixos.yaml`, then HM-switch. Override path: `OP_AGENT_SA_TOKEN_FILE`.                                                                                                                    |
| HM switch fails: `secret op_agent_sa_token in …/nixos.yaml is not valid` (or `op_reviewer_sa_token …`) | This wiring was deployed BEFORE the §3.5 keys landed (sops-nix hard-fails on declared-but-missing keys; activation-only — eval/checks stay green). Recovery: owner adds both keys (`sops …/secrets/nixos.yaml`, §3.5), commits, re-runs the switch.                                                                               |
| `op item get failed … 401/403 / invalid service account token`                                         | SA token revoked, expired, or edited wrong (YAML re-typing — keep it quoted). Rotate per §5, re-encrypt, switch.                                                                                                                                                                                                                  |
| `op … isn't an item in the "homelab-agents" vault`                                                     | Item or vault renamed/deleted in 1Password (confirmed names: `homelab-agent-ssh-github-key` in `homelab-agents`). Restore them, or update the `OP_VAULT`/`OP_ITEM` constants + this doc (one-off runs: `AGENT_GIT_OP_ITEM` / `AGENT_GIT_OP_VAULT`).                                                                               |
| `jq … no field matching PRIVATE_KEY`                                                                   | Item is not an SSH-category keypair, or fields were renamed. Regenerate per §3.2 (the selector tries purpose → id → label, so stock 1Password SSH items always match).                                                                                                                                                            |
| `loading the bot private key into the temporary agent failed`                                          | Key carries a passphrase (must be empty — §3.2), or op returned an error page (check the printed `op:` lines). `op` unreachable (network/DNS) shows here too: 1Password must be up for the lane to work.                                                                                                                          |
| push: `Permission denied (publickey)`                                                                  | Pubkey not registered on the **bot** account as an **Authentication Key** (§3.3), registered on the wrong account, or bot lost repo access. The `agent-git doctor` github.com check shows which account the lane authenticates as.                                                                                                |
| Commits show **Unverified** on GitHub                                                                  | Signing key not registered as **Signing Key** type (§3.3), or the author email is not verified on the bot account — it must be exactly `violet-bot@rae-hill.dev` (§3.1 step 2).                                                                                                                                                   |
| `ssh-keygen -Y sign failed` during commit                                                              | The temp agent died mid-run (OOM/kill) or `SSH_AUTH_SOCK` was overridden by the caller. Re-run; if persistent, `agent-git doctor`.                                                                                                                                                                                                |
| approve: `reviewer SA token file missing/empty`                                                        | The review lane's sops secret (`op_reviewer_sa_token`) isn't deployed — OWNER SETUP PENDING (§3.4b SA creation + §3.5 sops + §3.7 switch), not a malfunction. doctor reports WARN/pending. One-off override: `OP_REVIEWER_SA_TOKEN_FILE`.                                                                                         |
| approve: `PAT item not found — OWNER SETUP STEP PENDING`                                               | The §3.4b PAT item (`homelab-agent-reviewer-pat` in vault `homelab-agent-reviewers`) doesn't exist yet — owner setup step pending, not a malfunction. `agent-git doctor` reports it as WARN/pending, not FAIL.                                                                                                                    |
| approve: `gh pr review failed` with 401 / `Bad credentials`                                            | Reviewer PAT expired or revoked → rotate per §5 (revoke + regenerate as `rae-hill-bot-reviewer`, update the 1Password item; no redeploy needed).                                                                                                                                                                                  |
| approve: 403 `Resource not accessible by personal access token`                                        | Classic PAT missing the **`public_repo`** scope (or wrongly generated with full `repo` — regenerate per §3.4b), the reviewer bot is not (yet) a collaborator on the repo, or the PR number doesn't exist in that repo. (The collaborator role itself is always `write` on this personal repo — a role problem cannot cause this.) |
| approve: `Can not approve your own pull request`                                                       | The stored PAT belongs to the PR's author (e.g. `rae-hill`'s or `rae-hill-bot`'s token ended up in `homelab-agent-reviewer-pat`). doctor's review-lane gh-identity check (`gh api user` → must be `rae-hill-bot-reviewer`) catches the mix-up.                                                                                    |
| doctor: `gh authenticated as '<other>', expected 'rae-hill-bot-reviewer'`                              | Wrong PAT stored in `homelab-agent-reviewer-pat` (must be the REVIEWER bot's classic PAT — separation of duties). Replace it per §3.4b.                                                                                                                                                                                           |
| Fine-grained PAT repo picker is empty for a bot                                                        | Not a misconfiguration — documented GitHub gap: fine-grained PATs cannot target repos where the account is an outside/repository collaborator on another USER's (non-org) repo. Use the classic PAT flow (§3.4b); long-term alternative = GitHub App (owner backlog).                                                             |
| doctor: `reviewer PAT fetch failed … 401/403`                                                          | Reviewer SA token revoked/expired, or `homelab-agent-reviewer-sa` lacks read access to `homelab-agent-reviewers` (it must NOT have access to `homelab-agents`, and vice versa — §3.4b step c). Rotate per §5.                                                                                                                     |
| Lane hangs on first push from a fresh machine                                                          | Host-key pinning prompt — the lane uses `StrictHostKeyChecking=accept-new`, so this should not happen; if it does, `ssh -T git@github.com` once via the owner lane to pin github.com in `~/.ssh/known_hosts`.                                                                                                                     |
| Stale agents / temp dirs after a `kill -9` of the script                                               | The trap can't run under SIGKILL. Clean up: `pkill -f 'ssh-agent -a /tmp/agent-git'` and `rm -rf /tmp/agent-git.*`. (Normal exits — including Ctrl-C and errors — always clean up; verified.)                                                                                                                                     |
| Owner's nano lane misbehaves after using agent-git                                                     | Should be impossible by construction (`-F /dev/null`, own socket, no ControlMaster use). If seen, treat as a bug: capture `GIT_SSH_COMMAND`/`SSH_AUTH_SOCK` from the failing shell and report — do not "fix" by editing the owner's ssh config.                                                                                   |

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

The same applies to **approvals**, with one structural improvement: a review
posted via `agent-git approve` shows as **rae-hill-bot-reviewer ✓ Approved** —
a DIFFERENT account from the author bot, so the author/approver separation is
visible on the PR itself and enforced by GitHub (an account can never approve
its own PR). Doctrine intent: the delegated reviewer agent submits its formal
GitHub approval through this lane — attribution-honest in the sense that the
approving identity IS the reviewer side, not the author side — while the
reviewer's findings still flow to the Controller in its report (the findings
contract is the detailed attribution record; the approval body should
reference the delegated review, and the default body does). The Controller
cross-checks the approval against the reviewer's reported verdict before
merging: an `agent-git approve` with no matching delegated-review report is a
process failure — surface it.

The owner's own commits (nano lane, `Jacob Alford <violet@rae-hill.dev>`) are
untouched and remain the visually distinct human identity in history.

## 8. File map

| Piece                       | Where                                                                                                                                                                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lane script                 | `scripts/agent-git.sh` (devshell command `agent-git` in `flake.nix`; ShellCheck-gated via `flake.lintedShellScripts`)                                                                                                                        |
| HM sops secret declarations | `nix-config/modules/ai/ai-opencode/agent-git.nix` (both tokens from `secrets/nixos.yaml`, declared UNCONDITIONALLY — deploy only after §3.5 lands; imported by `program.nix` → jacob@nixos)                                                  |
| Encrypted SA tokens         | `nix-config/modules/ai/ai-opencode/secrets/nixos.yaml` — keys `op_agent_sa_token` + `op_reviewer_sa_token` ✅ landed (`fa35e548fe`), activation-safe; future key changes must keep the §3.5 ordering discipline (declarations unconditional) |
| SecretSpec declarations     | `nix-config/modules/ai/ai-opencode/secretspec.toml` (`op_agent_sa_token` + `op_reviewer_sa_token`, profile `nixos`, scope `opencode`)                                                                                                        |
| Permission allowlist        | `nix-config/modules/ai/ai-opencode/permissions.nix` (commit allowed; push + approve ask-gated)                                                                                                                                               |
| Owner lane (unchanged)      | `nix-config/modules/shell/shell-ssh-sk.nix`, `home-configs/jacob-nixos.nix` (github.com ssh block + git signing), `docs/nano-yubikey-ssh-enrollment.md`                                                                                      |
