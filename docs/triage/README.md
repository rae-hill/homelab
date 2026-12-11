# Triage — deferred follow-ups

> Parking lot for follow-up items surfaced during agent work but deliberately
> deferred (owner instruction 2026-12-10: "we can follow up once the dust
> settles on all of the github stuff"). Each item: what, why it matters, where
> it came from. Remove items from this file when they get their own branch/PR.

## 1. Reconcile GitHub push doctrine: SSH+YubiKey vs HTTPS+PAT — RESOLVED 2026-12-11

- **Owner decision (2026-12-10, re-affirmed at review round 1 on 2026-12-11):
  stay on SSH + YubiKey for push** — GitHub HTTPS/PAT auth "has never really
  worked well" for the owner. The attached nano does both commit signing
  (no-touch key) and push auth (touch-required key + 15-min ControlMaster
  warm window).
- **Conflict (historical):** branch `feat/controller-worker-pr-workflow`
  (commits `39d0282003`, `6d89e64574`) documented **HTTPS+PAT as primary**
  with SSH as break-glass in `.opencode/skills/controller-workflow/SKILL.md`
  → "GitHub auth", in AGENTS.md → Shared-repo git safety, and in the
  `docs/nano-yubikey-ssh-enrollment.md` header note. Written under the
  2026-12-09 decision, superseded before merge — and merged inside PR #12
  before the inversion shipped (see item 9's incident record).
- **Resolution (shipped on the PR #12 follow-up branch
  `agent/controller-worker-pr-flow`, 2026-12-11):** inversion done — SSH+touch
  is primary in AGENTS.md, `controller-workflow` SKILL.md, and the
  nano-yubikey header note; HTTPS+PAT demoted to an owner-authorized fallback,
  with the retired `pushing-to-main` rule restored verbatim: do not switch
  credentials (no PAT/HTTPS fallbacks without the owner). `gh` API calls
  (PR lifecycle, MCP server) keep riding their own token — that lane never
  changes the git transport. Nothing remains open here.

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

## 9. Merge actor = Controller (ask-gated) — owner decision, ruleset gap, PR #12 incident

- **Owner decision (2026-12-11, Violet): "Controller merges, ask-gated."** The
  owner HAS approved Controller-executed `gh pr merge --rebase` with the
  opencode ask-prompt as the owner gate. This CONFIRMS the merge-actor
  doctrine shipped in PR #12 (`controller-workflow` skill step 6, AGENTS.md →
  Shared-repo git safety) and supersedes `docs/agentic-cicd-plan.md`'s "the
  OWNER clicks merge" passages (amendment note at the top of that doc +
  inline notes at §5.2/§7/§11.2/§11.3/phase 1). Rationale: the ask-prompt is
  the owner gate — the same shape as the retired supervisor-push
  authorization, where the opencode ask (plus, on the SSH transport, the
  YubiKey touch) were the human gates on every publish.
- **Reviewer finding (round 1, qwen4-max, 2026-12-11):** the live `protec main`
  ruleset has **NO require-PR / required-approval / required-status rules** —
  the opencode ask-prompt is currently the ONLY gate on a merge to `main`.
  **Pending follow-up — Controller closes separately, NOT in this branch:
  ruleset hardening (require-PR at minimum).** Agent sessions never touch the
  ruleset.
- **Incident record (dogfood evidence):** PR #12
  (`agent/controller-worker-pr-flow` @ `eca766b134`) was **merged by the owner
  on 2026-12-10** (**squash**-merge commit `cf79121a96`, 21:38 UTC — single
  parent `0108ea9409`; `eca766b134` is NOT a parent of it, though its content
  landed identically per `git diff`) in the belief it was
  ready — BEFORE review-round-1 fixes had landed, and before the delegated
  review's verdict had been acted on. Nothing server-side stopped it (see the
  ruleset finding above). This follow-up branch delivers the round-1 fixes
  (B1 substantiation, B2 SSH-primary inversion, M1 plan reconciliation,
  m1–m5, n1) as additive commits on the same branch — no history rewrite. The
  accidental merge is itself dogfood evidence FOR the ask-gated
  Controller-merge decision: an ungated human click with no review state is
  exactly the failure mode the ask-prompt + ruleset combination exists to
  prevent.
- **The squash also destroyed the commit trailers (dogfood evidence for the
  never-squash rule):** all seven PR #12 commits carried their
  `Agent-Tool`/`Agent-Session`/`Agent-Host`/`Agent-Model` trailers; the
  squashed `cf79121a96` carries NONE — per-commit agent attribution on `main`
  is lost. This is the exact failure the never-squash rule (AGENTS.md →
  Shared-repo git safety; `controller-workflow` skill step 6) exists to
  prevent, now with a live specimen.
