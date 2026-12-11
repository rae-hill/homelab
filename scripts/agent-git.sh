#!/usr/bin/env bash
# agent-git — headless git commit/push lane for AGENTS ONLY (rae-hill/homelab).
#
#   agent-git commit [args...]   git commit --no-verify with the bot identity
#                                + SSH signing (all args pass through)
#   agent-git push [args...]     git push over the bot's 1Password SSH key
#   agent-git doctor             lane diagnostics (clear pass/fail output)
#
# Purpose: agents can publish when the owner is NOT home to touch her YubiKey
# nano (docs/nano-yubikey-ssh-enrollment.md). This is a SECOND lane — the
# owner's nano lane (touch key + ControlMaster) is untouched. Full runbook +
# threat model: docs/agent-git-1password.md.
#
# Mechanics (every invocation):
#   1. Read the 1Password SERVICE ACCOUNT token from the sops-nix-deployed
#      secret (same ~/.config/sops-nix/secrets/ home as ssh_sk_pin);
#   2. `op item get` fetches the bot's SSH keypair (vault `homelab-agents`,
#      item `agent-ssh-key`) — 1Password is the key's source of truth; the
#      private key is NEVER stored in sops and NEVER touches disk: it flows
#      op | jq | ssh-add straight into a throwaway ssh-agent;
#   3. The agent lives on a mktemp socket (never the owner's agent, never her
#      ControlMaster sockets — ssh runs with -F /dev/null + ControlPath=none),
#      and an EXIT/INT/TERM trap kills it and removes the temp dir.
#
# Commits are AUTHORED + SIGNED by a dedicated GitHub machine user (bot); the
# husky prepare-commit-msg Agent-Tool/Agent-Session/Agent-Host trailers plus a
# caller-supplied Agent-Model trailer keep recording the real agent identity.
#
# The push lane stays ask-gated in the harness
# (nix-config/modules/ai/ai-opencode/permissions.nix allowlists ONLY
# `agent-git commit`); nothing here bypasses that — this script just does the
# git work it is told to do.
#
# NEVER print or log SA-token or private-key material; error paths echo field
# NAMES and op/jq messages only.
set -euo pipefail

# ─────────────────────────────────────────────────────────────────────────────
# BOT IDENTITY.
# BOT_USER is CONFIRMED (owner, 2026-12-11): the live GitHub machine user
# `rae-hill-bot` (display name "Violet Bot").
# BOT_EMAIL is the ONE value still pending: the owner will supply the bot's
# VERIFIED email — likely its GitHub noreply address, of the form
# <id>+rae-hill-bot@users.noreply.github.com (bot Settings → Emails → "Keep my
# email addresses private"). The email must be verified on the bot account or
# GitHub will not show the Verified badge on bot commits. Until then the
# placeholder below stays and `agent-git commit` refuses to run (export
# AGENT_GIT_BOT_EMAIL to test earlier). See docs/agent-git-1password.md §2.
# ─────────────────────────────────────────────────────────────────────────────
BOT_USER="${AGENT_GIT_BOT_USER:-rae-hill-bot}"
BOT_EMAIL="${AGENT_GIT_BOT_EMAIL:-TODO-owner-confirms}" # ⚠ TODO(owner): the single value pending before merge — the bot's verified (noreply) email

# 1Password layout (owner-created; runbook §2–§3). The SA must have read-only
# access to the vault; the item is an SSH-category ed25519 keypair generated
# by 1Password (fields: private key / public key).
OP_VAULT="${AGENT_GIT_OP_VAULT:-homelab-agents}"
OP_ITEM="${AGENT_GIT_OP_ITEM:-agent-ssh-key}"

# SA token file — the sops-nix-deployed secret location wired in
# nix-config/modules/ai/ai-opencode/agent-git.nix (HM default secrets dir,
# 0400, owner jacob — the ssh_sk_pin precedent).
TOKEN_FILE="${OP_AGENT_SA_TOKEN_FILE:-$HOME/.config/sops-nix/secrets/op_agent_sa_token}"

RUNBOOK="docs/agent-git-1password.md"

# Lane state (populated by lane_up, torn down by the cleanup trap).
AGENT_DIR=""
AGENT_PID=""
PUBKEY_FILE=""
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
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

die() {
  echo "agent-git: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
usage: agent-git <subcommand> [args...]

subcommands:
  commit [git-commit-args]   git commit --no-verify, authored + SSH-signed by
                             the GitHub bot (identity via per-invocation
                             `git -c`, never mutating repo/user config)
  push [git-push-args]       git push over the bot's 1Password SSH key
                             (temporary ssh-agent; ask-gated in the harness)
  doctor                     lane diagnostics (token file, op CLI, SA auth,
                             agent round-trip, github.com lane identity)

env overrides:
  OP_AGENT_SA_TOKEN_FILE     SA token file (default: the sops-nix secret path)
  AGENT_GIT_BOT_USER         bot GitHub username (default: script constant)
  AGENT_GIT_BOT_EMAIL        bot verified email  (default: script constant)
  AGENT_GIT_OP_VAULT         1Password vault     (default: homelab-agents)
  AGENT_GIT_OP_ITEM          1Password item      (default: agent-ssh-key)

Runbook + threat model: docs/agent-git-1password.md
EOF
}

# Fetch one field of the 1Password SSH item and print its value on stdout.
# Selector: purpose first, then id, then a normalized-label fallback — the
# label spelling differs between op versions/clients ("private key" vs
# "private_key"). The SA token goes into the `op` child's env only (never
# exported into this shell); the private-key VALUE flows through the pipe
# only — callers pipe it straight into ssh-add.
op_field() {
  local purpose="$1" id="$2" label="$3"
  OP_SERVICE_ACCOUNT_TOKEN="$(< "$TOKEN_FILE")" \
    op item get "$OP_ITEM" --vault "$OP_VAULT" --format json --reveal |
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

# Bring the lane up: preflight → fetch public key → start throwaway agent →
# stream private key in from 1Password. Prints actionable messages and returns
# 1 on any failure (doctor reports leniently; commit/push die on it).
lane_up() {
  local c
  local missing=()
  for c in op jq ssh ssh-add ssh-agent ssh-keygen git; do
    command -v "$c" >/dev/null 2>&1 || missing+=("$c")
  done
  if [[ ${#missing[@]} -gt 0 ]]; then
    echo "agent-git: missing required command(s): ${missing[*]}" >&2
    return 1
  fi

  if [[ ! -r "$TOKEN_FILE" ]]; then
    echo "agent-git: 1Password SA token file not readable: $TOKEN_FILE" >&2
    echo "agent-git: provision it per $RUNBOOK §3 (owner: sops-encrypt the SA" >&2
    echo "agent-git: token, commit, home-manager switch) or point" >&2
    echo "agent-git: OP_AGENT_SA_TOKEN_FILE at an existing token file." >&2
    return 1
  fi
  if [[ ! -s "$TOKEN_FILE" ]]; then
    echo "agent-git: SA token file is empty: $TOKEN_FILE" >&2
    return 1
  fi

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
  # ambient socket is cleared FIRST: if ssh-agent fails, the lane must die
  # rather than quietly ssh-add the bot key into whatever agent surrounds it.
  SSH_AUTH_SOCK=""
  unset SSH_AUTH_SOCK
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
  # passphrase prompt.)
  if ! op_field PRIVATE_KEY private_key "private key" 2> "$err_file" |
    ssh-add - > /dev/null 2> "$err_file"; then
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
  # Paths come from mktemp -d (no spaces), so the unquoted GIT_SSH_COMMAND
  # string form is safe.
  LANE_SSH_OPTS=(
    -F /dev/null
    -o "IdentityAgent=$SSH_AUTH_SOCK"
    -o "IdentityFile=$PUBKEY_FILE"
    -o "IdentitiesOnly=yes"
    -o "ControlMaster=no"
    -o "ControlPath=none"
    -o "StrictHostKeyChecking=accept-new"
  )
  export GIT_SSH_COMMAND="ssh ${LANE_SSH_OPTS[*]}"
}

lane_or_die() {
  lane_up ||
    die "lane startup failed — see the messages above ($RUNBOOK §6)."
}

cmd_commit() {
  if [[ "$BOT_EMAIL" == "TODO-owner-confirms" ]]; then
    die "BOT_EMAIL is still the placeholder — the owner must supply the bot's
agent-git: verified email (BOT_USER=rae-hill-bot is already confirmed) before
agent-git: commits can run ($RUNBOOK §2). Temporary override for testing:
agent-git: AGENT_GIT_BOT_EMAIL=<bot-noreply-email> agent-git commit ..."
  fi
  lane_or_die

  local fingerprint
  fingerprint="$(ssh-keygen -lf "$PUBKEY_FILE" | awk '{print $2}')"
  echo "agent-git: committing as $BOT_USER <$BOT_EMAIL> (SSH signing key $fingerprint)" >&2

  # Per-invocation identity via `git -c` ONLY — never mutate repo/user config
  # (the owner's nano signing setup must survive untouched). --no-verify is the
  # house agent-commit rule (AGENTS.md "Commits"); the prepare-commit-msg hook
  # still runs under it and appends the Agent-* trailers.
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

  # 3. Bot identity constants (BOT_USER confirmed: rae-hill-bot).
  if [[ "$BOT_EMAIL" == "TODO-owner-confirms" ]]; then
    echo "  WARN  BOT_EMAIL still at placeholder ($BOT_USER <$BOT_EMAIL>)"
    echo "        → owner must supply the bot's verified email and edit"
    echo "          scripts/agent-git.sh ($RUNBOOK §2); commit refuses until then"
  else
    echo "  INFO  bot identity: $BOT_USER <$BOT_EMAIL>"
  fi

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
    doctor) cmd_doctor "$@" ;;
    -h | --help | help) usage ;;
    *)
      usage >&2
      die "unknown subcommand: $sub"
      ;;
  esac
}

main "$@"
