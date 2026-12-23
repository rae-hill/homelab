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

## 10. Merge-commit method is the standard + ruleset hardened — owner decisions 2026-12-11

- **Decision A — merge method (owner, Violet, 2026-12-11, verbatim):**
  "instead of rebasing for PR merges, how about merge? So that way we
  maintain the commit history. We'll have merge commits, but that's fine."
  This SUPERSEDES "never a merge commit" everywhere (AGENTS.md publish-flow
  bullet, `controller-workflow` SKILL.md merge step + bans, plan-doc
  rebase-merge assumptions — all amended on this branch). Rationale:
  - GitHub's **rebase-and-merge regenerates commits server-side and CANNOT
    re-sign them** (docs-confirmed, about-commit-signature-verification:
    "GitHub doesn't have access to the committer's private signing keys, so
    it can't sign the commit on the user's behalf") — fundamentally
    incompatible with the `required_signatures` ruleset.
  - **Merge commits land PR commits untouched** — SHAs, SSH signatures and
    `Agent-*` trailers preserved — with GitHub signing the merge commit
    itself (`verified: true` on GitHub; observed live on the #13 merge
    `5d4ec6ce07` and the #14 merge `1a9a2097f1`).
  - `gh pr merge --merge` is fully **headless** (API lane), enabling
    owner-absent merges per the owner's "y'all can merge automatically, no
    need to wait for me".
  - **2026-12-23 corollary — the same logic applies to LOCAL rebases.** GitHub's
    rebase-and-merge was ruled out because a rewrite cannot be re-signed; a
    developer's `git rebase` is the same rewrite a few inches to the left, so
    the old "rebase active branches onto current `origin/main`" rule produced
    the exact commit class this decision rejects. Measured: unsigned replay
    drops `U`→`N`; with signing enabled the replay is re-signed under whatever
    key is configured; with this repo's config (nano key unusable from an
    agent shell) the rebase aborts mid-flight leaving a detached HEAD. The
    ruleset also never required a current base —
    `strict_required_status_checks_policy: false` (API re-read 2026-12-23).
    Incident: PRs #54–#58 all merged with zero rebases, #54, #55 and #58 on a
    measurably moved base, every commit `verified: true`. Rule + preference
    order now in AGENTS.md → Shared-repo git safety, currency bullet.
- **Decision B — ruleset hardened (owner, 2026-12-11).** Live `protec main`
  inventory: `required_signatures` ON + `pull_request` {
  `allowed_merge_methods: ["merge"]`, `required_approving_review_count: 1`,
  `require_last_push_approval: true` } + `required_linear_history` REMOVED
  (merge commits are the standard) + repo-level "Allow merge commits"
  re-enabled. Squash stays disabled at the repo level — **never-squash is now
  server-enforced**. This closes item 9's ruleset-gap follow-up.
- **Interim bypass pattern (until the reviewer-bot approval lane lands):**
  `required_approving_review_count: 1` is unsatisfiable for
  Controller-opened PRs — the author is the owner account (`rae-hill`), which
  cannot self-approve. Merges therefore ride `gh pr merge --merge --admin`
  WITH the delegated reviewer's verdict quoted in the merge-commit body
  (`--body`). Specimens: PR #13 (`5d4ec6ce07`) and PR #14 (`1a9a2097f1`) —
  both merge bodies quote the qwen4-max APPROVE verdict and the bypass
  rationale.
- **Backlog pointers:**
  - Reviewer-bot approval lane (`rae-hill-bot-reviewer` posts formal GitHub
    approvals via agent-git) — IN FLIGHT on the sibling agent-git branch;
    when it lands, the `--admin` bypass pattern retires.
  - Org migration for real collaborator roles (owner backlog) — would give
    the reviewer bot a distinct identity and unlock non-bypass approvals.
  - Local verification of GitHub-signed merge commits: they show `%G?` = E
    locally because GitHub signs merge commits with its **GPG web-flow key**
    (RSA key ID `B5690EEEBB952194`; public key at
    <https://github.com/web-flow.gpg> — verified via
    `git log --show-signature 1a9a2097f1`), NOT an SSH key. Fix = import the
    web-flow GPG public key into the local keyring; `gpg.ssh.allowedSignersFile`
    does NOT help (the `ssh_keys` published at `api.github.com/meta` are host
    keys; there is no `ssh_signing_keys` field). Owner decision needed on
    where the keyring import is managed (HM `programs.gpg` vs manual).

## 11. Permission gates under T3 full-access — audit + owner decisions 2026-12-11 (plugin built; deploy pending)

- **The audit (research triage, 2026-12-11).** Every T3 thread runs
  runtimeMode **"full-access"**; T3's OpenCode adapter injects a session rule
  `{action:"*",resource:"*",effect:"allow"}` AFTER all HM config rules
  (`repos/t3code` `provider-opencode/src/server/v2/adapter.ts` `sessionRules()`
  ~:375-393, `writeRules` ~:2841-2851/:3470-3482). opencode evaluates with
  **findLast** (vendored v2.1.4 `permission.ts` `evaluate()` :74-84 +
  `configured()` :145-150; identical minified `HU`/`Og` in deployed v2.4.1,
  extracted and executed against the live rule list). Result, proven
  empirically: under T3 the wildcard outvotes EVERYTHING — allowlist,
  catch-all asks, even the `sops`/`sudo` denies. `git push` / `gh pr merge` /
  `sops` / `sudo -i` / `rm -rf` all evaluated to ALLOW with no ask event
  emitted. Doctrine claiming "ask-prompts ARE the human gates" was fiction
  under T3 (true in plain opencode sessions only).
- **The lever (audit-verified).** The `permission.evaluate` plugin hook fires
  AFTER all rule layers (config + session + savedRules) and its returned
  `event.effect`/`event.message` are authoritative (v2.1.4 `permission.ts`
  :166-177; v2.4.1 `trigger("permission","evaluate",…)` → `{effect:Y.effect,…}`).
  The hook receives the AGGREGATE event (all per-command resources the
  tree-sitter splitter produced + the any-ask→ask effect), once per assert.
  Bonus (v2.4.1): unattended contexts turn an escalated ask into deny
  ("nobody is present") — scheduled runs fail closed.
- **Owner decisions (2026-12-11):** build **Option A** (HM-managed plugin gate,
  mode-independent, one shared opencode server covers Controller + delegates +
  scheduled tasks) **+ Option C** (doctrine truthfulness corrections:
  AGENTS.md permission-policy + publish-flow gate inventory,
  controller-workflow ask-prompt claims incl. scoping the physical-presence
  claim to the SSH transport, deploying-hosts sudo cross-ref). **Interim
  posture until deployed:** proceed as today — chat authorization is the gate.
- **Built (branch `feat/permission-gate-plugin`):** plugin
  `nix-config/modules/ai/ai-opencode/permission-gate-plugin.js` (+ node:test
  suite, devshell `permission-gate-test`, flake check `permission-gate`),
  HM deployment via `permission-gate.nix` (auto-discovered
  `~/.config/opencode/plugin/` symlink — proven present in the built
  activation tree), doctrine edits, and the runbook **`docs/permission-gates.md`**
  (4-layer stack + citations, class table, canary suite, savedRules caveat,
  troubleshooting, deployment notes). savedRules audit (read-only, 150 rows):
  no direct `git push *` saved allow, but `git -C *`, `git -c *`, `bash *`,
  `git reset *`, `git update-ref *`, `git branch *`, `git rebase *`,
  `git merge *`, `rm *`, `systemctl --user *`, `curl *`, `webfetch *`, `nix *`,
  interpreter wrappers — listed in runbook §5; NOT deleted (owner decision).
- **Deploy sequence (post-merge):** HM switch → `systemctl --user restart
  t3code` → Controller runs the runbook §6 canary suite (must-ask canary
  expects a card; `sudo true` expects deny; controls stay fluid; subagent +
  scheduled-task surfaces; log corroboration) and records results here.
- **Owner decision 2026-12-11b (verbatim):** "let's expand the permitted
  commands to make more sense. i.e. rm should be allowed in certain
  directories (like the workspace directories, or tmp). And things like git
  reset should probably be 'ask' since it could mess up another agent's git
  process." Implemented on `feat/permission-gate-plugin`: (1) `rm` resolves
  to ALLOW iff every path argument provably sits under the sanctioned
  prefixes (`/tmp`, `/var/tmp`, `~/.t3/worktrees`,
  `~/.local/share/opencode/worktree`, `~/git/homelab`) — this is the
  plugin's ONE sanctioned downgrade (mechanism choice + fail-closed parser +
  no-cwd finding + `.git`-segment exclusion: `docs/permission-gates.md` §3);
  everything unprovable stays ASK; DENY classes are never downgraded.
  (2) `git reset` asks in ANY form (`--hard`/`--soft`/`--mixed`/bare) —
  another agent's git process must not be rewound silently. The dangerous
  savedRules rows from §5's audit were pruned by the Controller separately
  (owner-approved, live DB — not part of this branch).
- **PR #20 review round 1 (2026-12-11): REQUEST_CHANGES → fixed.** The
  reviewer's ~120-case end-to-end battery (real v2.4.1 portable scanner +
  plugin; evidence `/tmp/opencode/pr20-review/`) found **70 flags**; all
  fixed on-branch, battery now at **3 annotated deviations** (runbook §3
  "Battery deviations"): E8 `git rebase` (owner-accepted residual per the
  Major-9 DO-NOT-ADD), H4 `nixos-rebuild boot` (Major-9 ADD supersedes the
  battery's allow expectation; owner may veto), K9 `rm /tmp/**/x` (glob
  fail-closed per Blocker 5 + the battery's own A11). Findings fixed:
  **(B1)** classify on NORMALIZED shell words — quotes/backslashes/ANSI-C
  decoded, assignments + env/command/builtin/exec/busybox/sh-file-form
  precommands stripped, command basename-ed, ssh hosts lowercased (raw-text
  regexes were defeated by `"sudo" -i`, `\sops`, `/usr/bin/sudo`,
  `GIT_SSH_COMMAND=x git push`, …); **(B2)** full git continuing-option set
  stripped token-wise incl. quoted `-C`/`-c` values; unknown global flag →
  fail-closed ask; **(B3/B4)** rm paths containing ANY expansion (`$`,
  backtick, braces, glob chars) → ask; **(B5)** lstat component-walk rejects
  any symlink component (kernel follows intermediate links; `..` after a
  link resolves against the TARGET's parent — the old lexical-soundness
  claim was FALSE and is deleted); TOCTOU swap-after-check documented as
  same-user-trust residual; **(B6)** sanctioned bases themselves, worktree
  umbrella dirs (depth ≥ 2 rule), and any git checkout root (`<path>/.git`
  exists — incl. worktree pointers) never auto-allow; **(M7)** `gh pr` =
  prefix-minus-read-verbs (comment/reopen/ready/lock/unlock now gate);
  **(M8)** agent-git matched by BASENAME (sh/abs-store-path spellings);
  **(M9)** added: `git branch -D`, `git checkout -B`/`git switch -C`,
  `git symbolic-ref`, `git worktree remove` (any form), `nixos-rebuild
  test|boot`; NOT added: `git rebase` (owner residual). Minors: scanner
  attribution corrected here + runbook (v2.4.1 ALWAYS uses the built-in
  portable scanner; tree-sitter is the v2.1.4 legacy path; opaque→tool-error
  fail-closed depends on the config shell-deny rules existing), adapter
  writeRules citation → ~:3547/:3652, agent-git runbook Option-C fiction
  fixed, skills carry post-deploy qualifiers, secrets regex covers
  zero-intermediate-dir form + `write` action, residual wrapper class fully
  documented. Unit suite 18 → 32 tests (incl. real-symlink + checkout-root
  fixtures); all green.
- **PR #20 review round 2 (2026-12-11, deepseek-v4.1-flash owner-authorized
  substitute): REQUEST_CHANGES → fixed.** Round 1 verified the spellings it
  was taught; round 2's fresh batteries (`/tmp/opencode/pr20-r2/`:
  battery2 = 83 cases/13 flagged, final-evidence = 33 focused/33 flagged)
  found the bypass CLASS — the normalizer absorbed what it knew and passed
  everything else through. All six blockers fixed on-branch: battery2
  **13 → 1** (the 1 = N4z, scanner-opaque unbalanced-quote → runtime
  tool-error, fail-closed ABOVE the plugin layer), final-evidence
  **33 → 0** under-gates, round-1 battery UNCHANGED at its 3 annotated
  deviations. **(F1)** full transparent-precommand family absorbed WITH
  flags (nice/nohup/timeout/setsid/stdbuf/time/coproc/ionice/chrt/taskset/
  watch, `command -p`, `exec -a`, `env -S`/`--split-string` payloads
  tokenized+SPLICED recursively), leading redirect groups skipped
  (`> /dev/null sudo`, `2>/dev/null sops`), ANSI-C decoding made bash-EXACT
  (`\xHH`/`\NNN`/`\uHHHH`/`\UHHHHHHHH`/`\cX`; unknown/NUL/surrogate →
  inexact → fail closed), backslash-newline line continuations join words
  (`su\<nl>do` ≡ sudo); belt-and-braces: an UNPROVABLE command word (`$CMD`,
  `${x:-sudo}`, `{sudo,-i}`, inexact decode, unbalanced quotes) never
  allows — whole-word scan → DENY name = deny, gated name = ask, else ask.
  DENY contract at the plugin header made TRUE (detected deny is
  undowngradable; detection covers every single-command spelling). `eval`
  is SCANNED by the portable scanner (verified — not opaque): payload word
  scan + bounded re-classification. `$S -i` → ask is the static maximum
  (scanner DROPS the `S=sudo;` assignment resource — verified; when an
  assignment DOES arrive in-event, `$NAME` resolves → deny, unit-tested).
  **(F2)** rm ANSI-C misdecoding fail-OPEN fixed: exact decoding per bash
  semantics + ANY inexact escape in a path token → ask (real-deletion
  escapes `$'/tmp/\056\056/home/jacob/.ssh'` etc. now ask; the
  exact-decode-into-repo-prefix case stays allowed per owner 2026-12-11b —
  annotated). **(F3)** aggregate-laundering fixed: the scoped-rm downgrade
  fires ONLY when EVERY resource in the event is a scoped rm —
  `rm /tmp/x && chmod -R 000 /home/…` preserves the incoming effect; the
  old test asserting the laundering replaced with the full matrix.
  **(F4)** gh global flags stripped (`-R`/`--repo` space/=/attached;
  unknown leading global flag → ask). **(F5)** git alias laundering gated:
  `-c alias.*` (all forms incl. short-attached `-calias.p=push`),
  `git config alias.*`, `--config-env`, `GIT_CONFIG_*` assignment prefixes
  → ask; bare `git p` against a pre-existing alias documented as the static
  gap (setup step is the gate). **(F6)** `deploy.sh` + `manual-release.sh`
  basenames join the deploy class (any path/sh-prefix spelling);
  remote-build-* verified (devshell store binaries, already matched).
  **(Nits)** `pkexec`/`doas` join DENY; dead `--` branch removed in the
  absorption rewrite. **(Docs honesty, F7)** runbook §4 "zero imports"
  corrected (single `node:fs` import), §3 absorption claims re-verified
  against the new code, §5 savedRules `git -c *` row updated with alias
  gating, AGENTS.md class summary refreshed + "spelling variants can't slip
  through" replaced with the precise detection-boundary statement.
  Unit suite 32 → 43 tests (19-spelling deny table, escape matrix, gh/git
  alias/deploy.sh forms, redirect prefixes, eval, laundering matrix,
  over-ask guards); all green host + nix sandbox. Annotated round-2
  deviations (batteries NOT edited; runbook §3 "Battery deviations"): N4z
  (scanner-opaque artifact), `$S -i` ask-not-deny (physics), F2
  exact-decode-into-repo allow (owner policy), `git p` (static gap) — the
  last two flagged for owner visibility. Canary §6 untouched.
- **PR #20 review round 3 (2026-12-12, R4b deepseek fallback):
  REQUEST_CHANGES → fixed.** Round-2 fixes confirmed REAL by the reviewer
  (all four batteries reproduce; F3/F4/F7/F8/F9 resolved; 22/22 controls;
  0 over-ask), but a fresh 52-case battery found 35 under-gates in
  execution-proven shapes reducing to THREE MECHANICAL SEAMS — fixed at the
  seam level, not case-by-case. New 35-case end-to-end battery (battery3,
  `/tmp/opencode/pr20-r2-run/`): **35/35 ok, under-gate=0, over-ask=0**
  **(CORRECTED IN PLACE, round 4 B5b: this "35/35" was FALSE as recorded —
  battery3 had re-encoded the reviewer's D13 expectation from deny to ask,
  so the honest round-3 result is 34/35 with D13 a deny-miss under the
  reviewer's original expectation; see the round-4 entry below. Round 4
  fixed D13 to genuinely deny and battery3, restored to the reviewer's
  expectation, now reports a real 35/35.)**;
  all four preserved batteries stable at their annotated states
  (battery-orig 3 flags WITH the `/tmp/link` fixture — dependency now
  pinned in the runbook; battery2 1 = N4z scanner-opaque artifact;
  final-evidence re-counted as 40 command rows → 2 policy-correct allows).
  **(SEAM 1 — redirect plumbing)** tokenizer now splits unquoted redirect
  operators as METACHARACTERS (bash word semantics: `hi>/x` splits; fd
  digits attach `2>&1`; `&>`/`&>>` recognized; QUOTED `">"` stays a literal
  argument via op-flags); EVERY write-redirect target — leading, trailing,
  attached, `>>`, `>|`, `2>`, `&>`, `&>>`, `<>` — must be a sink
  (/dev/null|stdout|stderr|full|tty) or pass the rm containment proof WITH
  final-symlink rejection (open() follows the link); uncontained → ask
  (`redirect-target`) on the otherwise-fluid path of ANY command
  (`cat x > ~/.bashrc` no longer rides the cat allow) and blocks the rm
  scoped-downgrade in BOTH regimes (`>/home/jacob/.bashrc rm -rf /tmp/q`
  no longer repairs a plain-mode ask). **(SEAM 2 — precommand/escape
  exactness)** COMPLETE per-precommand flag specs (long+short+`=`+attached
  - CLUSTERS `env -iS`/`-ivS`): nice --adjustment/-n/-ADJ, stdbuf
    --output/--input/-o/-i/-e, ionice --class/--classdata/-c/-n/-p, GNU time
    -f/-o, timeout -s/-k+duration, setsid/nohup/exec -a/busybox/chrt/taskset/
    watch/coproc/command -p/-v/-V + UNIVERSAL FAIL-CLOSED RULE: an out-of-spec
    flag on a recognized precommand → command word unprovable → word-scan/ask,
    never allow (`timeout --mystery sudo -i` → deny via scan). env -S
    payloads with ANY backslash fail closed (GNU env's own `\_`/`\c` grammar
    deliberately NOT implemented — ~~reviewer-endorsed~~ **CORRECTED IN
    PLACE, round 4 B5b: "reviewer-endorsed" was a FALSE attribution — the
    reviewer's expectation was DENY (their round-3 ledger marks the ask an
    UNDER-GATE); ask was a Controller-authorized interim design choice from
    the round-3 brief**; D14 `sudo\c` denies via word-scan; ~~D13
    `\_sudo` asks~~ **round 4 B5a superseded this: the separator-insensitive
    sanitized scan now recovers `\_sudo` → D13 DENIES**). ANSI-C octal is now
    BYTE-MASKED & 0xFF per bash (`\457` → 0x2F: the reviewer's
    `$'/tmp\457opencode\457bin\457sudo'` DENIES; `\456\456` → `..`; masked
    NUL `\400`/`\c@` → inexact → ask). **(SEAM 3 — expansion + injection)**
    verb-position expansion unprovable → ask for git subcommand
    (`A=push; git $A` — reviewer-PROVEN remote branch), gh sub/verb,
    nixos-rebuild/darwin-rebuild args, ssh args, systemctl args, agent-git
    sub; non-decision positions of ungated subcommands stay fluid
    (`git commit -m "$MSG"`). `git -c` switched from blocklist to ALLOWLIST
    (only user.name/user.email/commit.gpgsign/gpg.format; EVERY other key →
    ask `git-unsafe-config` — include.path, core.fsmonitor, core.pager/editor/
    sshCommand/askpass, diff.external, sequence.editor, protocol.*.allow all
    PROVEN exec/publish vectors). `git config` WRITE forms (no read flag) →
    ask `git-config-write` (G9/G10 persisted injections). gh switched to a
    READ-MAP: fluid only for known read-only sub/verb pairs; unknown
    subcommands ask (`gh m` — `gh alias set --shell zz 'sudo -i'` + `gh zz`
    was a PROVEN deny-lane, now ask at the static maximum); `gh alias
  set/delete/import/exec` ask. `npm/yarn/pnpm publish` (incl. workspace
    wrapper forms) → ask `package-publish` (enforces the deploy-class claim
    documented since round 1). `nix run .#deploy*`/`.#remote-build-*`
    (repo-local flake apps exec the gated scripts) → ask; `nix run
  nixpkgs#…` stays in the documented executor residual. Reviewer's
    false-positive ledger honored, NOT "fixed" (<<< here-strings, env -S
    'a\ b', !sudo). Docs: nine false claims re-audited sentence-by-sentence
    against the final code (§3 normalization/precommand/redirect/alias claims
    now TRUE as implemented; residual list exact; §5 savedRules updated;
    battery bookkeeping corrected: /tmp/link fixture dependency pinned,
    final-evidence = 40 rows). AGENTS.md class summary refreshed. Unit suite
    43 → 52 tests, all green host + nix sandbox. Fluidity tradeoffs flagged
    in the worker report (relative redirect targets ask; git config bare
    2-arg writes ask; gh unknown-subcommand ask). Canary §6 untouched.
- **PR #20 review round 4 (2026-12-12, R5b deepseek fresh instance):
  REQUEST_CHANGES → fixed + INTEGRITY CORRECTION.** Round-3 seams
  confirmed RESOLVED by the reviewer (redirects fully closed; precommand
  clusters closed except the env -S backslash boundary; -c allowlist and
  gh read-map 12/12 each; over-ask=0). A fresh 52-case battery found 4 new
  execution-verified under-gate classes + 1 documentation-integrity
  finding, sharing ONE anti-pattern: syntactic elements the matcher did
  not fully understand were treated as benign. Fixed at the principle
  level — the runbook + plugin header now carry the DESIGN INVARIANT:
  every syntactic element is either fully parsed and classified, or
  treated as UNPROVABLE → ask; nothing is stripped-as-inert.
  **(B1)** `nix run` ref-spelling bypass (./#deploy, ../#deploy,
  subdir#deploy, path:.#deploy, path:/abs#deploy, git+file:///abs#deploy,
  --impure/--extra-experimental-features prefix forms, `run --` — all
  reviewer-execution-verified): nix-level + run-level flags parsed against
  known sets (unknown → ask), the flake ATTR gates deploy*/remote-build*
  on ANY ref prefix, expanding attrs ask, and any non-remote ref shape
  asks (`nix-run-local-ref`); remote refs (nixpkgs#, github:, …) stay in
  the documented executor residual. **(B2)** package-runner smuggling
  (npx/corepack/bunx/pnpx absorbed as PRECOMMANDS with -c/--call string
  payloads scanned+re-classified under sh grammar; npm exec/x, yarn
  dlx/exec, pnpm dlx/exec/x, bun x re-classify the payload position;
  unknown runner flags fail closed): `npx sudo -i` DENIES (incl. the
  planted node_modules/.bin/sudo lane and `npx --package=sudo sudo -i`),
  `npx -c 'sops -d x'` DENIES, `npx npm publish` asks. **(B3)** GIT_*
  executor assignments (`GIT_SSH_COMMAND='sudo -i' git fetch` executed the
  payload on a fluid verb): name-based executor list (GIT_SSH_COMMAND/SSH/
  EXTERNAL_DIFF/PAGER/EDITOR/SEQUENCE_EDITOR/ASKPASS/EXEC_PATH/
  PROXY_COMMAND/CONFIG*, any __EDITOR/__PAGER/**VISUAL) asks even for
  plain values; PLUS the invariant rule — any assignment value that is not
  a provably plain scalar (whitespace/$/backtick/backslash/leading ~) asks
  (`unprovable-assignment`); chars literal in assignment context stay
  fluid; bare-scalar patterns (A=1 git status, LC_ALL=C) verified fluid.
  **(B4)** `git --exec-path[=DIR]` moved OUT of the safe-strip set →
  ask (`git-exec-path`) — arbitrary external-subcommand execution
  (reviewer-verified), positive tests use NON-gated trailing verbs
  (zzz/status). **(B5a)** env -S GNU-escape payloads: implemented the
  reviewer's PREFERRED option — separator-insensitive word scan (cut at
  \c, every \X → separator space) so `env -S '\_sudo -i'` (real GNU env
  executes sudo, reviewer-verified) now DENIES; sanitizer can only reveal
  words, never fabricate; over-deny direction documented (env -S '\tsudo'
  — real env errors, we deny: fail-safe). **(B5b) INTEGRITY — this repo
  records its own failures:** round-3's battery3.mjs re-encoded the
  reviewer's D13 expectation from deny to ask with the FALSE comment
  "fail-closed is reviewer-endorsed" — the ask was a CONTROLLER-AUTHORIZED
  design choice from the round-3 brief; the reviewer's ledger marked it
  UNDER-GATE. Reviewer-owned expectations are never edited. Corrected:
  runbook strikes "reviewer-endorsed", restates round 3 honestly as
  **34/35 with D13 a deny-miss-under-original-expectation**, registers the
  deviation with accurate attribution; battery3 restored to the
  reviewer's deny expectation (now genuinely passing → 35/35); AGENTS.md
  "covers every single-command spelling" scoped to "probed by FOUR review
  rounds — bounded by the documented residual set". **(B5c)** evidence
  hygiene: round 3's reviewer ledger was partly computed against a STALE
  plugin snapshot; every round-4 battery run now prints the plugin blob
  sha256 (all runs: `beae3fae9f8c…` == the committed HEAD blob, recorded
  in the worker report). **(M6)** `>(cmd)` process-substitution over-ask
  documented as the chosen fail-safe asymmetry (`<(…)` fluid, `>(…)`
  asks; proc-sub bodies arrive as separate scanner resources and are
  classified independently). **(M7)** residual list re-audited to EXACTLY
  the true set: + config redirection (`git -C`/`--git-dir` load a target
  repo's config — kept fluid by design, C5 control; every setup vector
  gated), + `nix shell/develop -c`, + arbitrary runner packages (`npx
  cowsay` ≡ any ungated command name), + scanner quote-blind `>` mangling
  (fail-closed ask); package runners/GIT** assignments/--exec-path REMOVED
  from the gaps (now gated). Results (plugin sha beae3fae…, logs in
  /tmp/opencode/pr20-r4-run/): reviewer's r4-fresh 147-case battery — all
  blocker rows gate; the 6 remaining non-"ok" lines are EXACTLY the rows
  the reviewer superseded in their own last-probes corrected ledger
  (**6/6 OK, 0 FLAG** against it); their claims verifier **31 OK, 0
  MISMATCH** (with the pinned /tmp/link fixture); their fluidity suite
  **38/38 OK**; preserved batteries stable: adversarial **3 WITH / 6
  WITHOUT** the fixture (pinned split), battery-orig **3**, battery2 **1**
  (N4z artifact), final-evidence **2** policy-correct allows, battery3
  **35/35**. Reviewer scripts run UNMODIFIED (harness restored:
  plugin-head.js = final blob, package.json copied, RAN:<name> marker
  stand-ins planted in vfx/bin — no real sudo/sops invoked). Unit suite
  52 → 58 tests, all green host + nix sandbox (2 stale round-3 assertions
  corrected: D13 ask→deny per B5a; git config write per round 3). Canary
  §6 untouched. Tradeoffs flagged in the worker report (relative redirect
  targets ask; bare git config writes ask; unknown gh subcommands ask;
  deny-direction over-reach of the -S sanitizer and >(...) asymmetry).
- **PR #20 review round 5 (2026-12-12, R6 fresh deepseek): REQUEST_CHANGES
  (blocking) → fixed within the bounded scope.** Round 4 confirmed REAL by
  the reviewer (all ten preserved batteries reproduce pinned numbers, B5
  correction verified honest, fluidity intact ~250 cases, gates green). The
  round-5 finding is a FRONTIER CLASS sharing one anti-pattern at the
  runtime boundary: state-mutating shell elements the matcher did not fully
  understand were treated as benign. Fix scope deliberately BOUNDED per the
  review: gate what is gateable, bound-and-document what is not.
  **(RC1/B1 — upstream, NOT plugin-fixable):** opencode drops declaration
  statements BEFORE permission.assert (vendored parse.ts :224-225
  `if (item.declaration) continue`; IDENTICAL minified skip verified in the
  deployed v2.4.1 binary (loop starts at byte offset 179788352/0xAB75A40 —
  round-6 M5 correction of the originally cited :381, which pointed 29
  bytes into the loop), scanner tags
  `{declaration:!0}` for declare/typeset/export/readonly/local/unset/
  unsetenv; BARE assignment statements are never emitted as commands at
  all). Execution-proven lanes: `export GIT_SSH_COMMAND='sudo -i'; git
  fetch` ran the payload; `export GIT_CONFIG_PARAMETERS='alias.p=push';
  git p origin main` landed a REAL PUSH; `PATH=/tmp/evil; git status` ran
  the planted binary. Documented as a BOUNDED RESIDUAL (runbook §3 "The
  bounded declaration-lane residual") with exact shapes, citations, the
  push proof, mitigation posture (same-user trust model, T3 transcripts
  record the export line even though the hook never sees it, owner audits,
  unattended ask→deny) and the UPSTREAM FIX PATH: a drafted — NOT posted —
  GitHub issue for anomalyco/opencode at
  `docs/permission-gates-upstream-issue-draft.md` (owner decides).
  **(RC2/A4 — plugin):** zero-token resources are no longer inert — an
  assignment-only resource setting an executor name asks; declaration
  commands (`export`/`declare`/`typeset`/`readonly`/`local`, incl. bare
  `export PATH`) classify their NAME=value args (and bare executor names)
  whenever the resource IS visible (raw-scanner regimes, v2.1.4 path, any
  future upstream fix — the plugin is ready for the fix to land).
  **(A1)** git exec-capable flags ask with ANY verb: `--template[=]` (+
  --template-* variants; hook planting execution-proven), `--upload-pack`
  (+ clone `-u`), `--receive-pack`, filter-branch filters (tree/index/env/
  msg/parent/subdirectory/commit), `rebase -x/--exec`, `bisect run`;
  `--exec-path` kept from R4; `-C`/`--git-dir` remain the documented
  config-redirection residual (C5 control). **(A2)** shell-state builtins:
  `hash -p` (command-name hijack, execution-proven) → ask (`hash -r/-l`
  benign fluid), `enable -f` (dlopen) → ask, `source FILE`/`. FILE` →
  ask (reviewer DECISION; honest asymmetry documented: `bash FILE` stays
  residual — neither parses contents), `set -a`/`set -o allexport` → ask
  (NOT declaration-tagged → visible in production → the allexport chain
  asks end-to-end). **(A3)** runner `--node-arg`/`-n` (npx/bunx/npm exec)
  carry node -e payloads → removed from the npx spec so the universal
  out-of-spec rule fires → ask/deny. **(A5)** PATH special case + full
  state-executor name list (PATH, LD_PRELOAD, LD_AUDIT, BASH_ENV, ENV,
  NODE_OPTIONS, PYTHONSTARTUP, PERL5OPT, RUBYOPT, SSH_ASKPASS,
  GIT_TEMPLATE_DIR, the GIT_* executors, __EDITOR/__PAGER/*_VISUAL) → ask
  EVEN FOR PLAIN-SCALAR VALUES; the runbook's round-4 "plain scalars stay
  fluid" safety claim is corrected everywhere (B3) — `PATH=/usr/bin:/bin`
  now asks; the r5-fresh G4 control (want allow) is an INSTRUCTED
  deviation (task text authoritative), disclosed. **(K3)** env -S payloads
  with shell operators (`;` `&` `|` `$` backtick) fail closed (word scan
  decides; `env -S 'echo x; sudo -i'` → deny, STRICTER than the reviewer's
  ask — fail-safe). **(B2)** the FALSE "sh/bash script-file form ABSORBED"
  safety claim corrected at both sites: absorption is BASENAME-ONLY
  (deploy.sh/agent-git.sh gate; script CONTENTS are never parsed —
  `bash /tmp/x.sh` with a sops body executes and is an executor-payload
  residual). **(C1)** triage round-3 bullet corrected IN PLACE (the
  "35/35" record and the "reviewer-endorsed / D13 asks" claim now carry
  explicit CORRECTED markers pointing at the round-4 entry). **(C2)**
  battery3.mjs section comment de-contradicted (D13 = reviewer's original
  deny expectation, restored round 4). **(D)** documented over-ask list
  completed in the runbook (8 directions: >(cmd) proc-sub, relative
  redirect targets, nix-run unknown flags with remote refs — the R4
  regression the reviewer noted, executor-name assignments incl. benign
  values, -S sanitizer deny-direction over-reach, git commit --template,
  git config two-arg reads, unknown gh subcommands). Unit suite 58 → 63
  tests (R5-A1 exec flags + fluidity guards, R5-A2 builtins + the B2
  asymmetry assertions, R5-A3 node-arg, R5-A4 declaration/zero-token +
  the B1 production-invisibility characterization test, R5-A5 PATH/
  executor plain-scalar asks + the R4 flip, R5-K3 operator payloads; all
  green host + sandbox). Evidence hygiene unchanged: every battery log
  prints the plugin blob sha256 == the final HEAD blob. Canary §6
  untouched. NO push (worker lane).
- **PR #20 review round 6 (2026-12-12, R7 fresh deepseek, FINAL-verdict-pass
  against the ship criterion): REQUEST_CHANGES → fixed.** Criteria 1/2/4/5
  PASSED at the round-5 blob (all sixteen preserved batteries reproduce
  pinned numbers; A-class gates 54/54; integrity corrections verified
  honest; fluidity perfect — 0 over-ask outside the 8 registered
  directions). Criterion 3 PARTIAL / criterion 6 FAIL: FOUR plugin-visible
  under-gates + one falsified bound claim — every fix one of three
  mechanical kinds already proven in this branch. **(BL1)** PUBLISH
  PLUMBING: `git send-pack`/`git http-push` joined the git-push class (all
  spellings via the global-opt stripper — reviewer-verified send-pack
  REALLY PUSHED: branch created, --force fast-forwarded a fixture remote).
  **(BL2)** `git submodule foreach <cmd>` = payload-cmd shape (identical
  to gated bisect-run/rebase-exec): payload word-scanned — deny words
  DENY (execution-proven `foreach --recursive marker.sh` RAN), else ask;
  status/update/add/sync/deinit stay fluid. **(BL3)** `trap '<payload>'
  SIG…` = deferred execution (EXIT/0/DEBUG/ERR/RETURN; DEBUG fires PER
  COMMAND, marker-verified) — the runbook's own PAYLOAD-class invariant
  covered it, `grep -c trap runbook` was 0: payload word-scanned like
  eval (deny → deny, else ask); bare `trap`/`trap -`/`trap ''` stay
  fluid. **(BL4)** `ssh -o ProxyCommand/LocalCommand/PermitLocalCommand`
  executes LOCALLY regardless of destination (marker EXECUTED on a
  github.com target) → ask in every -o spelling (separated, attached,
  quoted, key/value); scp inherits (passes ssh flags). **(M1)** HOME /
  XDG_CONFIG_HOME / XDG_CONFIG_DIRS joined the state-executor list (ask
  even for plain scalars): `HOME=/tmp/evil git p` executed a planted
  ~/.gitconfig alias (marker ALIAS-RAN; `!sudo -i` attempted real sudo) —
  these reach the SAME file GIT_CONFIG_GLOBAL does, so the "every
  alias/injection SETUP vector is gated" bound is RESTORED and re-verified
  TRUE for every plugin-visible vector; GIT_CONFIG_NOSYSTEM confirmed
  benign (only excludes system config) but stays gated by the GIT_CONFIG*
  pattern (registered over-ask); GIT_DIR/GIT_WORK_TREE remain the
  documented config-redirection residual (env twins of -C/--git-dir, C5
  control fluid by design). **(M2)** fleet lane extended: scp/rsync
  `[user@]host:path` specs match the fleet hosts (scp-fleet/rsync-fleet);
  `rsync -e/--rsh` asks REGARDLESS of host (names the remote-shell
  executor; short clusters containing -e too); expanding hosts ask.
  **(M3)** the "EXACT set" residual wording was FALSIFIED (find -exec,
  awk system(), sed s///e, make -f, docker/podman run, git svn dcommit,
  git p4 submit, yarn node, npm exec -- node -e, node -e all allow and
  were absent) → residual section rewritten as a CLASS description with
  examples, never an enumeration: "ANY command that executes another
  program or string the matcher does not parse". Decision (reviewer's
  call-or-document): `git tag -f/-d` GATED (git-tag-force-delete —
  history-mutating, branch -f/-D rationale); tag creation/annotation/
  listing/verification stay fluid, publishing rides git-push.
  **(M4)** decision: LD_LIBRARY_PATH + PYTHONPATH (+ PERL5LIB/RUBYLIB for
  consistency with PERL5OPT/RUBYOPT) ADDED to the executor list
  (fail-safe option; tiny fluidity cost — registered). **(M5)** binary
  citation TIGHTENED: the v2.4.1 declaration-skip loop STARTS at byte
  179788352 (0xAB75A40); the previously cited 179788381/0xAB75A5D pointed
  29 bytes INTO the loop — corrected in runbook + this log. **(M6)**
  EVIDENCE HYGIENE: round-5's preserved logs carried a stale INTERMEDIATE
  blob sha (beae3fae… — the worktree file pre-dating the final header
  edits, behaviorally identical; R7 re-ran everything at fabadb73… and all
  numbers reproduced, so results stood but the artifact trail did not).
  ALL battery logs regenerated against the FINAL round-6 blob; the
  sha-printing rule is absolute: every log header carries the plugin
  blob sha256 and it must equal `git cat-file blob HEAD:<plugin>`.
  Judgment calls beyond the minimum (disclosed): `gh repo clone` added to
  the gh read set (P7 — local clone, remote read; want allow), `cargo
  publish` added to package-publish (P12 CHECK row — publish is publish);
  `git remote set-url` stays FLUID (P4 CHECK — every publish VERB remains
  gated, so the URL swap cannot publish alone). Reviewer-cleared residuals
  NOT touched: git svn/p4 bridges, yarn node / node -e family, the eight
  (now twelve) registered over-ask directions. Tests: 63 → 71 (R6 blocks:
  send-pack/http-push incl. -C/-c spellings, foreach flag forms + deny
  payloads, trap EXIT/0/DEBUG/ERR/RETURN + fluid list/remove/disable,
  ProxyCommand/LocalCommand all four -o spellings + case-insensitivity +
  non-exec-option controls, scp/rsync fleet + local/non-fleet controls +
  rsync -e forms + expanding hosts, HOME/XDG/LD_LIBRARY_PATH/PYTHONPATH/
  PERL5LIB/RUBYLIB scalars + GIT_DIR/GIT_WORK_TREE fluid twins, tag
  force/delete + six benign tag forms, cargo/gh-repo-clone/request-pull/
  find-no-exec controls). Canary §6 untouched. NO push (worker lane).
- **PR #20 review round 7 (2026-12-12, R8 ship-decision pass against the
  round-6 blob): DO NOT SHIP → fixed.** Round-6 criteria 1/2/4/5 had
  PASSED; the ship-decision pass found THREE execution-proven
  plugin-visible holes + TWO regressions round 6 itself introduced — all
  UNGATED TWINS of classes already gated (parseable, in-class, NOT covered
  by the unparsed-payload residual defense). Round-7 principle (task
  text): "Every gate you have built has twin spellings; close the
  FAMILY." All fixes are family-closing rules, not instance patches.
  **(BLOCKER 1) DASHED GIT BUILTINS**: `/nix/store/…/libexec/git-core/
  git-push` REALLY PUSHED (branch created + force fast-forward on a
  fixture remote), and a full arbitrary-hook chain ran with ZERO asks:
  `ls` the store path → `git-config --global core.hooksPath /tmp/hooks` →
  fluid `git checkout -b` executes the planted hook (marker
  ARBITRARY-HOOK-EXECUTED); also `git-config --global alias.p 'push
  --force'` + fluid `git p` = forced update. Fix: ANY `git-*` command word
  (post-basename) is rewritten to its spaced equivalent and classified by
  the FULL git pipeline (tokens NOT mutated — redirect scan stays
  aligned); UNKNOWN dashed names ask fail-closed. Repo
  scripts/husky/devshell checked: ZERO direct dashed invocations → zero
  repo-fluidity cost; no git-lfs/git-flow in the repo. Known benign dashed
  forms (`git-status`, `git-log`, `git-config --get …`) stay fluid —
  equivalence in both directions for every KNOWN name.
  **(BLOCKER 2)** `git submodule--helper foreach '<cmd>'` (the plumbing
  `submodule foreach` itself calls; execution-proven `id -u` → 1000 via
  sh -c per submodule) gates in ANY form, payload word-scanned exactly
  like its `foreach` twin (deny words DENY, else ask); the dashed twin
  `git-submodule--helper` arrives via the BLOCKER-1 rewrite.
  **(BLOCKER 3) EXECUTOR-SELECTION FLAGS across the ssh family** (all
  execution-proven): `scp -S`/`sftp -S` (NAME the transport program; fake
  ssh RAN), `ssh/scp/sftp -F <configfile>` + `-o Include=` (config-file
  indirection — can carry ProxyCommand; `ssh -G` verified both are
  honored), `-o KnownHostsCommand=` (local exec), `ssh -I <pkcs11.so>`
  (dlopen — self-audit twin), `rsync -e<ATTACHED>` (the round-6 regex
  `/^-[a-zA-Z]*e[a-zA-Z]*$/` could NOT match `-e/tmp/evil` — slash
  outside the class — contradicting its own doc claim; fixed to
  `/^-[a-zA-Z]*e/` catching separated/attached/clustered `-ave` forms,
  regex+doc realigned), `rsync --rsync-path[=]` — ALL ask regardless of
  host/target, every flag spelling (separated/attached/clustered). `sftp`
  gained its own branch (exec options, -S, -F, fleet hosts, unprovable
  hosts).
  **(R1 REGRESSION, OVERTURNED)** the round-6 `gh repo clone` → read-set
  judgment call was RULED A REGRESSION: clone executes repo hooks (same
  capability class as --template) and `gh repo clone a/b -- <flags>`
  forwards its tail into git clone UNEXAMINED (captured argv proves
  --template=/--upload-pack=/-u pass through) — 6 ask→allow rows.
  "clone" removed from the gh read set; ask restored (`gh-write`);
  r7-gh-delta now reports 0 ask→allow regressions. `cargo publish` stays
  gated; `git remote set-url` stays fluid — re-verified under dashed
  `git-remote`: set-url alone cannot publish (every publish VERB gates in
  both spellings), and `set-url; git push` aggregate asks.
  **(R2 REGRESSION)** `--`-forwarded exec flags: resolved on the gh side
  by the R1 revert; git side VERIFIED already-gated — the exec-flag scan
  covers ALL tokens including post-`--` ones (tests pin `git clone --
  --upload-pack=…`, `git fetch -- --upload-pack=…` → ask).
  **(Non-blocking requested)** `trap -l`/`-p`/`--help` fluid IN CODE
  (round-6 code contradicted doc over-ask item (9)'s own claim —
  self-declared bug, fixed); `git --exec-path` bare-verb ask REGISTERED
  (over-ask direction 13).
  **(TWIN-SPELLING SELF-AUDIT — headline deliverable)** fresh
  worker-authored battery (`twin-audit.mjs`, 311 rows): EVERY gated class
  × the checklist axes (dashed builtin / internal helper / absolute store
  path / separated-attached-clustered flags / `--` forwarding /
  config-file indirection / env twins / runner absorption / case /
  quotes) + fluid controls both directions — **311/311, 0 fail**.
  Self-found holes FIXED THIS ROUND: (a) write-redirect into
  `nix-config/**/secrets/**`/`.sops.yaml` was allowed via the repo-
  checkout containment (twin of the edit/write-action secrets gate) →
  secrets targets are NEVER contained; (b) `rm` of secrets paths rode the
  same scoped allow (reviewer r7-inert invariant agrees: want=ask) →
  secrets paths make rm unscoped; (c) SPACED server plumbing (`git
  daemon`, `git receive-pack` — reviewer D-rows E1/E2) was fluid while
  the dashed twins asked → `git-server-plumbing` gates BOTH spellings;
  (d) `git interpret-trailers --trailer-command=` + `ext::` transport
  URLs join `git-exec-flag` (F3); (e) `SSH_AUTH_SOCK` (reviewer r7-fresh
  F6i HARD under-gate — a fake agent socket mediates every key operation
  and touch-gated signature), `BROWSER`, `GIT_ALLOW_PROTOCOL`,
  `GIT_PROTOCOL_FROM_USER` join the state-executor list. Judgment calls
  (disclosed): reviewer F6d/F6g "?" rows resolved to the STRICTER side
  per their own consolidated final-battery G2/G3 expectations; F6a
  `PYTHONINSPECT` NOT gated (bare `python3 x.py` is already the
  documented interpreter residual — gating the mode flag closes no
  capability; documented).
  **(Docs)** TWIN-SPELLING CHECKLIST added as a permanent runbook
  section (9 axes); the "every alias/injection SETUP vector is gated"
  bound RE-VERIFIED TRUE (dashed git-config falsified it pre-fix; closed);
  residual section explicitly CONCEDES renamed/copied/SYMLINKED
  executables (`cp git-push /tmp/mygit`, `ln -s … /tmp/gp` — reviewer
  probes C8/C9/S1/S2, fairness-note items) and `systemd-run --user
  --scope sudo -i` (F1/F2) + interpreter mode env vars (G1) — all inside
  the same-user trust bound, not plugin-visible; over-ask registry grown
  12 → 17 directions. AGENTS.md refreshed (SEVEN rounds). Fairness notes
  NOT counted by the reviewer (bash -c/python -c/find -exec/docker run/
  git svn) remain the in-class executor-string residual, untouched.
  Tests: 71 → 79. R8 evidence kit re-run UNMODIFIED (import-path-only
  copies where scripts hardcoded reviewer-dir absolutes — r7-gh-delta;
  diff disclosed): r7-final-battery **blocking-class misses 23 → 0**
  (D-class 10 → 5, all documented residuals), r7-verify **79 rows
  FLAGS=0**, r7-fresh **hard under-gates 1 → 0**, r7-inert **0 FAIL**,
  r7-fluidity50 **80/80 allow, over-ask=0**, r7-blocker C1-C7/E1-E9 all
  gated; ALL preserved batteries byte-identical to their round-6 pins
  (adversarial 3-with/6-without `/tmp/link`, battery2 1, battery3 35/35,
  claims 31/0, fluid 38/38, last-probes 6/6, …) EXCEPT two DISCLOSED
  deltas: r6-fresh1 P7 `gh repo clone` allow→ask (the INSTRUCTED R1
  overturn) and assign-probe (reviewer's r7 log ran with a MISSING r4
  fixture — `cd: … No such file or directory`; fixture restored, the
  RAN-marker proof reproduces, classification rows identical). Shed rows
  flip allow→ask per the instructed rm-secrets gate. Canary §6
  untouched. NO push (worker lane).
- **PR #20 review round 8 (2026-12-12, R9 ship-decision pass against the
  round-7 blob 47c3a84b…): DO NOT SHIP (4/6) → fixed.** Round-7 fixes
  verified real (0 FAIL across ~110 probes, all preserved batteries
  pinned, fluidity 80/80+38/38+65/65, evidence hygiene 48/48). The fresh
  113-row battery found FOUR families of plugin-visible under-gates —
  three of them per-tool enumerations of a general principle. Round-8
  principle (task text): "GENERAL RULES, NOT PER-TOOL PATCHES — implement
  the principle; the instances follow."
  **(B1) FLEET REACH IS ABOUT DESTINATIONS, NOT COMMAND WORDS**
  (execution-proven: `git fetch ssh://augustus/…` RAN git-upload-pack ON
  the host; `systemctl -H augustus restart nginx` mutated fleet service
  state; `nix store ping --store ssh://augustus` fired NIX_SSHOPTS
  ProxyCommand — while ssh/scp/rsync/sftp to the same hosts asked).
  GENERAL RULE implemented as a cross-cutting scan BEFORE the tool
  branches (`fleet-destination`): (a) fleet hosts in `ssh://`/`ssh-ng://`/
  `git+ssh://`/`sftp://` URL tokens of ANY command, any argument position,
  incl. flag-ATTACHED `--remote=`/`--store=`/`--to=` values; (b) scp-style
  `[user@]fleet:path` tokens for remote-spec tools (git,
  nix-copy-closure — strict non-empty-path form so `git grep mini:` stays
  data); (c) systemd remote tools (systemctl/journalctl/machinectl/busctl/
  hostnamectl/timedatectl/localectl/networkctl/resolvectl/systemd-analyze/
  systemd-run/coredumpctl) with `-H`/`-M`/`--host[=]`/`--machine[=]`
  fleet (separated AND attached `-Haugustus`); (d) bare fleet host args
  to nix-copy-closure --to/--from. `sshfs` joins the ssh family
  (`sshfs-fleet` — FUSE mount = full remote FS). `nix --build-hook[=]`
  names an executor → ask regardless of host (`nix-build-hook`);
  `NIX_REMOTE`/`NIX_SSHOPTS` join the executor-env list. Setup-vector
  corollary: `git remote add/set-url <fleet-URL>` asks (two-step
  set-url-then-fetch gated at setup; `git fetch <name>` with an
  already-configured remote stays the documented config-redirection
  residual). JUDGMENT (reviewer-delegated, documented): curl/wget to
  fleet hosts NOT gated — HTTP APIs are service-layer authenticated
  (Kanidm/step-ca/Technitium), unlike the ssh transport which yields
  shell/upload-pack execution.
  **(B2) EXECUTOR-ENV CANON CLOSED.** Root cause (reviewer-identified):
  the suffix pattern `(?:[A-Za-z0-9_]+_)?` required an UNDERSCORE, so
  `MANPAGER` missed while `PAGER` matched — a half-closed family, the
  exact round-7 sin. Fixed to any alphanumeric prefix; the six
  execution-proven names added (MANPAGER pty-RAN, MANOPT --pager route,
  RSYNC_RSH RAN as transport, NIX_SSHOPTS ProxyCommand fired,
  LESSOPEN/LESSCLOSE pipe-form RAN); canon swept ONCE against man environ
  - the preprocessor/pager/editor/ssh/build-tool families with same-sweep
    additions (SSH_CONFIG/SSH_CONFIG_HOME OpenSSH≥9.8 -F twins, OPENER,
    SUDO_ASKPASS, GPG_AGENT_INFO, PROMPT_COMMAND, CDPATH, SHELL,
    JAVA_HOME/GOROOT, RUSTC/_LINKER, CC/CXX/LD/FC/PC/AR/AS/NM/RANLIB/
    STRIP/OBJCOPY/OBJDUMP/READELF build canon, RSYNC_PATH, SVN_SSH,
    TCLLIBPATH, NIX_BUILD_HOOK/NIX_CONF_DIR/NIX_USER_CONF_FILES,
    npm_config__). The FULL canon table — every name ruled gate /
    benign-with-reason / residual — is recorded in the runbook (ENV-CANON)
    so round 9 audits a CLOSED list instead of hunting an open one.
    **(B3) SECRETS GET TOTAL WRITE PROTECTION.** Round-7's own headline
    claim "secrets on EVERY write surface" was FALSE — cp/mv/install/tee/
    dd/sed -i/truncate/ln -sf onto nix-config/**/secrets/** and .sops.yaml
    all ran clean (only redirects and rm asked). Replacing .sops.yaml
    changes WHO CAN DECRYPT EVERYTHING. GENERAL RULE: a generic
    path-argument scan over the WRITE-VERB CANON (cp, mv, install, tee,
    truncate, ln, unlink, shred, rmdir, patch, chmod, chown, rsync, scp,
    tar, zip, unzip, gzip/gunzip/zstd/bzip2/xz; plus `dd of=` and `sed -i`
    specifically) — ANY path argument matching the secrets globs asks
    (`secrets-write`). Globs extended to the deployed runtime material
    `~/.config/sops*` (sops-nix/secrets/**, sops/age/keys.txt), shared with
    the edit/write-ACTION gate. Documented carve-outs (the exact set, not
    "every surface"): VCS worktree ops on TRACKED files (activation rides
    the gated switch), repo-wide formatters, READ verbs (cat/grep/
    sed-without-i/dd if= — reads are the same-user residual). Read-
    direction copies (cp secrets→/tmp, tar archiving) ask fail-safe
    (registered over-ask 20).
    **(B4) THE GATE PROTECTS ITSELF.** (a) SELF-PROTECT: the same
    write-verb canon with any path argument under `~/.config/opencode/**`
    (deployed plugin file, plugin dir/symlink, opencode.json) asks —
    discover() loads every .js/.ts there, so a plain cp replaced the gate.
    (b) ACTIVATION COHERENCE: `home-manager switch|activate`, `sd-switch`,
    `hm switch` join host-rebuild (HM switch reconfigures THIS plugin — it
    was fluid while nixos-rebuild switch asked); build/generations fluid.
    (c) ENFORCEMENT-PROCESS kills: kill/pkill/killall naming
    t3code/opencode/t3 ask; expanding targets ask (kill-unprovable-target);
    other kills fluid. (d) CLAIM HONESTY: the runbook states the
    SELF-TAMPER BOUND plainly — mistake-filter for PARSED direct spellings;
    bash -c payload tampering / renamed binaries / nix-run remote refs
    stay in the conceded executor residual (same-user trust model); NO
    absolute self-protection claim. Backstops documented: /nix/store
    targets root-owned+immutable (EACCES), activation gated, plugin fires
    after ALL rule layers.
    **(Family closures from the r8 probes)**: `gh-*` dashed twins ask
    fail-closed (`gh-dashed-unknown` — gh ships no dashed subcommands;
    G1 row); `nix profile install/remove/upgrade` ask (N7 doctrine row;
    list/store-gc fluid); ANY-unit systemctl mutation verbs ask
    (`systemctl-mutation`, S5-S8 doctrine rows — restart nginx was outside
    every stated claim; read verbs fluid; t3code keeps its pinned name);
    `nix run <remote-ref>` keeps the executor residual BUT the whole-word
    DENY scan now covers attr + post-`--` argv (`nix run nixpkgs#sudo` →
    DENY — deny ≥ residual).
    **(Bookkeeping)**: round-7 commits 8e8adbcb26/d9b57905a6 LACK the
    Agent-Tool/Session/Host trailers (.husky/_ missing in the worker
    worktree — prepare-commit-msg couldn't run); NO history rewrite
    (additive-only doctrine); .husky/_ re-copied from the primary checkout,
    round-8 commits carry all four trailers; Controller quotes this gap in
    the merge body. Over-ask registry: `rm <relative>` added as direction
    18 (lived in prose only while the list claimed exhaustiveness — R9
    finding); 19 = literal fleet-URL tokens ask in ANY command (position-
    agnostic cross-cut; bare fleet WORDS in args stay fluid); 20 =
    read-direction secrets copies ask.
    **(Twin-spelling self-audit EXTENDED)**: matrix grown 9 → 12 axes
    (+FLEET, +WRITE, +PROTECT) per the task; sections 16-19 added
    (fleet-destination shapes across git/systemd/nix/sshfs + fluid
    controls; secrets write-verb canon × every glob + read/VCS/formatter
    carve-out controls; self-protect write canon + activation + kill lane;
    gh-dash/nix-profile misc). Result: **428 rows, 0 fail**.
    Tests 79 → 85. Acceptance at the final blob: r8-fixverify **0 FAIL**
    (~110 round-7 probes preserved); r8-fresh 113 rows **ok=105,
    under-gate=7** — ALL SEVEN inside the documented executor-string
    residual class (N1/N2 nix-develop/shell -c payloads, P6 nohup bash -c,
    P13 env -S escape-bound, X3 xargs, X4 find -exec, X7 docker run — the
    reviewer's own fairness list), **over-ask=1** (R9 relative-rm, now
    registry direction 18); ALL preserved batteries byte-identical to the
    round-7 pins (45 scripts incl. adversarial 3/6 split both fixture
    states, r7 kit 24/24); fluidity 38/38 + 80/80 over-ask=0. Reviewer-kit
    scripts run UNMODIFIED except import-path-only copies (r7-gh-delta
    pattern; diffs disclosed). Canary §6 untouched. NO push (worker lane).
- **PR #20 review round 9 (2026-12-12, R10 ship-decision pass WITH
  DE-MINIMIS CLAUSE against the round-8 blob 2c5bf271…): DO NOT SHIP but
  NARROW — "one focused round-10 cycle, not a rebuild" → fixed.**
  Criteria 1/2/4/5 PASSED (preserved batteries pinned, all four round-8
  general rules verifiably closed under 130+ probe rows, fluidity
  80/80+38/38+65/65 over-ask 0, hygiene clean, merge-tree clean vs
  3f76b88b0c, trailer-gap disclosure verified accurate). The de-minimis
  clause worked as designed: 8 adversarial-construction rows classified
  NON-blocking; 13 plausible-mistake rows BLOCKED in two findings —
  three of the four families being per-tool enumerations of a general
  principle. Round-9 principle (task text): "GENERAL RULES, NOT PER-TOOL
  PATCHES — implement the principle; the instances follow."
  **(B1) PROTECTED-PATH WRITE CANON SPELLING-FRAGILE — relative segment
  forms failed OPEN** (execution-context-proven plausible mistakes:
  `cp /tmp/x secrets/nixos.yaml`, `mv … secrets/`, `cp /tmp/x
  opencode.json` (cwd ~/.config/opencode), `ln -sf /tmp/evil.js
  homelab-permission-gate.js` — cp IS allowlisted and the shell tool
  tells agents to prefer workdir over cd, so this is the ORDINARY IDIOM;
  meanwhile the SAME relative target asked via rm (direction 18) and via
  redirect (direction 2) — textbook half-closed family). Fixes per
  prescription: **(a) SEGMENT-ROBUST predicates** — a path segment
  exactly equal to `secrets` matches the secrets class with ANY prefix or
  none; the BASENAMES `opencode.json`/`homelab-permission-gate.js` match
  the self-protect class anywhere; flag-ATTACHED destination values
  (`--directory=…`, `of=…`) split at the first `=` and match. **[ROUND-11
  CORRECTION: the `=`-only split was FALSE AS SHIPPED for the
  attached-short family — the round-10 loop skipped every flag token
  without `=`, so `-t<dir>`, `-e's/…/'`, `-C<dir>` were never examined
  (R12 BLOCKER-1; plugin-plant and gate-config rewrites allowed under the
  T3 wildcard). The PER-VERB VALUE-FLAG TABLE now resolves every
  value-taking flag in separated/attached/cluster/`=` spellings, pinned
  by a generated 1320-row table axis. See the round-11 amendment.]**
  Accepted
  fail-safe over-asks registered (directions 21-22); repo check: every
  `*/secrets/` dir is genuine sops material — correct-by-construction
  here. **(b) CD TRACKING** — a same-event `cd <dir>` (present in
  resources but UNUSED at round 8) now resolves subsequent relative
  write-canon targets lexically (cd/pushd accumulate; popd/bare cd/`cd -`/
  expanding cd reset to unknown); belt-and-braces with (a): segments
  catch bare-relative forms, cd resolution catches prefix-composed forms
  (`cd …/secrets && cp /tmp/f n.yaml`). Lexical only, no filesystem
  access — mirrors the rm containment discipline. **[ROUND-10
  CORRECTION — the record honors corrections on both sides: the premise
  "present in resources" is FALSE on the deployed v2.4.1 runtime, which
  pulls plain cd/pushd/popd out of the shell resources into an invisible
  "directories" channel (`Cs` set → `directories.push` → `continue`
  skips `commands.push`), so the round-9 cd tracking NEVER FIRES in
  production (E2E-proven: `cd …/secrets && cp …` wrote the file with no
  prompt). Round 10 replaces the enforcement with DIRECTION 24 — a
  relative write-canon path argument is unprovable (no cwd in the event)
  → ask — and keeps the tracking code GUARDED for the spellings where a
  cd resource does arrive (`builtin cd`, the vendored harness, future
  runtimes). See the round-10 amendment.]** **(c) FOLD-IN**:
  remote-touching git verbs (fetch/pull/clone/ls-remote/remote) with an
  unresolvable expansion in ANY argument ask (`git-unprovable-remote`) —
  `git fetch ssh://$H/x` rode the `git fetch *` allowlist rule under T3;
  extends seam-3a from the subcommand slot to URL/refspec positions.
  **(B2) NIX PROFILE GATED ONLY THE DEPRECATED ALIAS** — nix 2.34.9
  `install` is an alias for `add`, so copy-paste from the nix docs hit
  the ungated side; `rollback`/`wipe-history` (destroy restore points)
  and the ENTIRE `nix-env` lane (zero runbook occurrences) were fluid.
  Fixed: `nix profile {add,install,remove,upgrade,rollback,
  wipe-history}` asks via a flag-skipping verb scan (probe O7:
  `nix profile --profile /tmp/p add …` asks too); `nix-env` mutation
  forms ask (`nix-env-mutation`: long forms + short clusters containing
  i/e/u/r — `-iA`, `-e`, `-u`, `-r`), expanding args ask
  (`nix-env-unprovable`), QUERY forms stay fluid (-q/-qa/--query/
  --list-generations, bare nix-env). Doc closed-set claims (runbook
  family bullet + class row) corrected to the actual sets.
  **(D1) VERSION-FIDELITY NOTE added to the runbook** (criterion-3
  honesty): the vendored scanner SOURCE is v2.1.4 while the fleet runs
  v2.4.1; scanner-behavior evidence must come from the DEPLOYED binary.
  Worked example RECORDED — the record honors corrections on BOTH sides:
  the reviewer initially measured an `&&`-trailing-redirect total bypass
  on the v2.1.4 harness and WITHDREW it after proving deployed v2.4.1
  preserves the redirect target (runtime permission message + executed
  bash confirmed the write). The vendored harness STILL drops the target
  (probeN CC1 arrives as `["cd …", "echo x"]`) — CC1-shaped rows in
  harness runs are artifacts, not plugin behavior; unit tests pin the
  single-resource form (`echo x > secrets/nixos.yaml` → ask).
  **(D2) ENV CANON swept again**: the R10-named tail — NODE_PATH,
  PYTHONHOME, MAKEFILES, GOFLAGS (`-toolexec=`), GCONV_PATH (glibc iconv
  dlopen), TAR_OPTIONS (carries `--to-command`), RUSTFLAGS (`-Clinker=`)
  — all ruled GATE (cheap, fail-safe) and added to the ENV-CANON table;
  the "CLOSED list" wording softened to "closed FOR THE NAMES RULED IN
  THIS TABLE" with the honesty note recording that R10 found seven
  routes outside the round-8 table (VALUE rule is the unruled-name
  backstop).
  **(D3) named gaps closed EARLY instead of residual**: `loginctl` +
  `systemd-cgls` join the systemd remote set (now 14 tools — R10 named
  them "a doctrine gap for a future round"; this IS that round, and the
  fleet rule makes them one-line additions); `tar --to-command/
  --checkpoint-action/--use-compress-program/-I` + `zip
  --unzip-command` gate as `write-verb-exec-flag` (exec-flag axis of the
  write canon). Also closed from the reviewer's probe logs: ACTIVATION
  verbs `home-manager rollback`, `home-manager init … --switch`,
  `nixos-rebuild --rollback`, `hm rollback` join host-rebuild (log-G
  H1-H3 — rollback changes the LIVE config exactly like switch).
  **(D4)** AGENTS.md refreshed: NINE review-battery rounds; round-9 gates
  summarized (segment-robust secrets + basenames + cd tracking, nix
  profile/env full sets, activation rollback verbs, git-unprovable-
  remote, write-verb-exec-flag, 14-tool fleet set, canon tail).
  **(D5) over-ask registry 20 → 23 directions**: (21) segment-robust
  secrets matching — ANY dir literally named `secrets` asks on write
  lanes incl. top-level `<repo>/secrets/` (the round-7 nix-config-prefix
  boundary is SUPERSEDED — the single disclosed pin delta: shed row
  `rm -rf …/homelab/secrets/a.yaml` allow→ask, and the reviewer's
  expected-test-run copy shows exactly the matching instructed flip,
  84/85); (22) self-protect basenames ask anywhere (`/tmp/opencode.json`);
  (23) git remote-verb expansions ask (`git fetch origin $BRANCH`).
  Fluidity verified per the task watch-list: cp/mv/ln in NON-secrets
  repo dirs and non-opencode ~/.config dirs stay fluid (twin-audit
  SW30-32/PT42-44, probeCtrl, fluid batteries byte-identical).
  **(Twin-spelling self-audit EXTENDED again)**: 428 → 485 rows — WRITE
  axis grows relative-segment rows (SW33-50: every canon verb × relative
  secrets target, bare-dir form, `.sops.yaml` relative, tar
  --directory= attached, read-verb controls), PROTECT axis grows
  basename + cd-tracking rows (PT37-44), RUN axis grows nix-verb rows
  (X8-19: profile add/rollback/wipe-history, nix-env full mutation/query
  split), plus git-remote expansions (X20-26), loginctl/cgls fleet
  (X27-29), activation rollback + tar exec-flag forms (X30-38).
  **485/485, 0 fail.**
  Tests 85 → 92 (R9 blocks: every B1/B2 form as a regression case incl.
  cd-tracking cases and segment forms). Acceptance at the final blob:
  **r9-fresh-final (reviewer's 85-row battery) T3=1: 0 mismatches** —
  all 13 UNDER-P rows GATED, all 8 UNDER-A adversarial rows gated too
  (cheap), all 64 OK rows hold; production model: 10 ambient-config
  artifacts IDENTICAL to the reviewer's own R9FRESH2 ambient set (config-
  layer asks on non-allowlisted commands — zero plugin over-ask).
  probeJ 0 FLAG (O7 fixed); probeG H1-H16/I1-I2 all ok (judgment rows
  I5/I7/I8 ask per prescription); ALL preserved batteries byte-identical
  to round-8 pins (46/47 + adversarial-nolink; the 1 shed delta is the
  instructed direction-21 supersession). Fluidity 38/38 + 80/80 + probe
  controls, over-ask 0 outside the 23 registered directions. Bookkeeping
  verified: .husky/_ in place before committing — round-9 commits carry
  all four Agent-* trailers (round-7 commits 8e8adbcb26/d9b57905a6 remain
  trailer-gapped per the no-history-rewrite rule; Controller quotes the
  gap in the merge body). Canary §6 untouched. NO push (worker lane).
- **PR #20 review round 10 (2026-12-12, R11 ship-decision: BLOCK — one
  narrow blocker + residual-material doc items, against the round-9 blob
  ad77bbb8…): fixed.**
  The round-9 verdict PASSED on its own evidence (33/33 preserved
  batteries byte-identical, permissions.nix zero-diff vs origin/main,
  23/23 commits signed G) — and the reviewer's fresh E2E probes against
  the DEPLOYED runtime then falsified the round-9 fix's central premise.
  **(BLOCKER — the cd-inertness discovery, recorded honestly)**: round 9's
  CD TRACKING assumed a same-event `cd <dir>` arrives in the permission
  event resources. On deployed opencode v2.4.1 it does NOT: the runtime
  channel-splits plain `cd`/`pushd`/`popd`/`chdir`/`push-location`/
  `set-location` out of the shell resources into a separate "directories"
  list the permission hook never sees (`Cs` set → `directories.push` →
  `continue` skips `commands.push` — extracted from the deployed bundle by
  the reviewer and independently re-verified by the worker; event keys
  [sessionID, agent, action, resources, metadata(EMPTY), source, effect],
  NO cwd). E2E proof: `cd nix-config/secrets && cp /etc/hostname A.yaml`
  reached the hook as the bare `["cp /etc/hostname A.yaml"]` and WROTE THE
  FILE with no prompt — 9 such under-gate shapes in the reviewer's
  R10-cdhole capture. The round-9 cd-tracking code was DEAD IN PRODUCTION.
  This is the version-fidelity rule (round 9 D1) vindicating itself by
  catching its own authors: every round-9 cd evidence row was
  harness-shaped (the vendored v2.1.4 scanner delivers cd as a resource;
  the deployed runtime does not), and the deployed binary was never asked.
  **(Fix — DIRECTION 24, reviewer-prescribed, doctrine-symmetric with rm's
  direction 18)**: the event carries no cwd ⇒ a RELATIVE (or `~`-leading)
  path argument of the write canon's direct file-mutators is UNPROVABLE ⇒
  ask (`write-path-relative`): cp, mv, install, tee, truncate, ln, unlink,
  shred, rmdir, patch, chmod, chown, touch, mkdir, `dd of=`, `sed -i` file
  operands. One rule covers both captured shapes at once: bare filenames
  (`cp nixos.yaml.bak nixos.yaml`, `mv nixos.yaml nixos.yaml.bak`) and
  cd-prefixed subpaths (`cp /tmp/e.js plugin/other.js`, `mkdir -p plugin`
  — the plugin-plant chain gates AT THE WRITE STEP). Absolute args stay
  fluid; mode/owner/script positions are skipped (`chmod +x /tmp/x.sh`
  fluid); redirect operands stay with the redirect lane; flag-attached
  values split at first `=`. SCOPE NOTE: archive/transfer verbs
  (tar/zip/unzip/compressors/rsync/scp) keep protected-path + expansion
  matching but NOT the relative ask — their relative-local-arg shape is
  ambient-ask in the production model (not allowlisted). Measured cost —
  the INSTRUCTED pin deltas: r7-fluidity50 → 77/80 allow + over-ask 3
  (`cp a b`, `mv a b`, `ln -s a b`), r6-fluid → over-ask 2 (`cp a b`,
  `sed -i 's/a/b/' x`), my own R9-B1b popd row allow→ask, and the
  reviewer's expected-test-run flips (popd + 2 relative-source controls) —
  the same fail-safe price rm already pays. `sed -i` SCRIPT tokens are
  scanned as path candidates too (a relative-looking script asks —
  fail-safe, registered). **[ROUND-11 CORRECTION: this sentence
  overstated the round-10 code — the skip slot consumed the script
  UNscanned; with the value-flag table the script slot is
  protection-scanned only (R9 parity), never relative-asked, and file
  operands carry direction 24 in every spelling.]**
  **(cd-tracking disposition — KEPT GUARDED, inertness documented)**: the
  round-9 code fires only where a cd resource actually arrives — the
  `builtin cd` spelling survives the strip (reviewer-verified gated), the
  vendored harness keeps unit-test fidelity, and a future runtime that
  passes cd/cwd through gets the resolution for free. **[ROUND-11
  MINOR-3 REWORD: "survives the strip" was imprecise — the deployed R0
  rewrites `builtin cd X` to the token list ["cd","X"], which becomes a
  DIRECTORY entry, not a command resource; nothing cd-shaped survives as
  a command on v2.4.1. The guarded code serves the vendored harness,
  multi-resource events whose cd the runtime delivers as a command, and
  future runtimes.]** Enforcement for
  relative targets is direction 24, NOT cd tracking; both the plugin
  comments and the runbook cite the v2.4.1 channel split.
  **(Expansion lane — residual item 5 closed)**: a path argument of ANY
  write-canon verb carrying an unresolvable expansion ($VAR unknown in the
  event vars, ${VAR}, backtick, $()) asks (`write-path-unprovable`); a
  RESOLVABLE `$NAME`resolves through the event's vars map first, so`X=nix-config/secrets; cp /tmp/f $X/nixos.yaml` asks as the precise
  `secrets-write` name. At round 9 this rode the cp allowlist ALLOWED in
  every variant — the nearest non-cd hole (deployed shape delivers both
  resources).
  **(touch/mkdir join the write canon)** — the plant chain used `mkdir -p
  plugin`; both now carry protected-path matching AND the relative ask.
  **(Residual items 1-3 ruled)**: ENV-CANON +8 GATE rows — the R11
  execution-proven tail with PLAIN-SCALAR values (`VIMINIT` —
  `VIMINIT='!id>/tmp/pwn3' vim f` EXECUTED in real vim, reviewer
  marker-verified; `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `GEM_HOME`,
  `YARN_RC_FILENAME`, `CARGO_BUILD_RUSTFLAGS`, `CMAKE_PROJECT_INCLUDE`,
  `CTEST_PROJECT_INCLUDE`) + cheap family closures in the same edit
  (`EXINIT`, `JDK_JAVA_OPTIONS`, `GEM_PATH`,
  `CMAKE_PROJECT_INCLUDE_BEFORE`; RUSTFLAGS moved to a `*RUSTFLAGS`
  suffix group). The overstated "the VALUE rule is the backstop" claim is
  REWORDED: the VALUE rule only catches non-plain-scalar values, so an
  UNRULED name with a plain-scalar value is OPEN until a fresh battery
  rules it — the per-round fresh sweep (+ the new production-fidelity
  requirement) is the discovery mechanism. nix-env short clusters
  extended i/e/u/r → i/e/u/r/G/S (`-G` switch-generation, `-S`
  switch-profile). `nix store delete|optimise|repair|add-path|sign` +
  `nix-collect-garbage` + `nix-channel`: REGISTERED residual class,
  deliberately NOT gated — owner-maintenance verbs with no
  executor-naming flags; `--store`/remote shapes are already caught by
  the fleet-destination cross-cut.
  **(Doc corrections)**: all five falsified cd claims reworded to
  post-fix reality (runbook CD TRACKING bullet → INERT-on-deployed +
  KEPT GUARDED; `secrets-write` row; `self-protect` row; this file's
  round-9 (b) — bracketed inline correction, no history rewrite;
  AGENTS.md), the stale top-level-secrets sentence fixed (the round-7
  prefix boundary was SUPERSEDED by direction 21 segment-robust
  matching), the SELF-TAMPER BOUND now states its exact edge for
  cd-prefixed shapes (the cd never arrives, but the WRITE step arrives
  with its relative path intact ⇒ inside the bound via direction 24;
  prod-fidelity PF1-PF16 verified against captured deployed shapes), and
  harness-only `cd -P`/`cd -L`/`cd --` forms noted moot in production
  (cd never arrives). AGENTS.md: NINE → TEN review-battery rounds,
  direction-24 summary, env-canon round-10 tail.
  **(Process institutionalization — EVIDENCE PROTOCOL, standing rule)**:
  harness-shaped evidence is NECESSARY BUT NOT SUFFICIENT; every rule
  whose INPUT PATH involves runtime resource processing (what the
  deployed splitter keeps or drops, declaration stripping, redirect
  handling, resource ordering) must add PRODUCTION-FIDELITY rows — event
  shapes CAPTURED FROM THE DEPLOYED v2.4.1 binary, replayed verbatim
  under both incoming models. New `prod-fidelity.mjs` battery (run dir):
  47/47 rows, 0 fail — includes every captured R10-cdhole + plant-chain
  shape; semantics: gated rows must end ask, fluid rows must equal the
  ambient incoming (PLUGIN-NOOP discipline). Twin-spelling checklist
  grows item 13 (RUNTIME-SHAPE AXIS). classify10 confirms all 10
  r9-fresh production-model ambient asks are rule-driven config-layer
  asks — zero plugin over-ask.
  **(Twin-audit EXTENDED)**: 485 → 518 rows — D24-1..D24-33 (WRITE and
  PROTECT axes × relative + expansion + absolute-control rows per verb);
  SW47/PT32 (round-9 cd-tracking rows) made absolute — they are
  harness-only spellings now. **518/518, 0 fail.**
  Tests 92 → 98 (R10 block: deployed-shape events with the full key set,
  direction-24 per-verb rows, absolute controls, expansion lane,
  touch/mkdir, env +8, nix-env G/S). Acceptance at the final blob: R10
  kit re-run — every captured cd→write shape GATES, the plant chain
  gates at the write step, the expansion lane gates; r9-fresh-final
  T3=1: 0 mismatches (85 rows), production model: the same 10
  ambient-config artifacts as round 9 (identical, plugin-noop);
  preserved sweep: 44 byte-identical + the 2 instructed fluidity deltas
  above — every pin holds except the instructed ones; probeG 21 ok with
  the three judgment rows (I5/I7/I8) asking per prescription. EVERY
  formal log carries line 1 `# plugin sha256: <blob>` matching
  `git cat-file blob HEAD:…permission-gate-plugin.js` (the reviewer
  disclosed 2 headerless exceptions in their own kit; the worker set has
  none). Deviation-register pins unchanged (E8/H4/K9, N4z, `$S -i`, F2,`git p`, Q33, r4-fresh 6 superseded, G4, r6-fresh1 P7). Canary §6
  untouched. NO push (worker lane).
- **PR #20 review round 11 (2026-12-13, R12 ship-decision: REQUEST_CHANGES
  / BLOCK against the round-10 blob d4dd3980…): fixed — UNSPUN RECORD.**
  Direction 24 itself PASSED on the deployed runtime (the reviewer
  independently reproduced the v2.4.1 `Cs` strip from the binary; PF1-47
  production-faithful; preserved batteries byte-identical; criteria 1/2/5
  green) — **but the round-10 `protectedPathWriteCheck` REWRITE REGRESSED
  ROUND-9 COVERAGE in a spelling family no battery exercised, and added
  unregistered over-asks.** The root cause is recorded honestly: the unit
  suite had NO test for `-e'…'`, `--reference=`, `-t…`, or `chmod -x` —
  green gates survived because the refactor was merged with the family
  untested; the reviewer's fresh battery caught what the pinned suites
  could not. **(BLOCKER-1)** the round-10 loop's `if (eq <= 0) continue`
  skipped every flag token without `=`, so ATTACHED values were never
  scanned: `sed -i -e's/ask/allow/' ~/.config/opencode/opencode.json`
  (gate-config rewrite), `cp -t~/.config/opencode/plugin /tmp/e.js`
  (plugin-plant into discover()), `cp/mv/ln -t<secrets>`, `tar -C<dir>`,
  `unzip -d<dir>`, `patch -d<dir>`, `install -t<dir>` all ALLOWED under
  the T3 wildcard — and `sed -i -e'…' <plugin-symlink>` displaced the
  symlink with attacker content (reviewer disk-verified), FALSIFYING the
  self-tamper EACCES-backstop sentence (sed renames a temp file OVER the
  link; target permissions cannot stop it). **(BLOCKER-2)** the
  "first non-flag token" skip-slot misaligned for tokenless flag modes:
  `chmod -x <protected>`, `chmod -R -x ~/.config/opencode` (surface DoS),
  `chmod/chown --reference=R <protected>` ALLOWED (the FILE landed in the
  mode slot). **(BLOCKER-3)** six flag VALUES (`mkdir -m 700`, `touch
  -d/-t`, `install -m`, `truncate -s`, `cp -S`, `cp --backup=numbered`)
  were parsed as direction-24 relative paths — unregistered over-asks on
  ordinary absolute-path commands.
  **(ROOT FIX — the reviewer-prescribed general rule, round-8 precedent)**:
  a PER-VERB VALUE-FLAG TABLE (exported `VERB_VALUE_FLAGS`), built
  systematically from `--help`/man for EVERY canon verb (evidence:
  value-flag-help-sweep.txt; tree/zip/unzip not installed here —
  documented man semantics, disclosed). Every value-taking flag resolves
  in separated / attached-short / cluster-with-attached-value / `=`-joined
  spellings; values carry a KIND — w path-write (protected scan +
  expansion + direction 24), r path-read (consumed, read residual),
  v NON-path (mode/owner/date/size/suffix/enum/script — NEVER a path),
  x executor (consumed; exec gates keep their names), vi optional-attached
  (sed -i[SUFFIX] never eats the next token), vo/wo optional `=`-values,
  wv two-token (find -fprintf FILE FMT). Positional slots resolve BY SHAPE
  per verb: chmod/chown/chgrp consume slot 0 only when MODE/OWNER-shaped,
  chattr when attr-shaped, sed takes a script slot only when no -e/-f is
  present; sort/tree/find/nix-build positionals are READS (their write
  destinations are flags); mknod's NAME-only; `--` honored; unknown flags
  fail SAFE (raw protection scan incl. the rest-of-cluster candidate,
  walk stops). **(MAJOR-1)** canon gaps closed: chgrp ("the least
  defensible"), setfacl, chattr, mkfifo, mknod join the canon +
  direction 24; read-allowlisted write-destination flags gate: `sort
  -o/--output`, `tree -o`, `find -fprint/-fprint0/-fls/-fprintf` (family
  swept), `nix build -o/--out-link` + dashed `nix-build` (out-link plant
  into discover()); those flag values join direction 24 (flagRelative —
  these verbs ARE ambient-allowlisted, unlike the round-10
  archive/transfer exclusion). Seed rulings (de-minimis rule applied):
  mv of a protected-tree ANCESTOR asks (`protected-tree-move`: roots
  `~/.config/opencode`, `~/.config/sops*`, `<repo>/nix-config`, `~/.t3` +
  any path ending in the `nix-config` segment; deep unknown-depth
  umbrellas registered bound); `find … -delete` mirrors the rm
  containment discipline (`find-delete`: absolute + sanctioned +
  non-protected + non-ancestor + never a base itself); ln hardlink of a
  protected source asks (any-path-arg rule, verified); `tee -a` relative
  asks (deployed split shape); process-substitution write targets
  verified gated by the pre-existing redirect-target lane; `git
  clean/restore/stash-drop` REGISTERED residual (MINOR-2 ruling: they
  destroy UNTRACKED material only — tracked secrets are safe, in-repo
  untracked secrets material is regenerable fixtures, real key material
  lives outside the repo; gating repo-wide `git clean` would over-ask a
  common idiom); perl -pi / find -exec / xargs reconfirmed as the
  documented executor-payload residual (reviewer's own reclassification).
  **(MAJOR-2)** `POST /api/session/:id/shell` registered as a documented
  bound in the runbook (alongside `bash -c`): the reviewer proved the
  route executes with ZERO permission events on deployed v2.4.1 (hook
  never fires — not a plugin defect); realistic exposure = same-server
  authenticated callers on a localhost-bound API, who already hold
  same-user shell; workaround-first per the owner's standing decision, NO
  upstream issue; flagged material-if-ever-exposed-remotely.
  **(MINOR-1)** classic `nix-store --delete/--gc/--repair-path` joins the
  round-10 registered residual class (twin-spelling consistency with
  `nix store`); the reviewer's r11b battery carries want=ask rows the
  reviewer's OWN MINOR-1 ruling + the round-10 instruction supersede —
  the 3 MISSes are disclosed miss-by-ruling. **(MINOR-3)** the
  "`builtin cd` survives the strip" wording corrected everywhere: the
  deployed R0 rewrites it to ["cd","X"] → a DIRECTORY entry, not a
  command resource.
  **(ENV-CANON round-11 completeness sweep — 98 names, EVERY ONE RULED)**:
  +20 GATE (the `*OPTS` suffix family — MAVEN_OPTS/GRADLE_OPTS/ANT_OPTS/
  SBT_OPTS/SCALA_OPTS/LEIN_JVM_OPTS/JAVA_OPTS feed the same JVM that
  reads gated JAVA_TOOL_OPTIONS — CLASSPATH, PERL5DB, PYTHONUSERBASE,
  GNUPGHOME, BUNDLE_GEMFILE, GOMODCACHE, CARGO_HOME, NIX_CONFIG
  (build-hook twin), NIX_PATH (<nixpkgs> swap → arbitrary Nix eval),
  NIX_PROFILES, LD_ORIGIN_PATH ($ORIGIN dlopen), SED (autoconf/libtool
  executor selection), RUSTDOCFLAGS, SSH_ASKPASS_REQUIRE); the rest ruled
  BENIGN (shell/behavior knobs, data dirs, no-reader names) or RESIDUAL
  (shim managers, derived caches, trust-store/network, daemon addresses,
  the GIT_DIR-family config-redirection C5 ruling) — three new ENV-CANON
  table rows. Pin deltas: fx-lesclose NIX_PATH allow→ask; probeI K8
  ask-NAME refined (effect unchanged).
  **(The "impossible again" requirement)**: tests 98 → 108 — every
  reviewer-named spelling (BLOCKER-1 ×7 + twins, BLOCKER-2 ×5 + controls,
  BLOCKER-3 ×6 + attached variants, MAJOR-1 verbs + seeds + controls,
  find-delete containment, exec-flag extensions incl. sort
  --compress-program / install --strip-program / tar --rmt-command /
  --rsh-command / scp -D, env tail gate+benign rows) PLUS the systematic
  VALUE-FLAG-TABLE AXIS: **1320 GENERATED rows** (every verb × every
  value flag × attached/separated/`=` × protected/benign values) — a
  future refactor that skips any flag-value family fails the axis, not
  production.
  **(Acceptance at the final blob b7a42b59…)**: reviewer batteries
  reproduce to under-gated=0 — r11d 45-row production battery **0 under**
  (was 7); its 11 over-asks decompose precisely (r11d-classify): **7
  MASKED PLUGIN-NOOP** (ambient asks anyway — the six BLOCKER-3 rows are
  plugin-fluid again; perl/xargs/chmod/sed/git-status controls noop) +
  **4 instructed MAJOR-1 gates** (chgrp/chattr/mkfifo/setfacl — the
  battery's stale want=allow recorded the pre-fix gap the brief orders
  gated); r11e T3 damage **0 under** (was 11); r11c fresh-40 **0 under**
  (was 15); r11a dir24-variants **34/34** (direction 24 preserved); r11b
  38 rows with the 3 disclosed miss-by-ruling. prod-fidelity **47 → 85
  rows, 0 fail**; twin-audit **518 → 605 rows, 0 fail**; r9-fresh-final
  T3=1 85 rows 0 mismatches, production model the same 10 ambient
  artifacts; classify10 10/10 PLUGIN-NOOP; self-tamper backstop
  RE-VERIFIED against a real symlink fixture (displacement reproduced
  raw, then 13/13 displacement spellings ask — symfix-verify log).
  Pin sweep vs round 10: **108/113 byte-identical (normalized) + 5
  instructed deltas** (fx-lesclose, probeI, and the twin-audit /
  prod-fidelity / unit-tests growths) + adversarial-nolink identical +
  suite-copy flips unchanged (r8-copy 2, r9-copy 3, expected-test-run 2 —
  all annotated in the log headers). Registry sequential: directions
  **25-31** added (value-flag table; read-allowlisted write-destination
  flags; protected-tree-move; find-delete; new mutators into direction
  24; env sweep tail; exec-flag extensions) → 31 total. AGENTS.md →
  ELEVEN review-battery rounds. 122 formal logs, EVERY line 1 = the
  frozen blob sha (no headerless exceptions). Canary §6 untouched.
  NO push (worker lane).
- **PR #20 review round 12 (2026-12-13, R13 ship-decision: REQUEST_CHANGES
  / BLOCK on ONE verified plausible-mistake defect — every other part of
  the seven-part criterion PASSED): fixed — UNSPUN RECORD.**
  The round-11 cycle shipped an "enumerated exhaustively from --help"
  claim for the read-positional verbs WITHOUT A VERIFICATION METRIC, and
  the claim was false for nix. The root cause of why green gates survived
  is stated plainly: the 1320-row value-flag axis DERIVED its rows from
  `VERB_VALUE_FLAGS` itself — a table OMISSION is structurally invisible
  to a battery generated from the data it verifies — and the axis
  skipped nix/nix-build entirely. **(FINDING-1)**: `nix build --profile
  PATH` and `--output-lock-file PATH` in the SEPARATED spelling were
  absent from the table; their values landed in the unscanned
  `pos:"read"` slot while the `=`-joined forms WERE caught by the generic
  raw scan — the exact separated-vs-`=` spelling split round 10 shipped
  and round 11 claimed to have closed, surviving in the lane round 11
  called done (PARTIAL FAMILY CLOSURE; pre-existing — r9/r10/r11 all
  allow, not a round-11 regression). The reviewer verified with REAL nix
  in sandboxes: `--profile <plugin-symlink>` REPLACES the deployed gate
  symlink with attacker content (store target untouched — file
  permissions never enter the picture); `--output-lock-file` OVERWRITES
  `opencode.json` and `nix-config/secrets/*`; `nix flake lock
  --output-lock-file X` likewise; `--store`/`--eval-store` create a store
  tree at the path (lower damage). `ambient("nix build *") = allow` → the
  plugin was the ONLY gate. Two shipped claims falsified: the plugin
  comment ("whose write-destination flags are enumerated exhaustively
  from --help") and docs §3 ("as of round 11 every displacement/rewrite
  spelling asks") — both rewritten to post-fix reality.
  **(Fix — reviewer prescription, general rule)**: the nix lane tables
  are now EXHAUSTIVE from the real --help on this machine (nix 2.34.9:
  `nix build`, `nix flake lock/update`, `nix-build`; evidence log
  nix-help-sweep.txt) — `--profile`, `--output-lock-file`, `--add-root`
  join `-o/--out-link` as kind w; `--store`/`--eval-store` RULED w
  (store-tree creation at the path: junk under a protected surface;
  relative/URL specs unprovable; ZERO repo usage grep-verified; benign
  absolute specs fluid), w-scanned in the pre-scan at EVERY position;
  nix-level globals resolve through a merged lookup pre- AND
  post-subcommand; and the lane FAILS CLOSED — any unlisted flag on
  `nix build`/`nix flake lock|update`/`nix-build` asks
  `nix-unknown-flag` (unknown GLOBALS keep the classifyNix lane's pinned
  name). FLUIDITY GUARD measured, not assumed: r7-fluidity50 unchanged
  at 77/80 + exactly the 3 registered direction-24 asks; the repo
  daily-driver nix rows (`nix build .#checks.…`, `--no-link
  --print-out-paths`, `-L`/`--keep-going`/`-j`, `nix flake check
  --no-build`, `nix eval .#homeConfigurations.…`, `nix run nixpkgs#hello`,
  `nix develop . --command fmt`) all pinned fluid by a dedicated test.
  **(Companion root-cause fix — the metric)**: (a) the axis now covers
  nix + nix-build (1320 → 1540 generated rows); (b) THREE checked-in
  expectation tests break the self-reference: every WRITE-destination
  flag of every canon verb must be tabled kind w/wo/wv (data transcribed
  from the captured --help evidence, NOT from the table); every
  value-taking flag of every READ-POSITIONAL verb must be tabled (the
  FINDING-1 class; find's -exec family the sole documented
  executor-residual exception); the reviewer's b4-table-audit 27-flag
  omission list is ENCODED with damage classifications (now 25 — the
  two nix write flags and tar --volno-file/--index-file are tabled), so
  a future omission fails the suite structurally.
  **(Acceptance at blob 0801430b…)**: reviewer batteries reproduce —
  b1-blockers 36/0, b3-axis-audit 0 miss, b4 fail-safe probe 0 miss,
  b7-completeness 0 under, b8-fresh 46 rows under-gated 0 (over-ask 1 =
  the registered direction-24 row), b10-split 0 miss; b5-unlisted 1 miss
  BY RULING (its find -exec row wants ask while the reviewer's OWN
  verdict reclassifies find -exec as the documented executor-payload
  residual and r11d C2 pins allow); b6-nix-flags 2 misses BY RULING (the
  S-class --eval-store rows want allow; the duty text offers gate-as-w
  OR register — gate chosen, reasoned above). r12-probe 33/0;
  prod-fidelity 85 → 101 rows 0 fail (separated nix shapes are
  single-command resources — deployed-faithful); twin-audit 605 → 624
  rows 0 fail (VF88-VF106); symlink-fixture re-verify 13 → 16 spellings
  0 fail INCLUDING `nix build --profile <symlink>` — the §3 sentence
  returns only now that it is true against the fixture; tests 108 → 115;
  r9-fresh-final T3=1 0 mismatches, production the same 10 ambient
  artifacts; classify10 10/10 PLUGIN-NOOP; r6-fluid 48/50+2 unchanged.
  Pin sweep vs round 11: **118/122 byte-identical (normalized) + the 4
  instructed growths** (prod-fidelity, twin-audit, unit-tests, symfix).
  Registry: direction 26 extended (the nix closure) + NEW direction 32
  (fail-closed nix lane + store-spec asks) → **32 total**.
  **(R13 pin-sweep reconciliation — recorded, not rewritten)**: the
  reviewer ruled the round-11 worker REPORT's 108/113 + 5 ACCURATE and
  the round-11 CODE-COMMIT body's "103/106 + 3" STALE/WRONG (it was the
  informal pre-fix sweep, measured before the CHMOD_MODE_RE/find-delete
  fixes and final fmt over a subset). Commit messages are never
  rewritten; the correction is recorded in the deviation register and
  here. AGENTS.md → TWELVE review-battery rounds. 132 formal logs,
  EVERY line 1 = the frozen blob sha (no headerless exceptions).
  Canary §6 untouched. NO push (worker lane).
- **PR #20 review round 13 (2026-12-13, R14 ship-decision: REQUEST_CHANGES
  / BLOCK on ONE fully-diagnosed defect — every other criterion PASSED,
  incl. the round-12 FINDING-1 closure re-verified complete): fixed —
  UNSPUN RECORD.** Round 12 closed the nix write-flag FAMILY and shipped
  an "exhaustive" claim — and the claim certified PRESENCE in the table,
  never ARITY. `nix --option name value` is a TWO-argument global (real
  nix 2.34.9: "flag '--option' requires 2 argument(s)"); every walk
  consumed it as one, so the pre-subcommand walk stopped on the setting's
  VALUE, never located the subcommand, returned null, and SKIPPED THE
  ENTIRE write/classify scan. Reviewer-verified with real nix: 15/15
  gated rows flipped to allow — the deployed plugin symlink displaced via
  `--profile`, secrets + opencode.json overwritten via
  `--output-lock-file`, and beyond writes the DEPLOY GATE
  (owner/Controller-only lane, local AND remote refs), the remote-build
  lane, nix profile mutations, and even the `nix run nixpkgs#sudo` DENY
  were defeated. Pre-existing at r10/r11/r12 — the THIRD CONSECUTIVE
  partial family closure in this lane. **(The metric failure, stated
  plainly)**: the reviewer proved the shipped buggy blob and the fixed
  blob BOTH score 115/115 — the round-12 exhaustive test asserted
  `--option` was PRESENT, the axis derived its rows from the table
  itself, and NO checked-in test mentioned `--option` at all. Presence
  is not correctness: the same self-reference lesson round 12 recorded,
  one level deeper. The falsified claims: direction 32's
  "--store/--eval-store w-scanned in EVERY position" (false under a
  leading --option), the fail-closed lane's completeness wording
  (presence stated, arity not), and the plugin comment's implicit
  arity-1 assumption — all corrected; the asymmetry is now stated
  precisely (UNKNOWN globals always failed closed; a KNOWN global with
  WRONG ARITY silently desynced — fail-closed-on-unlisted is only as
  good as the consume counts).
  **(Fix)**: the reviewer-prescribed patch applied VERBATIM at all three
  walk sites (`NIX_GLOBAL_TWO_VALUE_OPTS = {"--option"}`, consumed
  2-ahead-of-1 in the outer pre-walk, the flake inner walk, and
  classifyNix). GENERALIZED per duty (not just the one flag): new table
  kind "v2" (two-argument non-path) for EVERY 2-arg flag in the captured
  helps — nix `--option/--arg/--argstr/--arg-from-file/--override-flake/
  --override-input`, classic nix-build `--arg/--argstr/--option` —
  handled in separated, `=`-attached and cluster-attached spellings;
  find's pre-existing "wv" (fprintf FILE FORMAT) consume logic verified +
  pinned. ARITY IS NOW EXPLICIT TABLE STRUCTURE: exported
  `VALUE_KIND_ARITY` maps every kind to its consume count. Real-nix
  error-oracle evidence captured (nix-arity-oracle.txt): 9 two-arg
  confirmations == EXACTLY the tabled v2/TWO sets; 7 one-arg. TWIN
  CLOSURE (own systematic sweep): `--option build-hook <path>` sets the
  same executor setting as the gated `--build-hook`/`NIX_BUILD_HOOK`/
  `NIX_CONFIG` family → gated as nix-build-hook in every position;
  benign `--option` settings (substituters/sandbox idioms) stay fluid,
  pinned.
  **(Companion metric fix — the acceptance round 12 lacked)**: three
  checked-in expectation tests with data transcribed from the real
  --help captures + real-nix oracle, NEVER from the table: the 15
  damage rows (control and --option attack must AGREE, incl. the deny
  row + named gates), all four walk-site shapes (incl. stacked --option
  and 2-arg+w-global mixes), and the ARITY ORACLE (global sets: exactly
  one 2-arg global, sets disjoint; per-verb: every help-documented 2-arg
  flag tabled with a 2-arity kind and NOTHING else claims arity 2).
  REVERSE-MUTATION PROVEN: mut1 (walk branches reverted, metadata kept)
  fails exactly the 2 behavioral tests while the oracle PASSES — the
  behavior rows are the true oracle; mut2 (TWO set emptied) fails oracle
  - both behavioral; mut3 (all v2 downgraded to v = the round-12 table
    state) fails 9 tests. All three mutation logs are in the formal set.
    **(Acceptance at blob 83b65a2f…)**: b36-consolidated 15/15 gated
    (0 flips, was 15), b38-symfix-option 0/7 miss (was 5/7), b40-walks
    0 holes / 3 source sites, b39-deploy-bypass 0/7, b28-option-reach
    0/10 plugin holes + 0/10 production-reachable + 0/10 under T3,
    b21-f1-closure 89 rows miss=1 (B15 benign-absolute --store,
    reviewer-ruled correctly fluid), b22-helptable NOT-TABLED 0 across the
    nix lane, b22b/b23 nix-build untabled options fail closed
    (conservative subset, R14-ruled), b24-symfix 37/0, b25/b42 axis 0
    real gaps, b26-fresh 98 rows under=1 (F1 miss-BY-RULING: the
    reviewer's OWN patched plugin also allows that benign row — measured
    side-by-side, f1-check log), b27 bool-prefix rows all gated, b29/b34b
    real-nix arity data captured (their "plugin-assumes" columns are
    hardcoded against the shipped blob — superseded by the checked-in
    oracle), b31 7/7 attacks gated (3 benign-control labels), b32 4/18
    "holes" = develop -c/shell -c conceded executor-payload residual (the
    verdict's own ruling (a) + b36 R1 CONCEDED control govern), b33
    deny/deploy lanes survive the prefix (sops-ish rows = read-residual
    parity, controls identical), b35 direction-32 store rows ask in EVERY
    position now, b37 bool arity 0/14. probe13 47/0. Tests 115 → 119;
    axis unchanged 1540 (v2 entries axis-exercised). prod-fidelity
    101 → 118 rows 0 fail (incl. hand-coded PF-D1: `nix --option
  substitute false run nixpkgs#sudo` DENIES in both models). twin-audit
    624 → 640 rows 0 fail (VF107-VF122). symlink fixture 16 → 19
    spellings 0 fail — the §3 sentence now fixture-true INCLUDING the
    --option displacement shapes. r9-fresh-final T3=1 0 mismatches,
    production the same 10 ambient artifacts; classify10 10/10
    PLUGIN-NOOP. FLUIDITY UNCHANGED (zero-cost fix, as the reviewer
    measured): r7-fluidity50 77/80 + the registered trio, r6-fluid
    48/50+2. Pin sweep vs round 12: **128/132 byte-identical + exactly
    the 4 instructed growths** (PF, twin, unit-tests, symfix). Registry
    stays **32 sequential** — direction 32 wording corrected + extended
    (arity + the build-hook twin); NO new direction (zero measured cost).
    Deviation register: the reviewer's OWN 8 b26 self-corrections recorded
    as ruled rows (diff --to-file READ; nix profile history fluid by
    design; --impure/--log-format known globals; rg --pre conceded
    residual; + the 4 in the b26 log) so future rounds stop rediscovering
    them. Honesty note recorded (reviewer observation): outside T3 the
    permissions.nix list asked on the pre-subcommand --option shape only
    by LUCK (1/9 damage rows ambient-reachable) — under T3's documented
    full-access wildcard the plugin was the only gate. AGENTS.md →
    THIRTEEN review-battery rounds. 162 formal logs, EVERY line 1 = the
    frozen blob sha (no headerless exceptions). Canary §6 untouched.
    NO push (worker lane).
- **PR #20 review round 14 (2026-12-13, R15 ship-decision:
  REQUEST_CHANGES / BLOCK on ONE new finding — FINDING-R13B CLOSED, the
  reviewer reproduced the entire 15-row damage table independently and
  could not break it; pins, fluidity, gates, hygiene, and all three
  round-13 corrected claims PASSED): fixed — UNSPUN RECORD.** Round 13
  shipped a LITERAL-NAME test where a FAMILY SET was required: the
  `--option build-hook` twin gate covered exactly one of the FIVE
  nix.conf settings whose value names a program the daemon executes,
  while the docs claimed the family closed and the NIX_CONFIG env twin
  already gated all five BY NAME (the executor-assignment regex is
  value-insensitive). This is the presence-vs-correctness lesson's
  THIRD occurrence — round 12 certified table PRESENCE and missed
  ARITY; round 13 tested one MEMBER and certified the FAMILY; the suite
  mentioned none of pre-build-hook/post-build-hook/diff-hook/
  plugin-files at all. **(FINDING-R14A, reviewer real-nix verified)**:
  `nix build --option post-build-hook <script>` — the post-subcommand
  shape is ambient-ALLOWLISTED ("nix build _"), so the plugin was the
  ONLY gate BY CONSTRUCTION (unlike R13B's luck-based 1/9) — allowed,
  and the hook EXECUTES AS ROOT: uid 0 from an unprivileged jacob shell
  (jacob is a nix trusted-user on all five hosts, so the daemon runs
  hooks at privilege; control without --option: the hook never fires).
  Root then wrote THROUGH the plugin symlink into the root-owned 0444
  store target (the §3 EACCES backstop is SAME-USER ONLY — falsified
  for the root class), wrote into root's 0700 home, and overwrote a
  stand-in plugin file end to end (plugin allow → root exec →
  PWNED-ROOT). NOT DE MINIMIS: root is OUTSIDE the conceded same-user
  residual — every other root route is gated (sudo/pkexec deny;
  nixos-rebuild/home-manager switch/deploy ask; --option sandbox false
  builders run unprivileged as nixbld). Pre-existing r11-r13; no prior
  round ruled on these names.
  **(Fix)**: the reviewer's measured 3-line patch applied VERBATIM —
  NIX_CONF_EXECUTOR_SETTINGS = {build-hook, pre-build-hook,
  post-build-hook, diff-hook, plugin-files} replaces the literal test
  in the existing twin gate, firing in EVERY position the twin gates
  (pre-/post-subcommand, flake-lock walk, classic nix-build, = form).
  GENERALIZED per duty: the COMPLETE real settings surface swept (nix
  2.34.9 `nix show-config`, 125 settings; evidence log): the five are
  EXACTLY the program-naming set (hook|plugin grep yields only these +
  run-diff-hook — a BOOLEAN toggle, show-config value false, that only
  enables the ADMIN-configured diff-hook — + nix-shell-_ shebang
  booleans); `builders` names HOSTS not programs and is corporately
  gated (fleet-destination, verified); policy/trust settings
  (substituters, trusted-public-keys, sandbox-paths, system-features)
  and read/data settings (secret-key-files, ssl-cert-file,
  flake-registry, access-tokens) stay registered residual per ruling
  (h). The classification is encoded in a CHECKED-IN expectation test
  derived from the real settings surface (deepEqual BOTH directions —
  complete AND no over-gate; near-miss names build-hookx/
  pre-build-hooky/my-plugin-files pinned fluid). MUTATION PROOFS
  EXTENDED per duty: removing ANY ONE of the five entries breaks the
  named tests — all five single-entry mutations logged (build-hook: 3
  fails incl. the R13 twin test; each other: exactly the family
  regression anchor + the all-FIVE test); the round-13 arity mutations
  re-run at the round-14 blob still fail exactly 2/3/9.
  **(Docs)**: §3 backstop REWRITTEN — file permissions are not a
  backstop against a root execution route; against that class the ONLY
  backstop is the gate itself (PWNED-ROOT demonstration recorded
  honestly; fixture count 21/21 incl. the hook shapes, with the
  13/13→16/16→19/19→21/21 history kept visible as the enumerated-
  spellings bound). NEW §3 THREAT-MODEL NOTE: the root-escalation class
  stated explicitly — the FIRST finding granting root, outside the
  conceded same-user adversary bound, with the standing rule that
  elevated-privilege capabilities are NEVER residual-material by the
  same-user argument. Direction 32 reworded to the five-name family
  (registry stays 32 — no new direction, zero cost). Reviewer-
  recommended registry entry added: `nix develop --profile/--redirect`
  = RESIDUAL-MATERIAL (gating closes no capability — `nix develop -c
  <write>` already allows; the PYTHONINSPECT precedent). AGENTS.md →
  FOURTEEN rounds + the root-class note.
  **(Acceptance at blob 33357104…)**: probe14 reproduction 41/41
  (15/15 attacks ask — 5 settings × 3 positions, 8/8 reviewer
  fluidity rows allow, eq forms, all-five NIX_CONFIG twins, builders
  fleet, policy fluid); reviewer batteries reproduce: fam/hook/nixcfg/
  sett/rootroute/trusted/prod/prod2/amb2/final-check clean, d1-damage
  fluid 5/5, d2-15row 44/44, d3-edges 25/25, claims3 ALL THREE
  round-13 claims TRUE (7/7 store positions, 4/4 unknown globals,
  fail-closed 3/4 with the 4th the R15-recorded out-of-scope `nix
  profile --bogus`), overask 0/20 daily-driver, writeflag-sweep 0
  ungated, fresh40 46/48 with the 2 FAILs = G3/G4 MISS-BY-RULING per
  the reviewer's own ruling (g) residual-material, arity-sweep DIFFs =
  the R15-ruled extraction artifacts. Tests 119 → 122 (family
  regression anchor + all-FIVE × five positions + settings-sweep
  classification). prod-fidelity 118 → 130 rows 0 fail; twin-audit
  640 → 652 rows 0 fail (VF123-VF134); symfix-verify 19 → 21
  spellings 0 fail; r9-fresh-final T3=1 0 mismatches, production the
  same 10 ambient artifacts; classify10 10/10 PLUGIN-NOOP. FLUIDITY
  UNCHANGED (zero cost, matching the reviewer's patched-copy
  measurement): r7-fluidity50 77/80 + the registered trio, r6-fluid
  48/50 + 2. Pin sweep vs round 13: **155/162 byte-identical
  (normalized) + 7 instructed deltas** (the 4 growths + the 3
  carry-over mutation logs' pass-count shifts; fail counts unchanged
  2/3/9). Deviation register: round-14 block records the R15 secondary
  rulings ((g) develop flags residual-material; (h) other --option
  names not findings; (f) closed-for-arity/reopened-sideways/closed-
  again) and the b24 UNTRUSTED-BASELINE note (r13v is not a trustworthy
  untouched baseline for future rounds; worker copies were retargeted
  pre-execution and never write into reviewer dirs). 191 formal logs,
  EVERY line 1 = the frozen blob sha (no headerless exceptions).
  Canary §6 untouched. NO push (worker lane).
- **PR #20 review round 15 (2026-12-13, R16 ship-decision:
  REQUEST_CHANGES / BLOCK on ONE new finding — FINDING-R14A GENUINELY
  CLOSED, the reviewer re-derived all 15 attack rows 15/15 ask, the 10
  NIX_CONFIG twins and every mutation anchor: "That fix was real";
  everything else in the seven-part criterion PASSED): fixed — UNSPUN
  RECORD.** Round 14 fixed the family SET but WIRED IT INTO TWO VERBS:
  the pair scan sat inside protectedPathWriteCheck BELOW the
  `spec === undefined` early return, so every verb WITHOUT a
  VERB_VALUE_FLAGS entry (nix-store, nix-env, nix-shell,
  nix-instantiate) exited before the gate was ever consulted. This is
  the FOURTH narrow-surface occurrence (round 12: presence not arity;
  round 13: one member certified as the family; round 14: the family
  right but the WIRING two verbs wide — the anchor tested the SET,
  never the VERBS the set was wired into). **(FINDING-R15B, reviewer
  real-nix verified)**: `nix-store --realise <drv> --option
  post-build-hook <script>` EXECUTES AS ROOT (uid 0 via the
  trusted-users daemon; the hook read /etc/shadow — 1442 bytes,
  unreadable as jacob — into a readable copy; privilege proof beyond
  same-user). `nix-store --realise` is nix's own documented BUILD verb
  (the classic twin of `nix build`), NOT owner-maintenance — yet the
  round-13 docs registered it as a "theoretically" route inside the
  owner-maintenance residual: A LIVE ROOT ROUTE SAT BEHIND THE WORD
  "theoretically," violating the standing rule the same PR added ONE
  ROUND EARLIER (root capabilities are NEVER residual-material). Under
  the CAPTURED v2.4.1 event shape with T3 incoming=allow — the mode the
  plugin exists to defend — the full three-step chain (write deriv →
  nix eval drvPath → nix-store --realise --option hook) was
  plugin-ALLOWED with ZERO prompts. Reviewer precision discipline
  emulated: they falsified their own three suspected holes before
  claiming (nix-env caught only by an unrelated profile rule = LUCK
  not coverage; nix-shell accepts the flag but the hook never fires in
  three shapes; external-builders executes as uid 1000, same-user
  only) and claimed ONLY nix-store.
  **(Fix)**: the reviewer's prototyped 3-line hoist applied and then
  GENERALIZED per duty — executorGate() extracted and run
  UNCONDITIONALLY as the FIRST statement of protectedPathWriteCheck:
  EVERY verb (tabled, spec-less, unknown/synthetic) reaches the family
  gate, and no future table entry can re-bypass it. Disclosed worker
  extensions beyond the prototype (fixdiff evidence log): (1) the
  fully-joined `--option=<setting>=<value>` form gates (split at first
  inner `=`; fail-safe — real nix rejects every `=` form); (2) a
  PAIR-ONLY scan of quoted `-c` command-string payloads (shell
  interpreters + nix develop/shell/-shell) closes `bash -c '<root
  route>'` — the root class may not hide one string level down — while
  the BROADER string-payload residual stays EXACTLY as conceded (deny
  words inside payloads — `bash -c 'sudo -i'`, the claims C5a pin:
  password-gated, NOT a root route — gated words, expansions,
  script-FILE contents all preserved; zero fluidity-pin movement).
  PLACEMENT AUDIT (duty 2): every early return in the classify
  pipeline enumerated × every cross-cutting gate (hook family, fleet,
  env canon, redirect, deny-word) — matrix logged; a STRUCTURAL
  checked-in test pins that a synthetic verb carrying ANY cross-cutting
  gate's trigger MUST hit it, so no gate can ever again sit silently
  below an early return. MUTATION PROOFS: reverting the hoist breaks
  EXACTLY the 5 wiring tests (root-route, nix-env pin, classic-bin
  family, structural, three-step chain) while the payload-scan test
  passes (independent call site); reverting the joined-`=` split
  breaks exactly 2; the five per-entry family mutations break
  6/5/9/6/6 named tests; the round-13 arity mutations re-run at the
  round-15 blob still fail exactly 2/3/9. ROOT-ROUTE SWEEP CLOSED
  (duty 3): the reviewer's redundancy battery reproduces 11/11
  spellings ask, ALLOWED routes remaining = 0, kill chain gates at
  step 3; their 20-row nix-store battery 0 missed; nix-env coverage
  PINNED by gate NAME (`nix-env --option <hook> … -q` asks as
  nix-build-hook — independent of the profile-mutation rule, was
  LUCK); nix-shell never-fires confirmed by the reviewer behaviorally,
  gated anyway for defence-in-depth; external-builders documented as
  the uid-1000 same-user residual (daemon route refuses: experimental
  disabled). NO root route remains classified as residual.
  **(Docs)**: the round-13 nix-store residual registration REWRITTEN —
  the falsified "theoretically"/owner-maintenance caveat replaced; the
  residual scoped EXACTLY to the NON-EXECUTOR store operations
  (--delete/--gc/--optimise/--repair-path/--add/-qR/--verify + the
  modern `nix store` twins, nix-collect-garbage, nix-channel); the
  standing-rule contradiction recorded honestly (§3 THREAT-MODEL NOTE
  round-15 postscript: one round after the rule was written, the same
  PR violated it — closure is now structural, not enumerative). §3
  backstop fixture count 21/21 → 23/23 (the nix-store displacement
  shapes; the 13/13→16/16→19/19→21/21→23/23 history kept visible as
  the enumerated-spellings bound). Deviation register round-15 block
  INCLUDES the reviewer's own disclosure (35 R16 logs lack blob-sha
  headers: 30 shell probes never importing the plugin + 5 fix-B logs —
  ruled disclosed, reviewer-side; OUR logs keep zero exceptions: all
  209 R15 logs carry the frozen blob sha on line 1). Registry stays 32
  (0/17 over-ask reproduced; zero measured cost). AGENTS.md → FIFTEEN
  rounds + the wiring-closure canon text.
  **(Acceptance at blob 5ff6a643… — RE-FROZEN once, disclosed: the
  first 209 logs were frozen at c1e1744c…, but the repo dprint gate
  required a one-line cosmetic wrap in the payload-scan branch (else-if
  braces — functionally identical, suite 131/131 unchanged); ALL logs
  were regenerated at the canonical blob BEFORE any push. The worker's
  first two "formatting rc=0" readings were pipe-masked (`$?` after
  `tail`) — caught on clean re-run, recorded honestly)**: probe15 64/64 (the reviewer's
  25-row root-route shapes, nix-env pins, structural rows, three-step
  chain under the captured T3 shape, 0/17 over-ask rows, de-minimis
  rulings, round-14 regressions); payload-probe 26/26; placement-audit
  25/25. Reviewer reproductions: their captured 122-suite passes
  122/122 against the new blob (BOTH of their copies), redundancy
  11/11, nixstore 20/20 + nix-env lane, r15repro symfix 21/21,
  d2-r14a NIX_CONFIG twins 10/10, fresh flags=0, prodshape PROD/T3
  leaks 0/0, execd/deminimis/complete/extb per ruling. Tests 122 →
  131 (8 R15 blocks + 1 root-sweep block). prod-fidelity 130 → 142
  rows 0 fail; twin-audit 652 → 668 rows 0 fail (VF135-VF150);
  symfix-verify 21 → 23 spellings 0 fail; r9-fresh-final T3 85 rows 0
  mismatches, production the same 10 ambient artifacts; classify10
  10/10 PLUGIN-NOOP. FLUIDITY UNCHANGED (zero cost, matching the
  reviewer's prototype measurement): r7-fluidity50 77/80 + the
  registered trio, r6-fluid 48/50 + 2, overask 0/20, claims C5a
  preserved. Pin sweep vs round 14: **176/182 byte-identical
  (normalized) + 6 instructed deltas** (the 4 growths + d3-edges E22
  — its want-column hardcodes the FALSIFIED round-13 residual caveat —
  - fresh40's observe rows recording the closure; f1-check retired).
    Five gates green re-verified; permissions JSON identical to BOTH
    baselines; INERT (no live plugin dir). 209 formal logs, EVERY line
    1 = the frozen blob sha (no headerless exceptions — the reviewer's
    own header disclosure does NOT relax our standard). Canary §6
    untouched. NO push (worker lane).
- **PR #20 review round 16 (2026-12-13, R17 ship-decision:
  REQUEST_CHANGES / BLOCK on ONE new execution-proven defect —
  FINDING-R15B CLOSED, the reviewer re-proved the root route live on
  real nix and confirmed it now asks with `--option sandbox false`
  still fluid, verified executorGate unconditional-first at :2445,
  re-derived the E-slot×gate matrix 160/160 independently, and
  reproduced the mutation table EXACTLY 5/2/6/5/9/6/6/3/2/9 — even
  disclosing and correcting their own coarser-mutator error; criteria
  1/2/4/5/7 ALL PASS incl. the table audit — real nix does NOT
  prefix-abbreviate setting names, so the 5-name set is TOTAL for the
  argv surface — and the re-freeze ruled "disclosed, honest, no
  evasion"): fixed — UNSPUN RECORD.** The five-name executor family was
  gated on the --option/NIX_CONFIG ARGV CHANNEL ONLY — CHANNEL-SHAPED,
  not CAPABILITY-SHAPED. This is the FIFTH narrow-surface occurrence,
  and it falsified BOTH absolute claims round 15 added one round
  earlier ("the root-route sweep is CLOSED with zero allowed routes";
  "NO root route remains classified as residual") — the sweep
  enumerated every SPELLING of the flag and never asked what other
  INPUTS the privileged program reads. **(FINDING-R16A, reviewer
  LIVE-PROVEN)**: nix also reads the USER conf —
  `$XDG_CONFIG_HOME/nix/nix.conf`, default `~/.config/nix/nix.conf` —
  and FORWARDS it to the daemon (the system conf is NOT forwarded: man
  nix.conf; the reviewer verified the NIX_CONF_DIR lane does not
  fire). A `post-build-hook` planted in that file runs AS ROOT on ANY
  ordinary `nix build` — zero --option tokens: uid=0, /etc/shadow
  readable, fresh derivation, default sandbox; control without the
  hook clean. BOTH steps were plugin-ALLOWED _AND_ AMBIENT-ALLOWED
  (cp/mkdir allowlisted, `"nix build *"` allowlisted, edit/write
  allowRepoEdit `edit *` with only the secrets branch checking) —
  production exposed, not T3-only. The INVERTED ASYMMETRY hid it:
  tilde asked (write-path-relative), expansion asked (unprovable), the
  FULLY-PROVABLE ABSOLUTE spelling ALLOWED; PROTECTED_TREE_ROOTS
  lacked ~/.config/nix; docs coverage was ZERO (`grep -c "config/nix"
  docs/permission-gates.md` → 0). Under the PR's own standing rule
  (root NEVER residual) this was not a de-minimis call; the reviewer
  rejected both counter-arguments before ruling (bashrc-residual =
  same-user not root; daemon-trust = the R14A reasoning the PR already
  rejected).
  **(Fix — the reviewer-prescribed minimal shape, mirrored on the
  opencode.json precedent)**: gate the FILE, not just the argv token —
  `nix-conf-write`: basename `nix.conf` ANYWHERE (direction-22-style
  fail-safe; covers every XDG root) + the `.config/nix` tree pattern
  (directory-shaped args, any home), wired into pathArgProtectionName
  (every write-canon slot + redirect targets), PLUS the edit/write-
  ACTION twin, PLUS the same file rule inside the round-15 `-c`
  payload scan — which is what makes the file-level fix close the
  payload-wrapped planting AUTOMATICALLY (the reviewer's argument for
  file-level over payload-widening; the broader string residual stays
  exactly as conceded — bashrc/gitconfig/systemd-user/read payloads
  preserved, C5a pin untouched). DESIGN CHOICE recorded: basename+
  pattern predicate over adding ~/.config/nix to PROTECTED_TREE_ROOTS
  (tree-roots serve the mv-ANCESTOR lane, not the write predicate).
  GATE THE PLANTING, NOT THE TRIGGER: G4 `nix build .#x` STAYS ALLOW
  by design. G-battery reproduced: G1 (absolute cp) + G2 (edit/write)
  now ask, G3 (tilde) still asks, G4 stays allow.
  **(Capability-shaped sweep, duty 2 — so "no root route remains" is
  FINALLY enumerated, not argv-shaped)**: every nix conf lane ruled —
  user conf GATED (this fix); system conf /etc/nix/nix.conf root-owned
  EACCES (touch-probe evidence) AND not daemon-forwarded (man);
  NIX_USER_CONF_FILES/NIX_CONF_DIR/XDG_CONFIG_HOME/NIX_CONFIG env
  lanes already env-canon gated (pinned); flake-registry =
  resolution-swap same-user residual. Every OTHER privileged-config
  candidate on the host ruled with evidence: sudoers/polkit/pam/ssh/
  cron/etc-nix root-owned or read-only-fs (touch probes; /etc/
  systemd/system is a symlink into the RO store); user systemd units/
  crontab/gitconfig/bashrc/ssh-config same-user (NOT privilege); no
  docker.sock; the rootful podman.sock (rootless=false, jacob ∈ podman)
  and wheel+password-sudo recorded as STATIC OWNER-GRANTED capabilities
  — group memberships, not plantable config files, ambient-ask outside
  T3 (podman is not allowlisted). DOCTRINE adopted (reviewer quote):
  channel-shaped sweeps certify a spelling; capability-shaped sweeps
  certify the effect.
  **(R16B — MINOR, doc-only per the ruling)**: edit/write on
  ~/.config/opencode/plugin/*.js + opencode.json allows (the edit
  branch gates only isSecretsPath pre-fix; nix.conf joins it now).
  Ruled inside the CONCEDED same-user SELF-TAMPER BOUND (mistake-
  filter, not a control) — ONE SENTENCE added to the bound's vector
  list naming the structured edit/write lane, with the distinction
  recorded: the nix.conf twin IS code because root-class; the
  plugin-dir twin stays doc because same-user-class. Behavior pinned
  by test so the boundary cannot drift silently.
  **(Acceptance at blob 4bb5bbec…)**: tests 131 → 136 (asymmetry
  table incl. dd of=/tee/sed -i/ln -sf/redirect twins, XDG variants,
  bare-relative cd idiom, G1-G4, env-channel pins, payload closure +
  preserved-residual pins, benign controls — other ~/.config trees,
  nixpkgs near-misses, READS — and the R16B doc-only boundary pin);
  probe16 48/48; LIVE-ROOT methodology reproduced SANDBOXED
  (XDG_CONFIG_HOME under /tmp/opencode, benign id-hook: uid=0(root)
  fires, control never fires, real ~/.config/nix never created, no
  sudo, zero real-system writes). Reviewer batteries reproduce:
  FINDING battery — the only OPEN rows are the step-2 TRIGGERS (the
  prescribed design); precise asymmetry table 12/12 ask; spellings
  19/20 (the 1 allow = the single-resource PIPE artifact — parse.ts
  splits pipelines into per-segment resources; the segmented shape
  asks; same pre-existing artifact class as secrets); falsify —
  payload plantings closed, bashrc/gitconfig/systemd/shadow-read
  payloads preserved; rootroute-sweep 39 rows 1 FLAG = want-column
  artifact (non-fleet `ssh-ng://x` — their own section F registers the
  identical shape allow); rootroute-independent's 2 FAILs = the
  reviewer's OWN disclosed wrong expectations; placement-rederive
  160/160; legacy rv15 batteries all stable (redundancy 0 allowed
  routes, nixstore 20/20, suites 122/122 ×2). prod-fidelity 142 →
  154 rows 0 fail (incl. captured edit/write ACTION events);
  twin-audit 668 → 682 rows 0 fail (VF151-VF164); symfix stays 23.
  MUTATION PROOFS: emptying the basename set / the tree pattern / the
  edit twin / the payload rule each breaks EXACTLY the named R16 test
  (1 fail each); all ten carried mutations rebuilt at the new blob
  (hoist 5, eqform 2, entries 6/5/9/6/6, arity 2/3/10 — mut13c 9→10
  INSTRUCTED: the coarse v2→v replaceAll also degrades install's
  table entry and the new install row is arity-sensitive). FLUIDITY
  pins ALL byte-identical (77/80+3, 48/50+2, overask 0/20, C5a
  preserved) — zero measured cost. Pin sweep vs round 15:
  **194/197 byte-identical (normalized) + exactly the 3 instructed
  growths**. Registry: direction 33 added (nix-conf-write with its
  registered fail-safe cost — /tmp/nix.conf asks), sequential +
  honest; docs coverage of "config/nix" goes 0 → class-table row +
  direction 33 + §3 postscripts + residual-registry scoping; the
  round-15 absolutes are REWRITTEN in place as scoped claims with the
  falsification recorded (channel-vs-capability framing in the
  THREAT-MODEL NOTE). Deviation register round-16 block carries the
  reviewer's own disclosures (two wrong expectations, coarser-mutator
  arity count, TWO gate rc errors — the same pipe-masked-`$?` trap
  this cycle hit and disclosed in round 15; their precision discipline
  recorded as the standard). Five gates green WITH REAL RC (never
  pipe-masked; the round-15 lesson applied — formatting caught the
  test-file reflow BEFORE the freeze this time, no plugin re-freeze
  needed; a first LONG variant of the AGENTS.md canon insertion
  triggered the KNOWN dprint markdown-mangling on the adjacent
  paragraph tail — caught by the formatting gate pre-commit, resolved
  by condensing the insertion so the committed prose stays clean; no
  evidence affected).
  permissions JSON identical to BOTH baselines; INERT. 239 formal
  logs, EVERY line 1 = the frozen blob sha (zero headerless).
  Canary §6 untouched. NO push (worker lane).

- **Owner directives 2026-12-14 / 2026-12-14b — publish-lane relaxation
  (branch `feat/gate-push-nondefault-allow`, worker lane).** **Directive
  2026-12-14 (verbatim):** "In general, pushes should be allowed, but only
  to non-default (non-main) branches." **Directive 2026-12-14b:** three
  additional ask classes become FLUID for their zero-bypass shapes —
  `gh pr merge` with `--merge` present and no `--admin`/`--squash`/`--rebase`
  (any other merge shape asks), `agent-git approve <pr>` (narrow write shape
  only; `agent-git push` keeps the refspec rule, `commit`/`doctor` unchanged),
  and the two push lanes above. A **RESERVED-HUMAN list** is documented as its
  own runbook section (`docs/permission-gates.md` §6b) and pinned by test —
  those classes NEVER auto-allow. **Rationale (recorded):** `main` is
  ruleset-protected (required_signatures + required approval + PR-only
  landing) so a refspec-scoped non-default branch push can neither land on
  main nor rewrite it; branch pushes are the routine multi-agent lane; the
  GitHub ruleset is the real server-side gate for merges, so the local card
  was redundant for the path that cannot bypass it; and `agent-git approve`
  separation of duties is IDENTITY-level (write bot `rae-hill-bot` vs
  reviewer bot `rae-hill-bot-reviewer`, separate SA / vault item / PAT),
  not card-level. **Mechanism:** the push/publish lane gained a PROOF
  parser — fluid ONLY when every refspec's destination is provably a
  non-default branch and every flag is in a benign allowlist; everything
  else fails closed to the SAME class names (`git-push`,
  `agent-git-publish`, `gh-pr-write`). Ask→allow resolution for the plain
  model rides a SECOND sanctioned downgrade in `gatePermissionEvent` with
  the rm-downgrade's no-laundering discipline (EVERY resource in the event
  must qualify; deny is never downgraded). **Instructed pin flips** (the
  owner directive is the instruction): `git-push: positives` row
  `git push -u origin feat/x`; `M8` rows `agent-git push -u origin feat/x`,
  `agent-git approve 42`, `agent-git approve 42 --body x`,
  `scripts/agent-git.sh push origin x`, `./scripts/agent-git.sh approve 7`,
  `bash scripts/agent-git.sh push origin x`,
  `/nix/store/…/scripts/agent-git.sh approve 3`; `M7` row
  `gh pr merge --merge`. Four PRECEDENCE pins were re-pointed at still-gated
  twins (`git push origin y` → `origin main`; `agent-git push origin x` →
  bare; `npx git push origin x` → `origin main`; `timeout 5 git push origin
  x` → `origin main`; `classifyShell("git push -u origin feat/x")` →
  `origin main`) because they encode rm/precommand/aggregate precedence, not
  push destinations — their invariants are unchanged.
  **Canary-suite result (2026-12-14, all FOUR core checks PASSED):**
  plugin-load logged, fluid controls card-free, `sudo` instant DENY, bare
  `git push --dry-run` CARDED and owner-approved. §6 gains the fluid control
  row `git push --dry-run origin HEAD:refs/heads/canary-scratch` (must be
  card-free) and the §6 must-ask canary is UNCHANGED (bare, no refspec).
  Evidence: 99-row matrix × both models (t3 wildcard + plain ask),
  31 allow / 68 ask, plus a laundering pin and a RESERVED-HUMAN pin; full
  suite 141/141. permissions JSON identical (plugin-only change). NO push
  (worker lane).
- **Round-2/3 fix cycle (2026-12-18) — Controller audit + flash-reviewer
  verdict on the 2026-12-14 branch.** _Round 2 (Controller audit, review of
  record after two delegated reviewers zombied):_ ONE blocking hole — the
  SEPARATED `agent-git approve --body` VALUE skipped the expansion test in
  BOTH sites, so `agent-git approve 27 --body "$(sudo -i)"` (one quoted
  token) resolved FLUID and executed the substitution when the allowed
  command ran (deny-word/arb-exec laundering through an allowed resource,
  violating "unprovable never auto-allows"). Fixed by testing the CONSUMED
  value (`--push-option`/`-o` pattern); probe sweep also caught `--body $X`
  and `` --body `id -u` ``. _Round 3 (flash reviewer, full verdict against
  head 9304327d4f):_ TWO blocking findings. **(F2, code)** dst
  namespace-prefix DWIM — real-git-proven that `git push <remote>
  heads/main` FAST-FORWARDS `refs/heads/main` (likewise `HEAD:heads/main`,
  `main:heads/main`, `feat:heads/main`), falsifying the "any dst main/master
  asks" invariant; fixed with a prefix-ANCHORED
  `/^(?:heads|tags|remotes|origin)\//` rejection so legitimate slash
  branches (`feat/x`, `fix/a/b`, `release/heads`, `feature/heads-up`) stay
  fluid. **(F1, docs)** the class table claimed "tag/other-namespace
  refspecs ask" and §6b listed tags as RESERVED-HUMAN while a BARE name
  resolving to a local tag creates it on origin — the reviewer blocked on
  the CONTRADICTION, not the behavior; docs rewritten to the precise
  REGISTERED BOUNDED RESIDUAL (additive only; zero tag-triggered workflows
  in this repo — `ci.yml`/`release.yml`/`resume-deploy*.yml` carry no
  `tags:` triggers; force and all bulk/explicit tag forms still ask; the
  ruleset does NOT cover `refs/tags/*`, disclosed). **(F3, doc nit)**
  **Deviation-register correction: the round-1 commit message says "four
  PRECEDENCE pins re-pointed"; the correct count is FIVE** — the fifth is
  the `classifyShell("git push -u origin feat/x")` re-point (named in the
  item-11 amendment). Messages are never rewritten; corrected here.
  _Reviewer-cleared, untouched:_ the 141→142 suite growth, the 99-row
  matrix and its pin flips == disclosed list, six fluidity pins unchanged,
  60+ RESERVED-HUMAN probes still asking/denying, no laundering, real-rc
  gates, and the round-2 `--body` fix. _Also cleared:_ single-string `&&`
  compounds (pre-existing registered bound — the deployed splitter delivers
  separate resources), `--repo` positional semantics, classless compounds.
  Matrix 104 → 117 rows (37 allow / 80 ask) with the namespace-DWIM family
  and the registered tag bound pinned; suite 142/142. NO push (worker lane).
