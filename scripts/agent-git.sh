#!/usr/bin/env bash
# agent-git — headless git commit/push/pr lanes for AGENTS ONLY (rae-hill/homelab).
#
#   agent-git commit [args...]   git commit --no-verify; AUTHOR = the owner
#                                identity (rae-hill <violet@rae-hill.dev>, so
#                                contributions land on her contribution graph),
#                                COMMITTER + SSH SIGNER = the WRITE bot
#                                rae-hill-bot (GitHub verifies the signature
#                                against the committer identity + bot key).
#   agent-git push [args...]     git push over the WRITE bot's 1Password SSH key
#   agent-git pr create [args...] create the PR as the WRITE bot rae-hill-bot
#                                via its classic PAT (GH_TOKEN) — the PR author
#                                is the bot, not the owner account.
#   agent-git approve <pr>       DISABLED (owner decision 2026-12-29): PR
#                                approvals come from PR-Agent's gated auto-
#                                approval (.github/workflows/pr-agent.yml) or
#                                the owner. The code-creating agent must not
#                                approve its own PRs.
#   agent-git doctor             diagnostics (pass/fail output)
#
# Purpose: agents can publish when the owner is NOT home to touch her YubiKey
# nano (docs/nano-yubikey-ssh-enrollment.md). These are ADDITIVE lanes — the
# owner's nano lane (touch key + ControlMaster) is untouched. Full runbook +
# threat model: docs/agent-git-1password.md.
#
# WRITE lane (commit/push) — rae-hill-bot:
#   1. Reads the 1Password SERVICE ACCOUNT token (homelab-agent-bot-sa) from
#      the sops-nix-deployed secret op_agent_sa_token;
#   2. `op item get` fetches the SSH keypair (vault `homelab-agents`, item
#      `homelab-agent-ssh-github-key`) — 1Password is the source of truth; the
#      private key NEVER touches disk: op | jq | ssh-add into a throwaway
#      ssh-agent (mktemp socket; ssh -F /dev/null + ControlPath=none never go
#      near the owner's agent/sockets); EXIT/INT/TERM trap tears it down.
#
# REVIEW lane (approve) — rae-hill-bot-reviewer, API-only (no SSH, no agent):
#   1. Reads the SECOND SA token (homelab-agent-reviewer-sa) from the
#      sops-nix-deployed secret op_reviewer_sa_token;
#   2. `op item get` fetches the reviewer's classic PAT (vault
#      `homelab-agent-reviewers`, item `homelab-agent-reviewer-pat`);
#   3. The PAT flows into the child gh process's env ONLY (GH_TOKEN=… gh …) —
#      never disk, never argv, never this shell's exported env.
#   TWO SEPARATE VAULTS/SAs ARE A DELIBERATE REQUIREMENT: one SA reaching both
#   credentials would collapse the separation (runbook §1).
#
# Commits are AUTHORED by the owner identity (rae-hill, violet@rae-hill.dev)
# and COMMITTED + SIGNED by the write bot (rae-hill-bot), so the contribution
# graph credits the owner while GitHub's required-signature check verifies
# against the bot's registered key. The husky prepare-commit-msg
# Agent-Tool/Agent-Session/Agent-Host trailers plus a caller-supplied
# Agent-Model trailer keep recording the real agent identity. PRs are created
# by the write bot via `agent-git pr create` (GH_TOKEN = the bot's classic PAT
# from the HM sops secret github_pat_author) so the PR author is the bot, not
# the owner account.
#
# The push lane stays ask-gated in the harness
# (nix-config/modules/ai/ai-opencode/permissions.nix allowlists ONLY
# `agent-git commit`); nothing here bypasses that — this script just does the
# work it is told to do.
#
# NEVER print or log SA-token, private-key, or PAT material; error paths echo
# field NAMES and op/jq/gh messages only.
set -euo pipefail

# ─────────────────────────────────────────────────────────────────────────────
# WRITE-LANE BOT IDENTITY — CONFIRMED (owner, 2026-12-11): the live GitHub
# machine user `rae-hill-bot` (display name "Violet Bot"), commit email
# violet-bot@rae-hill.dev — a real-domain address VERIFIED on the bot account
# (GitHub shows the Verified badge only when the author email is verified on
# the account whose key signed the commit). Env overrides AGENT_GIT_BOT_USER /
# AGENT_GIT_BOT_EMAIL exist for testing. See docs/agent-git-1password.md §2.
# ─────────────────────────────────────────────────────────────────────────────
BOT_USER="${AGENT_GIT_BOT_USER:-rae-hill-bot}"
BOT_EMAIL="${AGENT_GIT_BOT_EMAIL:-violet-bot@rae-hill.dev}"

# ─────────────────────────────────────────────────────────────────────────────
# COMMIT AUTHOR = owner identity (contributions/attribution); COMMITTER + SIGNER
# remains the write bot above. GitHub attributes commits to the ACCOUNT whose
# verified email is the AUTHOR email, while signature verification checks the
# COMMITTER email/key identity. Env overrides for testing.
# ─────────────────────────────────────────────────────────────────────────────
AUTHOR_NAME="${AGENT_GIT_AUTHOR_NAME:-Violet-Ræ}"
AUTHOR_EMAIL="${AGENT_GIT_AUTHOR_EMAIL:-violet@rae-hill.dev}"

# PR-creation credential: the write bot's classic PAT (public_repo scope
# only), declared in nix-config/modules/ai/ai-opencode/mcp.nix (sops secret
# github_pat_author; provisioned per docs/github-mcp.md §4) and deployed by
# home-manager at ~/.config/sops-nix/secrets/github_pat_author (0400 jacob).
# Used only as GH_TOKEN on the gh child process.
AUTHOR_PAT_FILE="${AGENT_GIT_AUTHOR_PAT_FILE:-$HOME/.config/sops-nix/secrets/github_pat_author}"

# ─────────────────────────────────────────────────────────────────────────────
# WRITE-LANE 1PASSWORD NAMES — ALL CONFIRMED (owner, 2026-12-11): vault
# `homelab-agents`, SSH item `homelab-agent-ssh-github-key` (SSH-category
# ed25519 keypair generated by 1Password; fields: private key / public key),
# service account `homelab-agent-bot-sa` (read-only on that vault). The SA
# token's 1Password backup item (`homelab-agent-bot-sa-token`) is deliberately
# NOT read by this script — the token comes from the sops-deployed file
# (runbook §3.5).
# ─────────────────────────────────────────────────────────────────────────────
OP_VAULT="${AGENT_GIT_OP_VAULT:-homelab-agents}"
OP_ITEM="${AGENT_GIT_OP_ITEM:-homelab-agent-ssh-github-key}"

# ─────────────────────────────────────────────────────────────────────────────
# REVIEW-LANE NAMES — ⚠ OWNER SETUP PENDING (runbook §3.4b): second bot
# account `rae-hill-bot-reviewer` (suggested email
# violet-bot-reviewer@rae-hill.dev). NOTE: its collaborator role on this
# PERSONAL repo is unavoidably `write` (per-collaborator roles are an
# org-repo feature; API-verified, cannot be demoted) — least privilege comes
# from compensating controls, NOT the repo ACL: NO SSH key on the reviewer
# account ever (PAT is its only credential — load-bearing), `main` locked by
# the require-PR ruleset for both bots, ask-gated lane, vault isolation
# (runbook §3.4b). Credential: a CLASSIC
# PAT scoped to **public_repo ONLY** (never full `repo`) — fine-grained PATs
# CANNOT be scoped to repos where the account is an outside/repository
# collaborator on another USER's (non-org) repo (documented GitHub gap; the
# fine-grained repo picker is empty for the bots BY DESIGN — runbook §3.4b).
# The script treats the token as an opaque GH_TOKEN value (works identically
# classic or fine-grained). Stored in the SEPARATE vault
# `homelab-agent-reviewers`, readable ONLY by the SEPARATE SA
# `homelab-agent-reviewer-sa`. Until the pieces exist, `agent-git approve`
# fails with a clear "pending owner setup" message and doctor reports the
# review lane as pending (WARN, not FAIL).
# ─────────────────────────────────────────────────────────────────────────────
REVIEW_BOT_USER="${AGENT_GIT_REVIEW_BOT_USER:-rae-hill-bot-reviewer}"
REVIEW_OP_VAULT="${AGENT_GIT_REVIEW_OP_VAULT:-homelab-agent-reviewers}"
REVIEW_OP_ITEM_PAT="${AGENT_GIT_REVIEW_OP_ITEM_PAT:-homelab-agent-reviewer-pat}"

# Repository the approve lane acts on (gh --repo target).


# SA token files — the sops-nix-deployed secret locations wired in
# nix-config/modules/ai/ai-opencode/agent-git.nix (HM default secrets dir,
# 0400, owner jacob — the ssh_sk_pin precedent). ONE FILE PER SA: the write
# lane reads op_agent_sa_token, the review lane reads op_reviewer_sa_token.
TOKEN_FILE="${OP_AGENT_SA_TOKEN_FILE:-$HOME/.config/sops-nix/secrets/op_agent_sa_token}"
REVIEW_TOKEN_FILE="${OP_REVIEWER_SA_TOKEN_FILE:-$HOME/.config/sops-nix/secrets/op_reviewer_sa_token}"

RUNBOOK="docs/agent-git-1password.md"

# Lane state (populated by lane_up, torn down by the cleanup trap). ERR_FILE
# captures op/jq/gh stderr for error reporting (never contains credential
# values — only field names and CLI diagnostics).
AGENT_DIR=""
AGENT_PID=""
PUBKEY_FILE=""
ERR_FILE=""
LANE_SSH_OPTS=()

cleanup() {
  local rc=$?
  if [[ -n "$AGENT_PID" ]]; then
    kill "$AGENT_PID" 2>/dev/null || true
    AGENT_PID=""
  fi
  if [[ -n "$AGENT_DIR" && -d "$AGENT_DIR" ]]; then
    # Holds only the (public) bot.pub and the agent socket — no secret material
    # ever lands here — but remove it all the same.
    rm -rf -- "$AGENT_DIR"
    AGENT_DIR=""
  fi
  if [[ -n "$ERR_FILE" ]]; then
    rm -f -- "$ERR_FILE"
    ERR_FILE=""
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

die() {
  echo "agent-git: $*" >&2
  exit 1
}

# Verify required commands exist (lists what's missing on stderr).
have_cmds() {
  local c
  local missing=()
  for c in "$@"; do
    command -v "$c" > /dev/null 2>&1 || missing+=("$c")
  done
  if [[ ${#missing[@]} -gt 0 ]]; then
    echo "agent-git: missing required command(s): ${missing[*]}" >&2
    return 1
  fi
}

# Verify a sops-deployed SA token file is present, readable and non-empty.
# Args: <file> <lane label> <env override name> <runbook ref>.
have_token_file() {
  local f="$1" lane="$2" envvar="$3" ref="$4"
  if [[ ! -r "$f" ]]; then
    echo "agent-git: ${lane} SA token file not readable: $f" >&2
    echo "agent-git: provision it per $RUNBOOK $ref (owner: sops-encrypt the SA" >&2
    echo "agent-git: token, commit, home-manager switch) or point" >&2
    echo "agent-git: $envvar at an existing token file." >&2
    return 1
  fi
  if [[ ! -s "$f" ]]; then
    echo "agent-git: ${lane} SA token file is empty: $f" >&2
    return 1
  fi
}

usage() {
  cat <<'EOF'
usage: agent-git <subcommand> [args...]

subcommands:
  commit [git-commit-args]   git commit --no-verify; AUTHOR = the owner
                             identity rae-hill <violet@rae-hill.dev> (so
                             contributions land on her graph), COMMITTER +
                             SSH SIGNER = the WRITE bot rae-hill-bot
                             (GIT_AUTHOR_* + per-invocation `git -c`, never
                             mutating repo/user config)
  push [git-push-args]       git push over the WRITE bot's 1Password SSH key
                             (temporary ssh-agent; ask-gated in the harness)
  pr create [gh-pr-create-args...]
                             create the PR as the WRITE bot rae-hill-bot
                             (GH_TOKEN from the HM sops secret github_pat_author)
                             so the PR author is the bot, not the owner account.
                             Requires the branch to be already pushed and
                             up to date on origin (use `agent-git push` first);
                             pr create never pushes — the push gate stays on push.
  approve <pr-number> [...]    DISABLED — PR approvals come from PR-Agent's
                             gated auto-approval (.github/workflows/pr-agent.yml)
                             or the owner; the code-creating agent must not
                             approve its own PRs
  doctor                     diagnostics for BOTH lanes (token files, op CLI,
                             SA auth, agent round-trip, github.com SSH lane
                             identity; review-lane PAT + gh identity —
                             pending owner setup reports WARN, not FAIL)

env overrides:
  OP_AGENT_SA_TOKEN_FILE     write-lane SA token file (default: sops-nix path)
  OP_REVIEWER_SA_TOKEN_FILE  review-lane SA token file (default: sops-nix path)
  AGENT_GIT_BOT_USER         write bot username (default: rae-hill-bot)
  AGENT_GIT_BOT_EMAIL        write bot email    (default: violet-bot@rae-hill.dev)
  AGENT_GIT_AUTHOR_NAME      commit author name  (default: Violet-Ræ)
  AGENT_GIT_AUTHOR_EMAIL     commit author email (default: violet@rae-hill.dev)
  AGENT_GIT_AUTHOR_PAT_FILE  bot PR-creator PAT  (default: ~/.config/sops-nix/secrets/github_pat_author)
  AGENT_GIT_OP_VAULT         write-lane vault   (default: homelab-agents)
  AGENT_GIT_OP_ITEM          write-lane SSH item (default: homelab-agent-ssh-github-key)
  AGENT_GIT_REVIEW_BOT_USER  reviewer bot username (default: rae-hill-bot-reviewer)
  AGENT_GIT_REVIEW_OP_VAULT  review-lane vault  (default: homelab-agent-reviewers)
  AGENT_GIT_REVIEW_OP_ITEM_PAT
                             review-lane PAT item (default: homelab-agent-reviewer-pat)

Runbook + threat model: docs/agent-git-1password.md
EOF
}

# Fetch a 1Password item's full JSON using the given SA token file. The token
# goes into the `op` child's env only (never exported into this shell).
op_item_json() {
  local token_file="$1" vault="$2" item="$3"
  OP_SERVICE_ACCOUNT_TOKEN="$(< "$token_file")" \
    op item get "$item" --vault "$vault" --format json --reveal
}

# Fetch one field of the write lane's SSH item and print its value on stdout.
# Selector: purpose first, then id, then a normalized-label fallback — the
# label spelling differs between op versions/clients ("private key" vs
# "private_key"). The private-key VALUE flows through the pipe only — callers
# pipe it straight into ssh-add.
op_field() {
  local purpose="$1" id="$2" label="$3"
  op_item_json "$TOKEN_FILE" "$OP_VAULT" "$OP_ITEM" |
    jq -er \
      --arg purpose "$purpose" \
      --arg id "$id" \
      --arg label "$label" '
      def norm: ascii_downcase | gsub("[ _-]"; "");
      [ .fields[] | select(
          ((.purpose? // "") | ascii_downcase) == ($purpose | ascii_downcase) or
          ((.id? // "") | norm) == ($id | norm) or
          ((.label? // "") | norm) == ($label | norm)
        ) ] |
      if length == 0 then error("no field matching " + $purpose)
      else .[0].value end
    '
}

# Fetch the REVIEW lane's GitHub PAT (classic, public_repo scope; the script
# treats it as an opaque value — reviewer SA token file →
# vault $REVIEW_OP_VAULT → item $REVIEW_OP_ITEM_PAT) and print its value on
# stdout. Callers keep it in a local variable / the child gh process's env
# ONLY — never on disk, never in logs. The owner may store the PAT under any
# credential-style category (API Credential / Login / Password), so the field
# selector tries, in order: purpose=PASSWORD → an id/label in
# {credential,password,token,pat} → any CONCEALED field; first non-empty value
# wins. (jq note: `as` bindings are used deliberately — function ARGUMENTS
# evaluate against the call's input, not the caller's `.`.)
fetch_reviewer_pat() {
  op_item_json "$REVIEW_TOKEN_FILE" "$REVIEW_OP_VAULT" "$REVIEW_OP_ITEM_PAT" |
    jq -er '
      def norm: ascii_downcase | gsub("[ _-]"; "");
      def crednames: ["credential", "password", "token", "pat"];
      ( [ .fields[] | select(((.purpose? // "") | ascii_downcase) == "password") ]
        + [ .fields[] | ((.id? // "") | norm) as $i | select(crednames | index($i)) ]
        + [ .fields[] | ((.label? // "") | norm) as $l | select(crednames | index($l)) ]
        + [ .fields[] | select((.type? // "") == "CONCEALED") ] )
      | map(select((.value? // "") != ""))
      | if length == 0 then error("no credential-bearing field found on item")
        else .[0].value end
    '
}

# Bring the lane up: preflight → fetch public key → start throwaway agent →
# stream private key in from 1Password. Prints actionable messages and returns
# 1 on any failure (doctor reports leniently; commit/push die on it).
lane_up() {
  have_cmds op jq ssh ssh-add ssh-agent ssh-keygen git || return 1
  have_token_file "$TOKEN_FILE" "write-lane" "OP_AGENT_SA_TOKEN_FILE" "§3.5" || return 1

  if ! AGENT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-git.XXXXXX")"; then
    echo "agent-git: mktemp -d failed (TMPDIR=${TMPDIR:-/tmp} writable?)" >&2
    return 1
  fi
  chmod 700 "$AGENT_DIR"
  PUBKEY_FILE="$AGENT_DIR/bot.pub"
  local err_file="$AGENT_DIR/op.err"

  # Public key first (non-secret): validates SA auth + vault/item/field names
  # before the agent exists.
  if ! op_field PUBLIC_KEY public_key "public key" > "$PUBKEY_FILE" 2> "$err_file"; then
    echo "agent-git: op item get failed (vault=$OP_VAULT item=$OP_ITEM):" >&2
    sed 's/^/agent-git:   /' "$err_file" >&2
    echo "agent-git: likely causes: SA token revoked/expired (401/403), vault or" >&2
    echo "agent-git: item renamed/deleted, no network, or the item is not an SSH-" >&2
    echo "agent-git: category keypair. See $RUNBOOK §6." >&2
    return 1
  fi
  if [[ ! -s "$PUBKEY_FILE" ]]; then
    echo "agent-git: public key field of $OP_ITEM is empty" >&2
    return 1
  fi

  # Throwaway agent on its own socket — never the owner's SSH_AUTH_SOCK. The
  # ambient socket AND pid are cleared FIRST: if ssh-agent fails, the lane
  # must die rather than quietly ssh-add the bot key into whatever agent
  # surrounds it — and cleanup() must never kill an ambient (owner's) agent
  # via an inherited SSH_AGENT_PID.
  SSH_AUTH_SOCK=""
  SSH_AGENT_PID=""
  unset SSH_AUTH_SOCK SSH_AGENT_PID
  # >/dev/null: ssh-agent's generated code ends with `echo Agent pid …` — keep
  # the lane silent so callers' stdout (git output, pipes) stays clean.
  eval "$(ssh-agent -a "$AGENT_DIR/sock" 2> "$err_file")" > /dev/null || true
  AGENT_PID="${SSH_AGENT_PID:-}"
  if [[ -z "$AGENT_PID" || ! -S "$AGENT_DIR/sock" ]]; then
    echo "agent-git: ssh-agent -a failed (no pid/socket):" >&2
    sed 's/^/agent-git:   /' "$err_file" >&2
    return 1
  fi
  SSH_AUTH_SOCK="$AGENT_DIR/sock"
  export SSH_AUTH_SOCK

  # Private key: 1Password | jq | ssh-add — pipe only, no shell variable, no
  # file. (1Password-generated SSH items are unencrypted, so ssh-add needs no
  # passphrase prompt.) The two pipeline arms run CONCURRENTLY: ssh-add
  # appends (2>>) so it cannot clobber op's diagnostics in the shared
  # err_file.
  if ! op_field PRIVATE_KEY private_key "private key" 2> "$err_file" |
    ssh-add - > /dev/null 2>> "$err_file"; then
    echo "agent-git: loading the bot private key into the temporary agent failed:" >&2
    sed 's/^/agent-git:   /' "$err_file" >&2
    return 1
  fi

  # Transport options for BOTH git push (GIT_SSH_COMMAND) and doctor's direct
  # ssh (LANE_SSH_OPTS):
  #   -F /dev/null       ignore ~/.ssh/config entirely — the owner's github.com
  #                      block (nano IdentityFile, ControlMaster, IdentityAgent
  #                      none) must not leak into this lane;
  #   IdentityAgent      the throwaway socket (overrides any ambient value);
  #   IdentityFile       the bot PUBLIC key file + IdentitiesOnly=yes → ssh
  #                      offers exactly the agent-held bot identity, nothing
  #                      else (no nano, no ~/.ssh/id_* defaults);
  #   ControlMaster/Path never touch (or create) the owner's ControlMaster
  #                      sockets in ~/.ssh/sockets;
  #   accept-new         headless first-use pinning of the github.com host key
  #                      (no interactive prompt; existing entries still
  #                      strictly verified).
  # Paths come from mktemp -d (normally space-free); the GIT_SSH_COMMAND
  # string form additionally single-quotes the two path options because git
  # re-parses that string through a shell — hardening for spaces in TMPDIR.
  # (LANE_SSH_OPTS stays an array for doctor's direct ssh, where quoting is
  # inherent.)
  LANE_SSH_OPTS=(
    -F /dev/null
    -o "IdentityAgent=$SSH_AUTH_SOCK"
    -o "IdentityFile=$PUBKEY_FILE"
    -o "IdentitiesOnly=yes"
    -o "ControlMaster=no"
    -o "ControlPath=none"
    -o "StrictHostKeyChecking=accept-new"
  )
  export GIT_SSH_COMMAND="ssh -F /dev/null -o IdentityAgent='$SSH_AUTH_SOCK' -o IdentityFile='$PUBKEY_FILE' -o IdentitiesOnly=yes -o ControlMaster=no -o ControlPath=none -o StrictHostKeyChecking=accept-new"
}

lane_or_die() {
  lane_up ||
    die "lane startup failed — see the messages above ($RUNBOOK §6)."
}

cmd_commit() {
  lane_or_die

  local fingerprint
  fingerprint="$(ssh-keygen -lf "$PUBKEY_FILE" | awk '{print $2}')"
  echo "agent-git: committing author=$AUTHOR_NAME <$AUTHOR_EMAIL>, committer/signer=$BOT_USER <$BOT_EMAIL> (SSH signing key $fingerprint)" >&2

  # Per-invocation identity via `git -c` + GIT_AUTHOR_* ONLY — never mutate
  # repo/user config (the owner's nano signing setup must survive untouched).
  # GIT_AUTHOR_* sets the AUTHOR to the owner identity (contributions graph);
  # the COMMITTER stays the write bot, whose registered SSH key signs the
  # commit (GitHub checks signature verification against the committer).
  # --no-verify is the house agent-commit rule (AGENTS.md "Commits"); the
  # prepare-commit-msg hook still runs under it and appends the Agent-* trailers.
  GIT_AUTHOR_NAME="$AUTHOR_NAME" \
    GIT_AUTHOR_EMAIL="$AUTHOR_EMAIL" \
    git \
    -c "user.name=$BOT_USER" \
    -c "user.email=$BOT_EMAIL" \
    -c "gpg.format=ssh" \
    -c "user.signingkey=$PUBKEY_FILE" \
    -c "commit.gpgsign=true" \
    commit --no-verify "$@"
}

cmd_push() {
  lane_or_die

  local fingerprint
  fingerprint="$(ssh-keygen -lf "$PUBKEY_FILE" | awk '{print $2}')"
  echo "agent-git: pushing as $BOT_USER (transport key $fingerprint, temporary lane)" >&2

  # GIT_SSH_COMMAND (exported by lane_up) carries the isolation options.
  git push "$@"
}

cmd_pr() {
  local action="${1:-}"
  [[ "$action" == "create" ]] ||
    die "usage: agent-git pr create [gh-pr-create-args...] (only 'create' is supported)"
  shift
  # Require the branch to be already pushed to origin and up to date so
  # `gh pr create` never pushes: pushing is the ask-gated `agent-git push` /
  # `agent-git-publish` lane. (gh pr create would otherwise push using the
  # lane SSH transport below, bypassing the push gate.)
  local branch upstream
  branch="$(git rev-parse --abbrev-ref HEAD)" || die "pr create: not a git worktree"
  [[ "$branch" != "HEAD" ]] || die "pr create: detached HEAD — check out the branch to open a PR for"
  upstream="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)" ||
    die "pr create: branch '$branch' has no upstream. Push it first:
agent-git:   agent-git push -u origin $branch"
  case "$upstream" in
    origin/*) ;;
    *)
      die "pr create: branch '$branch' tracks '$upstream', not origin. Push to origin first:
agent-git:   agent-git push -u origin $branch"
      ;;
  esac
  [[ "$(git rev-parse HEAD)" == "$(git rev-parse '@{u}')" ]] ||
    die "pr create: local '$branch' is not up to date with '$upstream' — push first:
agent-git:   agent-git push"
  # lane_or_die validates the write-lane credential and exports
  # GIT_SSH_COMMAND for the bot's temporary SSH agent (belt-and-braces: the
  # checks above mean gh should never need to push).
  lane_or_die
  have_cmds gh || die "pr lane unavailable: gh CLI not found"
  if [[ ! -r "$AUTHOR_PAT_FILE" || ! -s "$AUTHOR_PAT_FILE" ]]; then
    die "author PAT file missing/empty: $AUTHOR_PAT_FILE
agent-git: expected the home-manager sops secret github_pat_author (classic
agent-git: PAT owned by $BOT_USER, public_repo scope), declared in
agent-git: nix-config/modules/ai/ai-opencode/mcp.nix and provisioned per
agent-git: docs/github-mcp.md §4. Runbook: docs/agent-git-1password.md."
  fi
  local tok rc=0
  tok="$(< "$AUTHOR_PAT_FILE")"
  echo "agent-git: creating PR as $BOT_USER (bot classic PAT from $AUTHOR_PAT_FILE)" >&2
  # The PAT reaches the gh child's env ONLY (prefix assignment — never argv,
  # never disk, never this shell's exported env).
  GH_TOKEN="$tok" gh pr "$action" "$@" || rc=$?
  tok=""
  return "$rc"
}

cmd_approve() {
  die "approve is DISABLED. PR approvals now come from PR-Agent's gated
auto-approval (.github/workflows/pr-agent.yml) or the owner. The
code-creating agent must not approve its own PRs; do not route around this."
}

cmd_doctor() {
  local fails=0
  echo "== agent-git doctor =="

  # 1. Required commands.
  local c
  for c in op jq ssh ssh-add ssh-agent ssh-keygen git; do
    if command -v "$c" > /dev/null 2>&1; then
      echo "  PASS  command present: $c"
    else
      echo "  FAIL  command missing: $c"
      fails=$((fails + 1))
    fi
  done
  if command -v op > /dev/null 2>&1; then
    echo "  INFO  op version: $(op --version 2> /dev/null || echo unknown)"
  fi

  # 2. SA token file (sops-nix-deployed secret).
  if [[ -r "$TOKEN_FILE" ]]; then
    if [[ -s "$TOKEN_FILE" ]]; then
      echo "  PASS  SA token file readable and non-empty: $TOKEN_FILE"
    else
      echo "  FAIL  SA token file is empty: $TOKEN_FILE"
      fails=$((fails + 1))
    fi
  else
    echo "  FAIL  SA token file not readable: $TOKEN_FILE"
    echo "        → provision per $RUNBOOK §3 (sops yaml + home-manager switch)"
    fails=$((fails + 1))
  fi

  # 3. Bot identity constants (write lane confirmed; review lane names agreed,
  #    provisioning pending — §3.4b).
  echo "  INFO  write identity: $BOT_USER <$BOT_EMAIL>"
  echo "  INFO  review identity: $REVIEW_BOT_USER (approval-only PAT lane)"

  # 4. Live lane: SA auth, key fields, temp-agent round-trip. (Private key is
  #    fetched through the same pipe path as commit/push but never printed.)
  if lane_up; then
    echo "  PASS  1Password SA token authenticates; vault=$OP_VAULT item=$OP_ITEM reachable"
    echo "  PASS  public + private key fields present and non-empty"
    echo "  PASS  temporary ssh-agent round-trip (key streamed in via stdin)"

    local expected listed
    expected="$(ssh-keygen -lf "$PUBKEY_FILE" | awk '{print $2}')"
    listed="$(ssh-add -l 2> /dev/null | awk '{print $2}')"
    if [[ "$listed" == *"$expected"* ]]; then
      echo "  PASS  agent holds the bot key: $expected"
    else
      echo "  FAIL  agent does not list the bot key ($expected); agent has: ${listed:-<none>}"
      fails=$((fails + 1))
    fi

    # 5. github.com over the lane. GitHub always closes with exit 1 after the
    #    banner, so parse the output, not the status. BatchMode: never prompt.
    local out rc=0
    out="$(ssh -T -o BatchMode=yes "${LANE_SSH_OPTS[@]}" git@github.com 2>&1)" || rc=$?
    if [[ "$out" == *"successfully authenticated"* ]]; then
      if [[ "$out" == *"Hi ${BOT_USER}!"* ]]; then
        echo "  PASS  github.com lane authenticates as $BOT_USER"
      else
        echo "  WARN  github.com lane authenticated, but NOT as $BOT_USER:"
        echo "        $out"
        echo "        → key registered on a different account, or BOT_USER stale?"
      fi
    else
      echo "  FAIL  github.com lane auth failed (ssh exit $rc): $out"
      echo "        → is the pubkey registered on the bot account as an"
      echo "          Authentication key? ($RUNBOOK §2 step 5)"
      fails=$((fails + 1))
    fi
  else
    echo "  FAIL  live lane startup (SA auth / key fetch / temp agent) — see messages above"
    fails=$((fails + 1))
  fi

  # 6. REVIEW lane (independent of the write lane above — different SA token
  #    file, vault, item, and GitHub identity). Missing pieces are PENDING
  #    OWNER SETUP (§3.4b/§3.5) — reported as WARN, NOT counted as failures;
  #    the PAT value is never printed.
  echo "  -- review lane ($REVIEW_BOT_USER approval PAT) --"
  if command -v op > /dev/null 2>&1 && command -v jq > /dev/null 2>&1; then
    if [[ ! -r "$REVIEW_TOKEN_FILE" || ! -s "$REVIEW_TOKEN_FILE" ]]; then
      echo "  WARN  reviewer SA token file not deployed: $REVIEW_TOKEN_FILE —"
      echo "        PENDING OWNER SETUP ($RUNBOOK §3.5 + §3.7); review lane not live yet"
    else
      echo "  PASS  reviewer SA token file readable and non-empty: $REVIEW_TOKEN_FILE"
      ERR_FILE="$(mktemp "${TMPDIR:-/tmp}/agent-git-err.XXXXXX")"
      local pat pat_rc=0
      pat="$(fetch_reviewer_pat 2> "$ERR_FILE")" || pat_rc=$?
      if (( pat_rc != 0 )); then
        if grep -q "isn't an item" "$ERR_FILE"; then
          echo "  WARN  PAT item '$REVIEW_OP_ITEM_PAT' not found in vault '$REVIEW_OP_VAULT' —"
          echo "        PENDING OWNER SETUP ($RUNBOOK §3.4b); review lane not live yet"
        else
          echo "  FAIL  reviewer PAT fetch failed (vault=$REVIEW_OP_VAULT item=$REVIEW_OP_ITEM_PAT): $(head -n 1 "$ERR_FILE")"
          fails=$((fails + 1))
        fi
      elif [[ -z "$pat" ]]; then
        echo "  FAIL  PAT item '$REVIEW_OP_ITEM_PAT' has no non-empty credential field"
        fails=$((fails + 1))
      else
        echo "  PASS  reviewer SA token authenticates; PAT item '$REVIEW_OP_ITEM_PAT' present"
        if command -v gh > /dev/null 2>&1; then
          local login="" login_rc=0
          login="$(GH_TOKEN="$pat" gh api user --jq .login 2> "$ERR_FILE")" || login_rc=$?
          pat=""
          if (( login_rc != 0 )); then
            echo "  FAIL  gh could not authenticate with the reviewer PAT (exit $login_rc): $(head -n 1 "$ERR_FILE")"
            fails=$((fails + 1))
          elif [[ "$login" == "$REVIEW_BOT_USER" ]]; then
            echo "  PASS  gh authenticates as '$login' via the reviewer PAT"
          else
            echo "  FAIL  gh authenticated as '$login', expected '$REVIEW_BOT_USER' —"
            echo "        wrong PAT stored? (must be the REVIEWER bot's — separation of duties)"
            fails=$((fails + 1))
          fi
        else
          pat=""
          echo "  WARN  gh CLI not on PATH — cannot verify the reviewer PAT's GitHub identity"
        fi
      fi
      pat=""
    fi
  else
    echo "  SKIP  review-lane checks (op/jq missing — fix the failures above first)"
  fi

  if [[ "$fails" -eq 0 ]]; then
    echo "== agent-git doctor: ALL PASS =="
  else
    echo "== agent-git doctor: $fails FAILURE(S) =="
    return 1
  fi
}

main() {
  local sub="${1:-}"
  if [[ -z "$sub" ]]; then
    usage >&2
    exit 2
  fi
  shift
  case "$sub" in
    commit) cmd_commit "$@" ;;
    push) cmd_push "$@" ;;
    pr) cmd_pr "$@" ;;
    approve) cmd_approve "$@" ;;
    doctor) cmd_doctor "$@" ;;
    -h | --help | help) usage ;;
    *)
      usage >&2
      die "unknown subcommand: $sub"
      ;;
  esac
}

main "$@"
