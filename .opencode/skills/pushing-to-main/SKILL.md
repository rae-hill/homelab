---
name: pushing-to-main
description: Pushing local main to origin — ONLY for the top-level T3 supervisor thread that lands work onto main, under the owner's standing authorization (2026-12). Subagents, child threads, and ordinary coding-agent sessions must NEVER load or act on this skill; they stop at local main. Use when the supervisor has landed branches and is about to run git push origin main, for the pre-push checklist, the YubiKey touch/ControlMaster auth mechanics, and post-push reporting.
---

# Pushing `main` to origin (T3 supervisor only)

## Who may use this

- **T3 has no native skill mechanism** (checked vendored `repos/t3code`
  v0.1.8 `docs/user/`): the composer's `$` menu surfaces the _provider's_
  skills, so T3-driven threads load this opencode skill from
  `.opencode/skills/` (a supervisor can pull it explicitly with
  `$pushing-to-main`). The managed policy
  (`nix-config/modules/ai/ai-t3code/policy.nix`) constrains
  telemetry/updates/drivers only — nothing git-related, so no policy change
  is needed or possible for push gating; the opencode permission ask +
  this skill + AGENTS.md are the mechanism.
- **The top-level T3 supervisor thread ONLY** — the thread that lands
  worktree branches onto local `main` (AGENTS.md → Shared-repo git safety).
  The owner granted a standing authorization for the supervisor to publish
  `main`; every other context keeps the old absolute rule.
- **Subagents / child threads / plain opencode sessions: NEVER push.** Land
  onto local `main` (rebase + ff-only), report how far `main` is ahead of
  `origin/main`, and stop. This skill is not an escape hatch for them.
- There is no technical supervisor-vs-subagent distinction in the opencode
  permission policy — `git push` is an **ask** for everyone
  (`nix-config/modules/ai/ai-opencode/permissions.nix`). The owner approving
  that ask-prompt IS the human gate; subagents must not solicit it.

## Pre-push checklist (all of these, every push)

1. **All active worktrees are current with `main`** — each one's work has
   landed (rebase onto `main` + `git merge --ff-only` from the PRIMARY
   checkout) or been rebased onto the new `main` tip / parked deliberately.
   A worktree on a stale base is the divergence window (AGENTS.md).
2. **Validation green on the exact tree being pushed** (`main` tip):
   `yarn lint`, `yarn typecheck`, `yarn test`,
   `nix build .#checks.x86_64-linux.shellcheck`,
   `nix build .#checks.x86_64-linux.formatting`, plus `nix eval` of every
   host/home config the landed branches touched.
3. **Review the log being published**: `git log --oneline origin/main..main`
   — every commit expected, no debugging/fixup debris, no landed branch you
   cannot account for.
4. **No secret-bearing files**: `git diff --stat origin/main..main` —
   encrypted sops yaml (`ENC[AES256_GCM,…]`) is fine and expected; plaintext
   keys/PINs/tokens are a hard stop (unwind via a revert commit, tell the
   owner, rotate anything exposed).
5. **Fast-forward only**: `git push origin main` must be a fast-forward. If
   it is rejected non-ff, STOP — local and remote diverged; diagnose with
   `git fetch` + `git log --left-right origin/main...main` and involve the
   owner. **Never** `--force`, `--force-with-lease`, `--update-head-ok`, or
   refspec tricks against `main`. Ever.
6. Push **from the PRIMARY checkout** (`/home/jacob/git/homelab`, where
   `main` is checked out) — never from a linked worktree, never via a bare
   ref move.

## Auth mechanics (what the push will do)

- Signing/auth uses the YubiKey 5C Nano sk key —
  `docs/nano-yubikey-ssh-enrollment.md` is the source of truth.
- The opencode `git push` ask-prompt goes to the owner; approval is part of
  the flow (do not pre-empt it).
- PIN: automatic (SSH_ASKPASS). Touch: only if GitHub is enforcing
  user-presence on the auth key (runbook §7/§8 — Plan B). With a warm
  ControlMaster window (15 min) or a no-touch key, no interaction beyond the
  ask-prompt.
- If the push **hangs**, it is waiting for a physical touch: tell the owner
  to touch the nano (or warm the connection with `ssh -T git@github.com`).
  Do not kill/retry in a loop, do not switch credentials (no PAT/HTTPS
  fallbacks without the owner).

## After the push

- Report plainly: pushed SHA range (`origin/main` old → new), which threads'
  work it contained, validation status. `main` and `origin/main` are now
  equal — say so.
- If anything in the checklist was waived by the owner, record the waiver in
  the report.

## Still forbidden for everyone (supervisor included)

- Any force-push or history rewrite of `main` (`reset`, `branch -f`,
  `update-ref`, `--update-head-ok`, force refspecs).
- Moving a branch another worktree has checked out.
- Rewinding `main` to debug (AGENTS.md: "Rewinding is not debugging").
- Pushing any branch other than `main` unless the owner explicitly asked.
- Subagents pushing anything, anywhere, at all.
