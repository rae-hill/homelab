# Triage — deferred follow-ups

> Parking lot for follow-up items surfaced during agent work but deliberately
> deferred (owner instruction 2026-12-10: "we can follow up once the dust
> settles on all of the github stuff"). Each item: what, why it matters, where
> it came from. Remove items from this file when they get their own branch/PR.

## 1. Reconcile GitHub push doctrine: SSH+YubiKey vs HTTPS+PAT

- **Owner decision (2026-12-10): stay on SSH + YubiKey for push** — GitHub
  HTTPS/PAT auth "has never really worked well" for the owner. The attached
  nano does both commit signing (no-touch key) and push auth (touch-required
  key + 15-min ControlMaster warm window).
- **Conflict:** branch `feat/controller-worker-pr-workflow` (commits
  `39d0282003`, `6d89e64574`) documents **HTTPS+PAT as primary** with SSH as
  break-glass in `.opencode/skills/controller-workflow/SKILL.md` → "GitHub
  auth" and in AGENTS.md → Shared-repo git safety. Written under the
  2026-12-09 decision, superseded before merge.
- **Action:** invert the primary/fallback ordering in both docs (SSH+touch
  primary; PAT either removed or demoted to documented fallback) — coordinate
  with the in-flight GitHub MCP / commit-push-semantics agent work so the two
  efforts don't fight over the same paragraphs. `docs/nano-yubikey-ssh-enrollment.md`'s
  new header note ("2026-12 doctrine update") needs the same inversion.

## 2. `.husky/prepare-commit-msg` emits a literal `\n`

- `printf '%s' "$PREFIX"` with `PREFIX='\n'` writes the two characters `\`+`n`
  instead of a newline (wants `printf '%b'`). Triggered whenever the message's
  last line is NOT trailer-shaped — e.g. `git commit --fixup` subjects.
- **Observed damage (2026-12-09):** fixup subject became
  `fixup! docs: … \nAgent-Tool: opencode …`, which broke
  `rebase --autosquash` target matching (fixup rode along unsquashed).
- AGENTS.md forbids agents from editing the hook — owner change.

## 3. Wire the sk-askpass env into the T3 service environment

- T3/desktop-spawned opencode sessions inherit GNOME's seahorse
  `SSH_ASKPASS`, not the HM session variables from
  `nix-config/modules/shell/shell-ssh-sk.nix` → commit signing fails with
  `agent refused operation`, and SSH push auth gets a wrong "passphrase".
- Per-command workaround (documented in `controller-workflow` skill):
  `export SSH_ASKPASS=$HOME/.nix-profile/bin/ssh-sk-askpass
  SSH_ASKPASS_REQUIRE=force
  SSH_SK_PIN_FILE=$HOME/.config/sops-nix/secrets/ssh_sk_pin`.
- Proper fix: set those three vars in the ai-t3code service unit env
  (`nix-config/modules/ai/ai-t3code/`) so every spawned agent session signs
  and pushes cleanly.

## 4. Fresh worktrees silently skip ALL git hooks

- `.husky/_` is generated (by `yarn install`) and self-ignored; new agent
  worktrees lack it, and `core.hooksPath=.husky/_` then points at a missing
  dir → git skips hooks silently, so `Agent-Tool`/`Agent-Session`/`Agent-Host`
  trailers vanish from worktree commits.
- Workaround (in `controller-workflow` skill): `cp -r
  /home/jacob/git/homelab/.husky/_ <worktree>/.husky/_`.
- Nicer: automate provisioning on worktree creation (opencode/T3 worktree
  setup step or a `post-checkout`-style bootstrap in the devshell).

## 5. `result-*` nix symlinks are not gitignored

- `nix build` leaves `result`, `result-1`, … in the repo root; only some forms
  are ignored — `result-1` showed up as untracked during the 2026-12-09 run.
  Add `result-*` to `.gitignore`.

## 6. Grafana MCP provisioning still pending (owner steps)

- Everything is landed and gated; the remaining steps are manual-only:
  `docs/grafana-mcp.md` §4 — create the `agents-mcp` Viewer service account +
  token in the Grafana UI, sops-encrypt into
  `nix-config/modules/ai/mcp-grafana/secrets/nixos.yaml` (owner-only; agents
  never run sops), then `home-manager switch`. Verify per §5 (`user_info`
  reports the Viewer service account).
- Deferred by owner on 2026-12-09 to "after the PR work"; still open.

## 7. Multi-turn PR review (requester ↔ reviewer)

- `reviewing-pull-requests` skill documents one-pass review only; the planned
  extension — the requesting Controller answers findings and the SAME
  reviewer session re-checks — is explicitly "planned, NOT yet wired".
  Design it once the GitHub MCP work settles (may change how reviews are
  delivered anyway).

## 8. GitHub Actions CI/CD: deploy fleet on merge to `main`

- Owner-stated endgame (2026-12-09): merging a PR to `main` should trigger
  nix deployment, replacing manual `deploy <host>` for routine rolls.
  Undesigned; until it lands, deploys stay manual (`deploying-hosts` skill,
  owner + Controller only). Interacts with item 1 (CI needs its own GitHub
  credentials — an Actions-side key/token, not the workstation nano).
