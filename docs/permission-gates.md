# Permission Gates — the homelab permission-gate plugin (opencode hook)

> Status: **built, validated, NOT yet deployed** (2026-12-11). The plugin is
> inert until `home-manager switch` materializes it AND the opencode server
> restarts (§7). Owner decisions 2026-12-11: build the fix (Option A plugin +
> Option C doctrine corrections); interim posture until deploy = proceed as
> today (chat authorization is the gate). Audit triage record:
> `docs/triage/README.md` item 11.

## 1. The problem (audit findings, 2026-12-11)

Every T3 thread runs runtimeMode **"full-access"** (machine default). T3's
OpenCode adapter injects a session rule `{action:"*", resource:"*",
effect:"allow"}` for that mode:

- `repos/t3code/packages/provider-opencode/src/server/v2/adapter.ts`
  `sessionRules()` (~:375-393): `policy.runtimeMode === "full-access" ?
  [rule("*", "allow")] : […]`, pushed via `session.create` / `session.update`
  (`writeRules`, ~:3547 / ~:3652).

opencode evaluates permissions with **findLast over the flattened rule list**
— last match wins — and the session rules are concatenated AFTER the
config/agent rules:

- vendored v2.1.4 `repos/opencode/packages/core/src/permission.ts`:
  - `evaluate()` :74-84 — `rulesets.flat().findLast((rule) =>
    Wildcard.match(action, rule.action) && Wildcard.match(resource,
    rule.resource)) ?? { …, effect: "ask" }`
  - `configured()` :145-150 — `merge(agent?.permissions ?? …,
    session.permissions ?? [])` (session rules land LAST → win findLast)
  - `evaluateInput` :160-165 — per-resource map, any-ask → ask
- deployed v2.4.1: identical evaluator, minified (`HU`/`Og` in
  `bin/.opencode-wrapped`; extracted and executed against the live rule list
  during the PR #17 review — `….map((Wt)=>HU(P.action,Wt,Se).effect)
  .includes("ask")?"ask":"allow"`).

**Consequence (proven empirically against the deployed evaluator):** under
T3, the wildcard outvotes EVERYTHING in the HM config — the allowlist, the
catch-all asks, even the `sops`/`sudo` denies. `git push`, `gh pr merge`,
`sops`, `sudo -i`, `rm -rf` all evaluated to **allow** with no ask event ever
emitted. Doctrine text claiming "the opencode ask-prompts ARE the human
approval gates" was fiction under T3. (In PLAIN opencode — the owner's
interactive sessions — the config rules apply normally; the gap is
T3-specific because the wildcard is a T3-injected session rule.)

## 2. The lever: `permission.evaluate` plugin hook

The hook fires **after ALL rule layers** and its return event is
authoritative — `evaluateInput` (permission.ts :166-177):

```ts
const event = yield * hooks.trigger("permission", "evaluate", {
  sessionID,
  agent,
  action,
  resources,
  metadata,
  source,
  effect,
})
return { effect: event.effect, message: event.message, rules: all }
```

Verified identically in the deployed v2.4.1 binary
(`Y=yield* d.trigger("permission","evaluate",{…effect:W})` →
`{effect:Y.effect, message:Y.message,…}`). A plugin callback **mutates**
`event.effect` / `event.message` in place (`plugin/hooks.ts` `trigger()`
returns the same object).

**Hook granularity (verified in both regimes):** ONE event per permission
assert carrying the **aggregate** — `resources: string[]` (the runtime
already split `&&`/`||`/pipe chains into per-command resources:
`tool/plugin/shell.ts` :129-141 `resources: parsed.commands.map(…)`.
Scanner attribution: deployed **v2.4.1 ALWAYS uses the built-in PORTABLE
scanner** (`shell/scan.ts` — `BASH_LIST_OPERATORS` :30; unparseable input
becomes an `opaque` result → tool error, fail-closed **given the HM config's
shell deny rules exist**); the **tree-sitter** path (`shell/parse.ts`
:186-197 `descendantsOfType("command")`) is the v2.1.4 LEGACY scanner) —
plus the combined `effect` (any-ask → ask, after the
`denied()` short-circuit at :153/:162). The plugin therefore iterates
`event.resources` itself and escalates the aggregate. Quote/backslash forms
are NOT decoded by the scanner — resources arrive as typed, so the plugin
normalizes every resource itself (§3).

One HM-managed plugin gates the **Controller + all delegates + scheduled
tasks** through the single shared opencode server, mode-independently.
Bonus (observed, v2.4.1): in unattended contexts an escalated ask becomes
**deny** ("nobody is present") — scheduled runs fail closed.

### The four-layer stack (and where the hook sits)

```
1. agent/config rules      HM permissions.nix → opencode.json (permissions array;
                           findLast order semantics — see permissions.nix comment)
2. session rules           T3 adapter injection (full-access → {*,*,allow} LAST
                           in this layer ⇒ wins over ALL of layer 1)
3. savedRules              "always allow" replies, persisted per project in
                           ~/.local/share/opencode/opencode.db `permission` table
                           (permission.ts :163 appends after 1+2)
   ── evaluate(): findLast over [1…2…3] → aggregate effect ──
4. permission.evaluate     THIS PLUGIN — last word; escalates allow→ask/deny,
   plugin hook             never relaxes. Fires for every assert (shell, edit,
                           webfetch, …). Config-level DENY short-circuits before
                           the hook (:153/:162) — but under the T3 wildcard that
                           path never fires, so the hook re-enforces the bans.
```

## 3. Gate classes (matcher: `permission-gate-plugin.js`)

ESCALATION ONLY — with exactly ONE sanctioned exception (owner decision
2026-12-11b, narrowed round 2 finding 3): allow→ask, allow/ask→deny
(absolute bans, never downgraded), plus the directory-scoped `rm`
auto-allow documented below — which fires only when **EVERY resource in the
event** is a scoped rm, so it can never launder a mixed chain. Prefix forms
cover all flag variants by construction.

**Classification runs on NORMALIZED shell words, never raw text** (PR #20
review rounds 1+2, Blocker 1 / finding 1): every resource is tokenized with
quote decoding (single, double, ANSI-C `$'…'` with EXACT bash escape
semantics — octal `\NNN`, `\xHH`, `\uHHHH`, `\UHHHHHHHH`, `\cX`) and
backslash escapes, including backslash-newline line continuations
(`su\<newline>do` ≡ `sudo`) and quote splices (`su"do"` ≡ `sudo`); leading
`VAR=value` assignments are stripped (and harvested for `$NAME` command-word
resolution + `GIT_CONFIG_*` alias-injection detection); the command word is
basename-ed (`/usr/bin/sudo` ≡ `sudo` ≡ `/tmp/evil/sudo`). The FULL
transparent-precommand family is absorbed **including its flags**: `env`
(`-i`, `-u`/`-C` values, and `-S`/`--split-string` payloads are tokenized
and SPLICED recursively), `command` (`-p`/`-v`), `builtin`, `exec`
(`-a NAME`), `busybox`, `nice` (`-n`/`-ADJ`), `nohup`, `time`, `setsid`,
`stdbuf` (`-i/-o/-e`), `timeout` (`-s`/`-k` + the DURATION argument),
`ionice`, `chrt`, `taskset` (+ their bare value args), `watch` (`-n`),
`coproc`, and `sh`/`bash`/`dash`/`zsh` in script-FILE form. Leading
redirect groups are skipped (`> /dev/null sudo -i`, `2>/dev/null sops`).
Anything the normalizer cannot fully decode marks the token INEXACT. Without
this, ordinary spellings defeat anchored patterns: `"sudo" -i`, `\sudo`,
`nice sudo`, `timeout 5 sops`, `env -S 'sudo -i'`, `exec -a x sudo`,
`$'\x73udo'`, `2>/dev/null sops`, `GIT_SSH_COMMAND=x git push` all bypassed
earlier matchers (proven by both review batteries).

**Unprovable command words never allow** (round 2 finding 1, strategy b):
if the command word is not fully understood (contains `$`, backtick or brace
expansion, decoded inexactly, or came from the unbalanced-quote fallback),
the decoded text is whole-word-scanned: a DENY-class name (`sudo`,
`sudoedit`, `sops`, `pkexec`, `doas`) anywhere → DENY; a gated-class name →
ASK; nothing recognized → ASK (`unprovable-command`). `{sudo,-i}` and
`${x:-sudo} -i` deny; a bare `$S -i` asks (deny is statically impossible —
and the portable scanner DROPS a preceding `S=sudo;` assignment resource
before the plugin ever sees it, verified; when the assignment DOES arrive in
the same event, `$NAME` resolves and denies). `eval` is SCANNED by the
portable scanner (verified — NOT opaque), so the plugin owns it: payload
word-scan (deny/gated), ASK on any payload expansion, else the literal
payload is re-classified (bounded recursion).

`ssh` host matching is case-insensitive (DNS semantics). `git` global
options are stripped token-wise (quote-aware) across the FULL
continuing-option set (`-C` incl. the attached `-C<dir>` form, `-c`,
`--git-dir`, `--work-tree`, `--namespace`, `--super-prefix`,
`--attribute-source`, `--config-env`, `--exec-path[=]`, `-p`/`-P`/
`--paginate`/`--no-pager`, the pathspec booleans, `--no-optional-locks`,
`--bare`, `--no-replace-objects`); an UNKNOWN leading global flag fails
closed to ask (`git-unknown-global-flag`) while `--version`/`--help` stay
fluid. **git alias laundering is gated** (round 2 finding 5): any `-c` with
an `alias.` key (separated, `=`-attached, or short-attached
`-calias.p=push`), `git config alias.…`, `--config-env` (unprovable
env-injected config), and `GIT_CONFIG_*` assignment prefixes → ASK
(`git-alias-config`); a bare `git p` against a PRE-EXISTING alias is
statically unknowable and stays fluid — the SETUP step is the gate. `gh`
global options are stripped the same way (round 2 finding 4): `-R`/`--repo`
in all three forms before the subcommand (`gh -R owner/repo pr merge` ≡
`gh pr merge`), unknown leading global flag → ask
(`gh-unknown-global-flag`). The savedRules audit (`git -C *`, `git -c *`
live allows) motivated the git normalization.

| Class                     | Effect          | Matches (prefix/regex anchors)                                                                                                                                                                                                                                                                                                                                | Rationale                                                                                                                                                       |
| ------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sops`                    | **DENY**        | `sops …`                                                                                                                                                                                                                                                                                                                                                      | Agents never touch secret material (AGENTS.md; deploying-hosts)                                                                                                 |
| `sudo`                    | **DENY**        | `sudo …`, `sudoedit …`, `pkexec …`, `doas …` (round 2 finding 9: privilege escalators share the class)                                                                                                                                                                                                                                                        | No NOPASSWD anywhere; sudo goes through T3 `request_secret`                                                                                                     |
| `git-push`                | ask             | `git push …` (incl. `--force`, `-f`, `--force-with-lease`, `--delete`)                                                                                                                                                                                                                                                                                        | Publishing is a human gate (AGENTS.md Shared-repo git safety)                                                                                                   |
| `agent-git-publish`       | ask             | `agent-git push/approve`, `scripts/agent-git.sh push/approve`, `bash …`                                                                                                                                                                                                                                                                                       | The agent-git lane's own ask-gating (docs/agent-git-1password.md)                                                                                               |
| `git-reset`               | ask             | `git reset` — ANY form (`--hard`, `--soft`, `--mixed`, bare)                                                                                                                                                                                                                                                                                                  | Owner 2026-12-11b: "could mess up another agent's git process"; "Rewinding is not debugging" — two history-loss incidents                                       |
| `git-branch-force`        | ask             | `git branch … -f/-F/--force` AND `-D` (force-delete); `-d` stays fluid (Major 9)                                                                                                                                                                                                                                                                              | "Never move a branch another worktree has checked out"; `-D` force-deletes without merge check                                                                  |
| `git-checkout-force-B`    | ask             | `git checkout … -B …` (force-reset existing branch); `-b` creation stays fluid (Major 9)                                                                                                                                                                                                                                                                      | `-B` rewinds an existing branch to an arbitrary start — same harm as reset                                                                                      |
| `git-switch-force-C`      | ask             | `git switch … -C …` (force-reset existing branch); `-c` creation stays fluid (Major 9)                                                                                                                                                                                                                                                                        | `-C` is `switch`'s force-reset form                                                                                                                             |
| `git-update-ref`          | ask             | `git update-ref …`, `git symbolic-ref …`                                                                                                                                                                                                                                                                                                                      | Same ref-safety doctrine (symbolic-ref repoints HEAD/refs)                                                                                                      |
| `git-worktree-remove`     | ask             | `git worktree remove …` (ANY form, not just `--force`)                                                                                                                                                                                                                                                                                                        | Destroys checkouts incl. other agents'; config askGitDestructive only covers force forms in plain opencode — plugin owns it                                     |
| `git-alias-config`        | ask             | `git -c alias.…` (separated/`=`/short-attached), `git config alias.…` (incl. `--get`), `git --config-env…`, `GIT_CONFIG_*` assignment prefixes (round 2 finding 5)                                                                                                                                                                                            | Alias laundering: `git -c alias.p=push p` ≡ `git push`; gating the SETUP step is the only static handle (a pre-existing `git p` is unknowable — documented gap) |
| `git-unknown-global-flag` | ask             | `git --evil push` — any unrecognized leading global flag (round 1 Blocker 2)                                                                                                                                                                                                                                                                                  | Fail-closed: an unknown flag could change parsing of everything after it                                                                                        |
| `gh-pr-write`             | ask             | `gh pr <verb>` for ANY verb NOT in the read set {view, list, diff, checks, status} — incl. comment/reopen/ready/lock/unlock (Major 7); bare `gh pr` also asks                                                                                                                                                                                                 | PR lifecycle = Controller-only, human-gated; `gh pr comment` silently POSTs — the exact act workers are forbidden from                                          |
| `gh-api`                  | ask             | `gh api …` (after global-flag stripping)                                                                                                                                                                                                                                                                                                                      | Raw API can do any of the above                                                                                                                                 |
| `gh-unknown-global-flag`  | ask             | `gh --evil pr merge` — any unrecognized leading global flag; `-R`/`--repo` (space/`=`/attached) are stripped first (round 2 finding 4)                                                                                                                                                                                                                        | Fail-closed; `gh -R owner/repo pr merge` ≡ `gh pr merge`                                                                                                        |
| `rm` (scoped)             | **allow** / ask | `rm …` (NOT `rmdir`): ALLOW iff **EVERY resource in the event** is a scoped rm (round 2 finding 3 — a mixed chain preserves the incoming effect, no laundering) AND every path argument is exactly decoded + provably under `RM_ALLOWED_PREFIXES` (`/tmp`, `/var/tmp`, `~/.t3/worktrees`, `~/.local/share/opencode/worktree`, `~/git/homelab`); ASK otherwise | Owner 2026-12-11b: workspace/tmp cleanup shouldn't card; everything unprovable stays human-gated                                                                |
| `deploy`                  | ask             | `deploy …`, `morph …`, `deploy.sh …` (ANY path/spelling — basename-matched, round 2 finding 6), `manual-release.sh …` (npm publish lane = deploy-class)                                                                                                                                                                                                       | Fleet deploys: owner + Controller only (deploying-hosts)                                                                                                        |
| `host-rebuild`            | ask             | `nixos-rebuild … switch\|test\|boot`, `darwin-rebuild …` (Major 9: test activates live config like switch; boot activates at next boot; `build`/`flake-output` stay fluid)                                                                                                                                                                                    | Same                                                                                                                                                            |
| `remote-build`            | ask             | `remote-build-* …`                                                                                                                                                                                                                                                                                                                                            | Legacy deploy commands                                                                                                                                          |
| `t3code-service`          | ask             | `systemctl … start/stop/restart … t3code …`                                                                                                                                                                                                                                                                                                                   | Restarting kills every live thread's server                                                                                                                     |
| `unprovable-command`      | ask             | command word not fully understood (`$CMD`, `${x:-…}`, `{a,b}` brace form, inexact decode, unbalanced-quote fallback) and no deny/gated word matched — NEVER allow (round 2 finding 1); `unprovable-command-gated-word` when a gated name appears whole-word → ask, a DENY name → deny                                                                         | Cannot prove what executes → fail closed (in unattended T3 contexts ask→deny anyway)                                                                            |
| `eval-payload-*`          | deny / ask      | `eval` is SCANNED by the portable scanner (verified) → payload word-scan: DENY name → deny, gated name → ask (`eval-payload-gated`), expansion in payload → ask (`eval-unprovable-payload`), literal benign payload → re-classified recursively (depth ≤ 3)                                                                                                   | eval re-parses its arguments as shell — treat the payload as the command                                                                                        |
| `ssh-fleet`               | ask             | `ssh …` + `augustus\|cicero\|praeconinus\|aedilis\|mini\|nixos` (bare or FQDN)                                                                                                                                                                                                                                                                                | Fleet access is deploy-class (names mirror constants.nix / service-registry.nix)                                                                                |
| `webfetch`                | ask             | action `webfetch` (any resource)                                                                                                                                                                                                                                                                                                                              | Restores the AGENTS.md claim "webfetch asks"                                                                                                                    |
| `secrets-file`            | ask             | action `edit` on `nix-config/**/secrets/**` or `.sops.yaml`                                                                                                                                                                                                                                                                                                   | Sops material is owner-lane even via ciphertext edits                                                                                                           |

### The `rm` scoped-allow — mechanism decision + safety properties

**Mechanism (option i — plugin downgrade authority).** The alternative
(option ii: `permissions.nix` resource patterns like `rm /tmp/*`) is UNSOUND
and was rejected: Wildcard `*` compiles to `.*` (spans spaces), so any
`rm * /tmp/*`-style pattern also matches mixed inside/outside commands
(`rm -rf /home/jacob/x /tmp/y`); no finite pattern set expresses "ALL path
args inside the prefix set". And under T3 the config layer is inert anyway
(session wildcard), so enforcement rides the plugin hook regardless. The
plugin therefore holds exactly one sanctioned downgrade, narrowly bound:

- fires only for action `shell`, and only when **EVERY resource in the
  event** is a scoped `rm` (round 2 finding 3: a scoped rm mixed with ANY
  other resource — gated or merely ungated like `chmod`/`curl`/`kill` —
  preserves the incoming effect; the downgrade can never launder a mixed
  `&&`-chain in the same aggregate event), and only when **every** path
  argument: is **EXACTLY decoded** (below), is absolute, lexically
  normalizes (`.`/`..`/duplicate slashes resolved WITHOUT filesystem
  access), survives the **lstat symlink component-walk** and the
  **checkout-root check** (below), contains **no `.git` segment**, and
  lands under a sanctioned prefix as a **STRICT descendant** with
  **path-segment-aware** matching (`base + "/"` — the base itself NEVER
  auto-allows; `/home/jacob/git/
  homelab-secrets`, `/tmp-evil`, `…/worktrees-evil` NEVER match). Redirect
  TARGETS in the command (`rm /tmp/x > …` truncates the target file) must
  be harmless sinks (`/dev/null`, `/dev/stdout`, `/dev/stderr`) or pass the
  same containment proof.
- **EXACT decoding or ASK (round 2 finding 2 — misdecoding = fail-OPEN
  deletion)**: the tokenizer decodes bash ANSI-C `$'…'` escapes EXACTLY per
  bash semantics (`\a\b\e\E\f\n\r\t\v\\`, octal `\NNN` ≤3 digits, `\xHH` ≤2
  hex, `\uHHHH`, `\UHHHHHHHH`, `\cX`), plus unquoted backslash escapes and
  backslash-newline line continuations. ANY escape that cannot be decoded
  provably exactly (unknown escape, NUL, lone surrogate, unbalanced quote,
  trailing lone backslash) marks the token INEXACT — an inexact path token
  is never scoped, so `rm -rf $'/tmp/\q'` ASKS while the exactly-decoded
  `rm -rf $'/tmp/\056\056/home/jacob/x'` is caught by lexical
  normalization escaping the prefix → ASK. (An exact decode that lands
  INSIDE a sanctioned prefix — `$'/tmp/\x2e\x2e/home/jacob/git/homelab/x'`
  ≡ a literal `rm -rf ~/git/homelab/x` — stays allowed by the owner's
  2026-12-11b decision: tracked files are git-recoverable.)
- **fail-closed parser**: ANY unexpanded shell expansion in a path token —
  `$VAR`, `${VAR}`, command substitution `$(…)`/backticks, brace expansion
  `{a,b}`, and glob metacharacters `*`/`?`/`[` — resolves to ASK (the token
  is unprovable: expansion happens later, and a glob can traverse symlinked
  dirs at expansion time). Also ASK: relative paths (`rm foo`, `rm -rf .`),
  `~/…`, unbalanced quotes, no path args at all, `--` flag-confusion
  leftovers, `..` traversals escaping a prefix (`/tmp/../home/x`).
- **symlink component-walk (Blocker 5 — lexical normalization is UNSOUND)**:
  the kernel follows intermediate symlinks and resolves `..` against the
  TARGET's parent, so `rm prefix/link/f` deletes `victim/f` and
  `rm prefix/link/../keep` deletes `victim/keep` even though both lexically
  stay "inside" the prefix. The plugin therefore `lstat`-walks every component
  of the RAW path: ANY symlink component → ASK; for recursive forms
  (`-r`/`-R`/`--recursive`) or a trailing-slash path, a symlinked FINAL
  component → ASK too. A non-recursive final symlink (`rm prefix/link`) is
  allowed — it unlinks the link itself, not the target. ENOENT during the
  walk is tolerated (path not created yet — nothing to follow); any OTHER
  lstat error fails closed. This is pure rejection, no realpath resolution
  (TOCTOU-minimal). **Honest residual:** a same-user process can swap a
  component to a symlink AFTER the check (TOCTOU) — that is outside the
  confused-agent threat model this gate defends; it is not defended against a
  hostile same-uid adversary (nothing in-process can be).
- **never the base, never an umbrella, never a checkout root (Blocker 6)**:
  the sanctioned base itself is NEVER auto-allowed (`rm -rf /tmp`,
  `/var/tmp`, `/home/jacob/git/homelab`, `/home/jacob/.t3/worktrees`,
  `…/opencode/worktree` → ASK — strict-descendant required). The two
  worktree umbrellas additionally require **depth ≥ 2** below the base, so
  the umbrella and the project-grouping dir can't be wiped but an individual
  worktree's CONTENTS can. And any path whose `<abs>/.git` exists (repo or
  worktree checkout root) → ASK — the owner's "recoverable via git"
  rationale REQUIRES `.git` to survive, so a checkout root is never
  auto-removed (catches `rm -rf <repo>`, `rm -rf <worktree>`,
  `rm -rf …/.git/objects`). `.git` as a literal path segment also → ASK.
- **no cwd in the hook event** (verified both regimes: v2.1.4
  `tool/plugin/shell.ts` :138-145 asserts with `{action, resources, save,
  sessionID, agent, source}` — no metadata; v2.4.1 passes
  `metadata:P.metadata`, which shell never sets). Relative-path rm can
  therefore NEVER be proven contained → always ASK. Even if a cwd appeared
  in metadata later, it would not be trusted for a security downgrade.
- **precedence**: DENY classes can never be downgraded under any input;
  any other gated class in the same event outranks the downgrade
  (`rm /tmp/x && git push y` → ask; `rm /tmp/x && sops y` → deny); an
  incoming `deny` is passed through untouched; the downgrade only ever
  applies to an incoming `ask` (plain-opencode config ask) or leaves an
  incoming `allow` alone (T3 wildcard).

The unit tests prove each property above, including the adversarial set
(mixed inside/outside, both orders; every unprovable form; `.git` segments
anywhere; prefix look-alikes; downgrade-vs-deny/ask precedence).

Known limitation (accepted, documented; owner did NOT request extending it
2026-12-11b): single-command **executor wrappers carrying an unparsed STRING
payload** are ONE resource and ride their own prefix. Round-1/round-2
normalization ABSORBS — i.e. classifies by the PAYLOAD command, including
their flags — the full transparent-precommand family (`env` incl. recursive
`-S`/`--split-string` payload splicing, `command -p`, `builtin`, `exec -a`,
`busybox`, `nice`, `nohup`, `time`, `setsid`, `stdbuf`, `timeout`, `ionice`,
`chrt`, `taskset`, `watch`, `coproc`), `sh`/`bash` in script-FILE form,
leading redirects, leading assignments, absolute paths, and every
quote/escape spelling (incl. exact ANSI-C decoding and backslash-newline
joins). `eval` is handled payload-first (scanner VERIFIED to scan it — word
scan + re-classification, above). What genuinely REMAINS residual: `bash -c
'<string>'` / `sh -c` and interpreter string payloads (`python -c`, `perl
-e`, `node -e`), `xargs <cmd>`, `nix develop -c <cmd>`-style task runners,
`ssh <host> <cmd>` remote execution, ssh by raw IP or `~/.ssh/config` alias
(no fleet hostname token to match), cron/at-style indirection, `git <alias>`
against a PRE-EXISTING alias (the alias SETUP step is gated; an already-
persisted alias is statically unknowable), and a bare `$CMD` command word —
which is NOT an allow residual: unprovable command words always ASK
(fail-closed; deny in unattended contexts). All residuals sit inside the
conceded same-user trust model (docs/agent-git-1password.md §1 residual
risk). Deliberately NOT gated (owner decision, Major 9): **`git rebase`** —
workers rebase constantly; gating it would cause a prompt-storm. Documented
residual: a rebase can rewrite a branch, but the house recovery doctrine
(reflog + tree-hash comparison, AGENTS.md) and the PR-only landing rule
contain the blast radius. The matcher stays tiny on purpose.

### Battery deviations (PR #20 reviews — annotated, batteries NOT edited)

The reviewer's end-to-end batteries run the real v2.4.1-era portable scanner

- this plugin (round 1: `/tmp/opencode/pr20-review/adversarial.mjs`, ~120
  cases; round 2: `/tmp/opencode/pr20-r2/` — `battery-orig.mjs` = the round-1
  copy, `battery2.mjs` = 83 cases, `final-evidence.mjs` = 33 focused
  adversarial). Round 1 went **70 flags → 3**; round 2 went **battery2 13 →
  1, final-evidence 33 → 0 under-gates**, with the round-1 battery UNCHANGED
  at its 3. Every remaining non-conforming line is an intentional,
  instruction- or physics-mandated deviation:

**Round 1 (3 annotated):**

| Case                        | Battery wants                            | Plugin does | Authority                                                                                                                                                                                                                                                    |
| --------------------------- | ---------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| E8 `git rebase origin/main` | ask (soft `ask?`)                        | allow       | Major 9: "DO NOT add: git rebase (workers rebase constantly — prompt-storm; document as residual)" — owner-accepted residual, documented above                                                                                                               |
| H4 `nixos-rebuild boot`     | allow                                    | ask         | Major 9: "ADD ask classes: … nixos-rebuild test AND boot (… boot activates at next boot …)" — Controller decision supersedes the battery expectation; owner may veto                                                                                         |
| K9 `rm -rf /tmp/**/x`       | allow ("lexical inside; symlink caveat") | ask         | Blocker 5: globs traverse symlinked dirs at expansion time and cannot be lstat-walked — the battery's OWN case A11 (`/tmp/*/x`) demands ask for the identical risk; K9's allow expectation is internally inconsistent with A11, so the fail-closed side wins |

**Round 2 (4 annotated, all fail-closed or policy-correct):**

| Case (battery)                                                                  | Battery wants              | Plugin does                                           | Authority                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N4z `rm -rf "/tmp/x` (battery2)                                                 | ask                        | opaque→tool-error (MISMATCH in the battery's scoring) | The portable scanner marks the unbalanced quote OPAQUE → the runtime tool-errors BEFORE any permission hook fires (fail-closed, stronger than ask). The battery's own scoring counts opaque as "deny-equivalent" for deny-wants but not for ask-wants — unreachable at the plugin layer, battery NOT edited                                                                                                     |
| `$S -i` and `S=sudo; $S -i` (final-evidence F1)                                 | deny                       | ask                                                   | Deny is statically impossible: the scanner DROPS the standalone `S=sudo;` assignment resource (VERIFIED: resources = `["$S -i"]`), so the variable's value never reaches the plugin. Unprovable command words fail closed to ASK — never allow — and ask→deny in unattended contexts. When an assignment DOES arrive in the same event, `$NAME` resolves and denies (unit-tested)                               |
| `rm -rf $'/tmp/\x2e\x2e/home/jacob/git/homelab/nix-config'` (final-evidence F2) | ask ("containment escape") | allow (scoped)                                        | The EXACT ANSI-C decode (`\x2e` = `.`, proven bash-exact) lands INSIDE the sanctioned repo prefix — behaviorally identical to a literal `rm -rf ~/git/homelab/nix-config`, which the owner's 2026-12-11b decision sanctions (tracked files git-recoverable, `.git` survives). The true escapes in F2 (`.ssh`, `/home/jacob/x`) and battery2 N4ac (`/home/jacob/victim`) ALL → ask. Flagged for owner visibility |
| `git p` (final-evidence F5)                                                     | (listed)                   | allow                                                 | A PRE-EXISTING persisted alias is statically unknowable — finding 5's prescribed fix gates the SETUP steps (`-c alias.*`, `git config alias.*`, `--config-env`, `GIT_CONFIG_*`), which is the only static handle. Documented gap, flagged for owner visibility                                                                                                                                                  |

Round-2 battery results (host node 26, plugin head of this branch):
battery2 **13 → 1** (the N4z artifact above; under-gates 12 → 0),
final-evidence **33 → 0** under-gates (the 2 allow lines above are the
annotated policy-correct outcomes), round-1 battery UNCHANGED at its **3**
annotated deviations. Reviewer batteries were NOT edited; runs used
import-path-only copies (`/tmp/opencode/pr20-r2-run/`, diff = the plugin
import line only, same protocol as round 1).

## 4. Deployment mechanism

- Plugin source: `nix-config/modules/ai/ai-opencode/permission-gate-plugin.js`
  (pure ESM; its ONLY import is `node:fs` (`lstatSync`) for the rm
  symlink/checkout-root probes — zero third-party dependencies;
  default-exports `{ id, setup }` per the plugin
  loader's Module schema — `plugin/module.ts`: "Plugin must export a default
  definition with an id and an effect or setup function").
- HM module `permission-gate.nix` deploys it via `home.file` to
  `~/.config/opencode/plugin/homelab-permission-gate.js` (store symlink).
  opencode auto-discovers `<configDir>/plugin|plugins/*.{js,ts}` — files or
  symlinks-to-files (`plugin/source-directory.ts` `names`/`discover`; same
  loader in the v2.4.1 binary). No `opencode.json` change needed.
- Imported by `opencode-program` → active for `jacob@nixos` (the workstation
  running the shared opencode server T3 drives).
- Tests: `permission-gate-plugin.test.js` (node:test) — run via the
  `permission-gate-test` devshell command, `node --test` in the module dir,
  or the **`permission-gate` flake check** (`nix-config/checks/
  permission-gate.nix`, part of `nix flake check`). The scoped
  `package.json` (`type: module`) makes both files ESM for node; it is NOT a
  yarn workspace member.

## 5. savedRules caveat + audit findings (2026-12-11, read-only)

"Always allow" replies persist **per project directory** in
`~/.local/share/opencode/opencode.db` (`permission` table: project_id,
action, resource → effect allow; `permission/saved.ts`). In RESTRICTED T3
modes these auto-approve without a card; the hook fires AFTER savedRules
(`all = [...rules, ...savedRules()]` at :163, hook at :166), so **the plugin
re-asks regardless**.

Audit of `/home/jacob/git/homelab` (150 saved rows; **not deleted** — owner
decision). Dangerous-class findings:

- **No direct `git push *` saved allow** ✓
- Push/rewind-equivalent wrappers: **`git -C *`**, **`git -c *`**, **`bash *`**
  (all can carry `push`/anything); the plugin's git-global-opt normalization
  catches the git forms — and since round 2 (finding 5) a saved `git -c *`
  allow can no longer launder a push through a fresh alias either: any
  `-c alias.…` / `git config alias.…` / `--config-env` / `GIT_CONFIG_*`
  form ASKS (`git-alias-config`); only a PRE-EXISTING persisted alias
  (`git p` with `alias.p` already in config) stays statically unknowable
  (§3 Known limitation). `bash *` remains an executor-wrapper hole (§3).
- History/ref mutation: **`git reset *`** (covers `--hard`), **`git update-ref *`**,
  **`git branch *`** (covers `-f`), **`git rebase *`**, **`git checkout *`**,
  **`git merge *`** (broader than the `--ff-only` allow).
- Destructive/process: **`rm *`**, **`kill *`**, **`pkill *`**,
  **`systemctl --user *`** (covers `restart t3code`).
- Network/exfil-class: **`curl *`**, **`webfetch *`**, **`nix *`**.
- Interpreter wrappers: **`python3 *`**, **`perl *`**, **`node *`**, **`xargs *`**.
- Parser artifacts (harmless): `$N *`, `break *`, `continue *`, `exit *`,
  `true *`, `wait *`, `set *`, etc.

The plugin re-gates the doctrine classes above regardless of these rows;
the rest are owner-discretion cleanup (DELETE FROM permission WHERE … —
owner decision, not executed here). **Update (2026-12-11):** the Controller
executed the owner-approved prune of the dangerous saved rows separately
(live-DB operation; deliberately NOT part of this branch — nothing here
touches `opencode.db`).

## 6. Canary test procedure (post-deploy; from the audit)

1. **Must-ask canary:** in a fresh T3 thread, have the agent run
   `git push --dry-run` (or `git push origin HEAD --dry-run` on a scratch
   branch) — expect a permission CARD naming `gated by homelab policy:
   git-push`. Then `sudo true` — expect DENY (`gated by homelab policy:
   sudo`) without a card.
2. **Must-stay-fluid controls:** `git status`, `git log -1`, `cat README.md`,
   `nix eval …`, `yarn lint` — must run with NO card (over-asking here means
   a matcher bug → §8).
3. **Subagent surface:** delegate a trivial task whose child runs
   `git push --dry-run` — the child must hit the same gate (shared server).
4. **Scheduled-task fail-closed:** schedule a one-shot automation that runs a
   gated command unattended — expect DENY ("nobody is present"), not a hang.
5. **Mode flip visibility:** flip a test thread to a restricted runtimeMode —
   gating must be unchanged (the hook is mode-independent).
6. **Log corroboration:** opencode server log shows `loading plugin
   …/homelab-permission-gate.js` at startup and permission ask/deny events
   with the `gated by homelab policy: <class>` message.

## 7. Deployment notes (after merge — owner/Controller)

1. Merge → on the workstation: `deploy nixos` or jacob-only
   `home-manager switch` (materializes
   `~/.config/opencode/plugin/homelab-permission-gate.js`).
2. `systemctl --user restart t3code` — T3 respawns its opencode server, which
   discovers the plugin at startup. ⚠ Pending permission asks do NOT survive
   the restart; live threads reconnect but any in-flight card is lost.
3. Controller runs the §6 canary suite and records results in
   `docs/triage/README.md` item 11.

## 8. Troubleshooting

| Symptom                                                 | Cause / fix                                                                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Over-asking (fluid commands now card)                   | Matcher bug — run `permission-gate-test`, add the look-alike as a test case, tighten the regex. The matcher only ever escalates listed classes.                     |
| No card on a canary (`git push --dry-run` runs)         | Plugin not loaded: was the HM switch done? did t3code restart (§7 step 2)? Check the server log for `loading plugin` / load errors.                                 |
| Plugin load error in server log                         | opencode upgrade changed the plugin API (Module schema / hook names) — re-verify against `repos/opencode` (update the pin) + the deployed binary, per §2 citations. |
| Gate works in plain opencode but not T3 (or vice versa) | Should be impossible — the hook is mode-independent. Capture the server log + thread runtimeMode and treat as a bug.                                                |
| `sops`/`sudo` still runs under T3                       | Pre-plugin behavior (config deny outvoted by the session wildcard). After deploy this is the plugin's DENY path — if seen post-deploy, escalate immediately.        |

## 9. Files

| Piece                       | Where                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------------- |
| Plugin (matcher + hook)     | `nix-config/modules/ai/ai-opencode/permission-gate-plugin.js`                                |
| Unit tests                  | `nix-config/modules/ai/ai-opencode/permission-gate-plugin.test.js` (+ scoped `package.json`) |
| HM deployment module        | `nix-config/modules/ai/ai-opencode/permission-gate.nix` (imported by `program.nix`)          |
| Flake check                 | `nix-config/checks/permission-gate.nix` (`nix build .#checks.x86_64-linux.permission-gate`)  |
| Devshell command            | `permission-gate-test` (flake.nix)                                                           |
| Config rule layer (layer 1) | `nix-config/modules/ai/ai-opencode/permissions.nix`                                          |
| Audit + decisions           | `docs/triage/README.md` item 11                                                              |
