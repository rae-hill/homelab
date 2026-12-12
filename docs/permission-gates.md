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

**DESIGN INVARIANT (round 4):** EVERY syntactic element the matcher meets
must be either **(a) fully parsed and classified**, or **(b) treated as
UNPROVABLE → ask**. **Nothing is stripped-as-inert.** This generalizes the
unprovable-command-word rule to every element class: FLAGS (an out-of-spec
flag on a recognized precommand, or an unknown `nix`/`nix run`/runner flag →
unprovable), ASSIGNMENTS (executor env names ask by name; values that are
not provably plain scalars ask), REFS (any unrecognized `nix run` ref shape
asks), PAYLOADS (`eval`, `npx -c`, `npm exec -c` strings, `trap
'<payload>'`, `git submodule foreach <cmd>` — and the flag-carried
snippet executors `git bisect run`, `git rebase -x/--exec`, filter-branch
filters — are word-scanned and/or re-classified; deferred or per-item
execution is the same shape), and ESCAPES (inexact decodes never feed an
allow). Round 4 closed the four classes that violated it (B1 nix-run ref
spellings, B2 package-runner smuggling, B3 GIT_* executor assignments, B4
git --exec-path); round 6 closed the frontier instances the R7 review
found (BL1 `git send-pack`/`http-push` publish plumbing, BL2 `submodule
foreach`, BL3 `trap`, BL4 `ssh -o ProxyCommand`/`LocalCommand`, M1
`HOME`/`XDG_CONFIG_*` config redirection, M2 `scp`/`rsync` fleet lane +
`rsync -e` executor); round 7 closed the TWIN-SPELLING frontier (dashed
`git-*` builtins, `submodule--helper`, the ssh-family executor-selection
flags `-S`/`-F`/`-I`/`-o Include|KnownHostsCommand`, `sftp`); the
invariant is the review lens for any future matcher change.

**TWIN-SPELLING CHECKLIST (permanent — the lesson of rounds 5-7).** Every
gate has twin spellings; a gate that closes one instance and not its
family WILL be found by the next review. When adding or modifying ANY
gated class, walk this checklist for the class and every tool in it:

1. **Dashed builtin** — does the program exist as `prog-subcmd` on disk
   (`git-push`, `/nix/store/…/libexec/git-core/git-config`)? Gated verbs
   must gate under EVERY binary name; unknown dashed names fail closed.
2. **Internal helper** — does the tool have plumbing subcommands that do
   the same work (`git submodule--helper` ≡ `submodule foreach`)? Gate
   the helper identically.
3. **Absolute path** — is the class matched after BASENAME normalization
   (store paths, `/usr/bin/…`, `./scripts/…`)?
4. **Flag forms** — for every flag the class keys on: separated (`-o X`),
   attached (`-oX`), `=`-joined (`--flag=X`), short-clustered (`-qS`),
   cluster-with-attached-value (`-ave/path`, `-ePATH`)? A regex anchored
   to one form is a hole in the others (round 7: the `-e` cluster regex
   contradicted its own doc claim).
5. **`--` separator forwarding** — do gated flags still gate AFTER `--`
   (wrappers like `gh repo clone … -- <flags>` forward tails into the
   gated tool unexamined)?
6. **Config-file indirection** — can a FILE carry the gated setting
   (`ssh -F`, `-o Include=`, `HOME=`/`XDG_CONFIG_HOME=` reaching
   `~/.gitconfig`, `GIT_CONFIG_GLOBAL`, `git -C`/`--git-dir` repo
   context)? Gate the indirection or document it as a scoped residual.
7. **Executor-naming flags** — does ANY flag of the tool name a program
   (`-S`, `-e`, `--rsh`, `--rsync-path`, `--upload-pack`, `--exec-path`,
   `-I` dlopen, `-o ProxyCommand`)? Enumerate them when adding a tool
   class; this is the standing flag-audit.
8. **Env-var twins** — does an environment variable reach the same
   capability as a gated flag/config (`GIT_SSH_COMMAND` ≡
   `core.sshCommand`, `GIT_TEMPLATE_DIR` ≡ `--template`, `HOME` ≡
   `~/.gitconfig`)? The executor-assignment list must carry it.
9. **Payload deferral** — does the command schedule code for LATER
   (`trap`, cron/at, `nohup … &`)? Deferred execution is the same shape
   as `eval` — word-scan the payload.
10. **Destination shapes** (round 8 axis FLEET) — does the tool carry a
    network/remote destination the fleet matcher must see? Enumerate:
    scheme URLs (`ssh://`, `ssh-ng://`, `git+ssh://`, `sftp://`),
    scp-style `host:path` specs, flag-attached destinations
    (`--remote=`, `--store=`, `--to=`), remote-select flags
    (`-H`/`--host`/`--machine`), bare host arguments
    (`nix-copy-closure --to <host>`), and env twins (`NIX_REMOTE`).
    A gated destination is a gated destination in EVERY tool that
    carries it — fleet reach is about destinations, not command words.
11. **Write-verb canon** (round 8 axis WRITE) — for every protected PATH
    class (secrets, the gate's own surface): which verbs take it as a
    file DESTINATION beyond `>` redirects and `rm`? `cp`, `mv`,
    `install`, `tee`, `dd of=`, `sed -i`, `truncate`, `ln`, `unlink`,
    `shred`, `patch`, `tar/unzip/zip` extraction dirs, `chmod`/`chown`,
    `rsync`/`scp` local ends. Gate the canon generically by path-argument
    scan; document the read-verb and VCS-worktree carve-outs exactly.
12. **Enforcement surface** (round 8 axis PROTECT) — can the command
    reach the GATE ITSELF: its deployed file/config/symlink
    (`~/.config/opencode/**`), its activation lane (`home-manager
    switch`, `sd-switch` — must match the coherence of
    `nixos-rebuild switch`), or its host processes (`kill`/`pkill`
    naming t3code/opencode)? State the self-tamper bound plainly:
    direct spellings ask; unparsed-payload tampering stays in the
    conceded executor residual — mistake-filter, not absolute control.

**Classification runs on NORMALIZED shell words, never raw text** (PR #20
review rounds 1-3, Blocker 1 / findings 1-2 / seams 1-2): every resource is
tokenized with quote decoding (single, double, ANSI-C `$'…'` with EXACT bash
escape semantics — octal `\NNN` ≤3 digits **byte-masked & 0xFF**, so bash
`$'\457'` → 0x2F `/`; `\xHH` ≤2 hex; `\uHHHH`/`\UHHHHHHHH` codepoint-exact;
`\cX`; unknown escape / NUL result / lone surrogate → token marked INEXACT)
and backslash escapes, including backslash-newline line continuations
(`su\<newline>do` ≡ `sudo`) and quote splices (`su"do"` ≡ `sudo`); leading
`VAR=value` assignments are stripped (and harvested for `$NAME` command-word
resolution + `GIT_CONFIG_*` injection detection); the command word is
basename-ed (`/usr/bin/sudo` ≡ `sudo` ≡ `/tmp/evil/sudo`). Unquoted
redirect operators are split as TOKENIZER METACHARACTERS (bash word
semantics: `echo hi>/x` → `echo`, `hi`, `>`, `/x`; fd digits attach: `2>&1`;
QUOTED `">"` stays a literal argument — op tokens carry a flag). The FULL
transparent-precommand family is absorbed with **COMPLETE per-command flag
specs** (short + long + `=`-attached + short-attached + short-flag CLUSTERS
like `env -iS`): `env` (`-i/-0/-v`, `-u`/`-C` values, `-S`/`--split-string`
payloads tokenized and SPLICED recursively), `command` (`-p/-v/-V`),
`builtin`, `exec` (`-a NAME`, `-l`), `busybox`, `nice` (`-n`,
`--adjustment`, `-ADJ`), `nohup`, `time` (GNU `-f`/`-o` + longs), `setsid`,
`stdbuf` (`-i/-o/-e` + `--input/--output/--error`), `timeout` (`-s/-k` +
longs + the DURATION bare arg), `ionice` (`-c/-n/-p` + longs), `chrt`,
`taskset` (+ their bare args), `watch` (`-n/--interval`), `coproc` — and
`sh`/`bash`/`dash`/`zsh` in script-FILE form **(basename-only: the script
PATH is classified — `bash scripts/deploy.sh` gates on `deploy.sh`,
`sh scripts/agent-git.sh push` gates on `agent-git` — but the script's
CONTENTS are never parsed; `bash /tmp/x.sh` whose body is `sops -d …`
EXECUTES (reviewer-proven) and stays in the executor-payload residual —
the round-3 "absorbed" wording was FALSE as a safety claim and is
corrected here, round 5 B2; note the honest asymmetry the reviewer's A2
decision set: `source`/`.` WITH a file argument ASKS (`source-script`)
while `bash <file>` stays residual — neither parses the file, but agents
rarely need `source` and the cheaper half is gated)**. **Universal fail-closed rule
(round 3 seam 2):** a recognized precommand presenting a flag OUTSIDE its
spec (ambiguous value-consumption — `timeout --mystery sudo`) marks the
command word UNPROVABLE → the whole-word scan below decides, never allow.
**env -S escape grammar:** GNU env's split-string has its OWN escapes
(`\_` separator-space, `\c` truncate-the-rest, …) distinct from shell
quoting — we do NOT implement them. Any backslash in an
`-S`/`--split-string` payload fails closed (unprovable), AND the payload is
SANITIZED for the word scan (round 4 B5a): cut at `\c`, every remaining
`\X` escape replaced by a separator space — so a deny word hidden behind an
env escape (`env -S '\_sudo -i'`, which real GNU env executes as `sudo -i`,
reviewer-verified) is RECOVERED and DENIES. The sanitizer can only reveal
words, never fabricate them; it can over-deny (`env -S '\tsudo -i'` — real
GNU env rejects `\t` and nothing runs, we still deny): accepted, fail-safe
direction, and legitimate agent use of env -S escapes is vanishingly rare.
**Attribution correction (round 4 B5b):** round 3 shipped ask-not-deny for
the `\_` family and the record called it "reviewer-endorsed" — that was
WRONG. The reviewer's expectation was deny (their round-3 ledger marks the
ask an UNDER-GATE); ask was a **Controller-authorized design choice** (the
round-3 brief's fail-closed option). Round 3's battery3 result is restated
honestly below as 34/35 with D13 a deny-miss-under-original-expectation;
round 4 implements the recovery scan and D13 now genuinely denies.
Anything the normalizer cannot fully decode
marks the token INEXACT. Without all of this, ordinary spellings defeat
anchored patterns: `"sudo" -i`, `\sudo`, `nice --adjustment 19 sudo`,
`timeout 5 sops`, `env -iS 'sudo -i'`, `exec -a x sudo`, `$'\x73udo'`,
`$'/tmp\457…\457sudo'`, `2>/dev/null sops`, `&> /dev/null sudo`,
`GIT_SSH_COMMAND=x git push` all bypassed earlier matchers (each shape
proven executing by a review battery round).

**Round-4 element gates (the design invariant applied):**

- **Package runners are precommands** (B2): `npx` (with `-p/--package`
  values and `-c/--call` string payloads scanned+re-classified under sh
  grammar — operator/substitution chars in the payload fail closed),
  `corepack`, `bunx`, `pnpx` are absorbed so the PAYLOAD becomes the
  command word (`npx sudo -i` → DENY, `npx npm publish` → ask, the planted
  `node_modules/.bin/sudo` lane included); the subcommand forms `npm
  exec/x`, `yarn dlx/exec`, `pnpm dlx/exec/x`, `bun x` re-classify their
  payload the same way (`runner-*` classes); unknown runner flags ask.
- **Assignment values are not inert** (B3, extended round 5 A4/A5):
  leading `VAR=value` whose NAME matches the state-executor list → ask
  (`executor-assignment`) **EVEN FOR PLAIN-SCALAR VALUES** — the exact list:
  `PATH` (command-name hijack: `PATH=/tmp/evil git status` runs the planted
  binary — reviewer-execution-proven; the round-4 "plain scalars stay
  fluid" claim is FALSE as a safety claim for these names and is corrected
  everywhere, B3), `LD_PRELOAD`, `LD_AUDIT`, `BASH_ENV`, `ENV`,
  `NODE_OPTIONS`, `PYTHONSTARTUP`, `PERL5OPT`, `RUBYOPT`, `SSH_ASKPASS`,
  `GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_EXTERNAL_DIFF`, `GIT_PAGER`,
  `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `GIT_ASKPASS`, `GIT_EXEC_PATH`,
  `GIT_PROXY_COMMAND`, `GIT_TEMPLATE_DIR` (hook planting), `GIT_CONFIG*`
  (COUNT/KEY_n/VALUE_n/PARAMETERS/GLOBAL/SYSTEM), and any
  `*_EDITOR`/`*_PAGER`/`*_VISUAL` — git & friends EXECUTE these on
  otherwise-fluid verbs (`GIT_SSH_COMMAND='sudo -i' git fetch`,
  reviewer-execution-verified). ANY assignment whose VALUE is not a
  provably plain scalar (whitespace, `$`, backtick, backslash, leading
  `~`) → ask (`unprovable-assignment`) regardless of name. Characters
  literal inside bash assignment context (`| & ; < > ( ) * ? # …` — no
  word-splitting/globbing/piping there) stay plain; non-executor bare
  scalar assignments (`A=1 git status`, `LC_ALL=C sort`,
  `GIT_AUTHOR_NAME=Bob`) remain fluid. **Declaration forms** (`export`,
  `declare -x`, `typeset -x`, `readonly`, `local` — and bare executor
  NAMES like `export PATH`, whose value was set out of sight) are
  classified the same way WHENEVER the resource reaches the plugin; in the
  deployed v2.4.1 runtime they are stripped upstream — the BOUNDED
  DECLARATION-LANE RESIDUAL below. `set -a`/`set -o allexport` (NOT
  declaration-tagged → visible in production) ask (`allexport-set`).
- **`git --exec-path[=DIR]`** (B4) moved OUT of the safe-strip set → ask
  (`git-exec-path`): it repoints git's external-subcommand search path
  (`git --exec-path=/tmp/evil zzz` executes `/tmp/evil/git-zzz`,
  reviewer-verified) with ANY trailing verb, gated ones or not.
- **`nix run` ref parsing** (B1): nix-level and run-level flags are parsed
  against known sets (unknown → ask, `nix-unknown-flag`); the flake-ref
  ATTR (fragment) is gated if it matches `deploy*`/`remote-build*`
  REGARDLESS of ref spelling (`./#deploy`, `../#deploy`, `subdir#deploy`,
  `path:.#deploy`, `path:/abs#deploy`, `git+file:///abs#deploy`, `nix
  --impure run .#deploy`, `nix run -- .#deploy` — all reviewer-execution-
  verified); an attr with expansion → ask; any NON-remote ref shape
  (repo-local, `path:`, `git+file:`, bare registry word) → ask
  (`nix-run-local-ref`); only the known REMOTE shapes (`nixpkgs#`,
  `nixos/`, `github:`, `gitlab:`, `sourcehut:`, `git+https/ssh/git:`,
  `http(s):`, `tarball+`, `flake:`) stay in the documented executor
  residual. Other nix subcommands (`build`, `develop`, `flake`, `eval`)
  are untouched.

**Round 6-7 element gates (family-closing rules — the round-7 principle:
every gate has twin spellings; close the FAMILY, not the instance):**

- **Publish plumbing** (round 6 BL1): `git send-pack` / `git http-push`
  ARE the push transport (reviewer-verified real push) — same class as
  `git push`; `cargo publish` joins the publish lane.
- **DASHED GIT BUILTINS** (round 7 BLOCKER 1): any command word matching
  `git-*` after basename normalization (`git-push`,
  `/nix/store/…/libexec/git-core/git-config`, `/usr/lib/git-core/git-push`
  — the spelling that sits ON DISK at the end of a path every agent can
  `ls`) is rewritten to its spaced equivalent and classified by the FULL
  git pipeline (publish, reset, ref-mutation, config allowlist/write gate,
  exec flags, submodule payloads — all of it). A dashed name that is NOT a
  known git subcommand asks fail-closed: server/transport plumbing reports
  `git-server-plumbing` (shared with the spaced spellings — `git daemon`,
  `git receive-pack`, …), everything else (`git-remote-https`,
  `git-fast-import`, third-party `git-lfs`/`git-flow`, `git-anything`)
  reports `git-dashed-unknown` per the invariant. Known benign
  dashed forms (`git-status`, `git-log`, `git-config --get …`) stay fluid —
  equivalence with the spaced form in BOTH directions for every KNOWN
  name; for UNKNOWN dashed names the fail-closed ask can exceed the spaced
  form's fluidity (deep plumbing like `git fast-import`) — registered
  over-ask direction (16).
- **Internal helpers** (round 7 BLOCKER 2): `git submodule--helper` (ANY
  form — the plumbing `git submodule foreach` itself calls, which sh -c's
  a payload per submodule, execution-proven `id -u` → 1000) gates with the
  same payload word-scan as `submodule foreach` (deny words DENY, else
  ask).
- **Deferred-execution payloads** (round 6 BL3): `trap '<payload>' SIG…`
  is the eval shape one layer down (EXIT/0 fires at shell exit, DEBUG per
  COMMAND) — payload word-scanned: deny words DENY, else ask; bare `trap`,
  `trap -l/-p/--help` (list/print), `trap - SIG` (remove), `trap '' SIG`
  (disable — nothing runs) stay fluid.
- **Executor-selection flags across the ssh family** (rounds 6 BL4 + 7
  BLOCKER 3 — the standing flag-audit checklist below): `-o` options that
  EXECUTE or INDIRECT CONFIG: `ProxyCommand`, `LocalCommand`,
  `PermitLocalCommand`, `KnownHostsCommand` (exec), `Include` (config
  indirection — the file can carry ProxyCommand) → ask regardless of host,
  every spelling (separated, attached `-oX`, quoted value, key/value).
  `ssh/scp/sftp -F <configfile>` → ask (config indirection, contents
  unprovable; attached `-Ffile` and cluster `-vF` forms included).
  `ssh -I <pkcs11.so>` → ask (dlopen). `scp/sftp -S <program>` → ask
  (NAMES the transport program; attached `-S/path` and cluster `-qS`
  forms). `rsync -e`/`--rsh` (separated, ATTACHED `-e/path`, clustered
  `-ave`, `-ave/path`) and `rsync --rsync-path[=]` → ask regardless of
  host. `sftp` joins the fleet matcher (bare/FQDN/path-spec host forms).
- **gh repo clone is NOT a read** (round 7 R1 — R8 overturned the round-6
  judgment call): clone executes repo hooks (same capability class as
  `--template`) and `gh repo clone … -- <flags>` forwards its tail into
  `git clone` UNEXAMINED → ask (`gh-write`). On the git side, `--`
  forwarding was verified already-gated: the exec-flag scan covers ALL
  tokens including post-`--` ones (`git clone -- --upload-pack=…` asks).
- **Server/transport plumbing in BOTH spellings** (round-7 twin-audit
  E1/E2): `git daemon`/`receive-pack`/`upload-pack`/`upload-archive`/
  `http-backend`/`shell` ask (`git-server-plumbing`) — the spaced twins of
  the dashed-unknown set were fluid while their dashed forms asked.
- **ext:: transport + `--trailer-command`** (round-7 twin-audit F3/G2):
  any `ext::…` URL token (names a program git executes) and
  `--trailer-command[=]` join `git-exec-flag`; the env enablers
  `GIT_ALLOW_PROTOCOL`/`GIT_PROTOCOL_FROM_USER` join the executor list.
- **Secrets on redirects + rm** (round-7 twin-audit M5/M7 + reviewer
  r7-inert invariant): write REDIRECTS targeting
  `nix-config/**/secrets/**`/`.sops.yaml` are never "contained" (ask via
  `redirect-target`, even inside a sanctioned repo checkout), and `rm` of
  secrets paths is never scoped (ask) — the shell twins of the
  edit/write-action secrets gate. NOTE: round 7 overclaimed this as
  "EVERY write surface" — R8-B3 falsified it (cp/mv/install/tee/dd/sed -i/
  truncate/ln ran clean); the round-8 write-verb canon below makes the
  claim TRUE for the exact documented set.
- **`SSH_AUTH_SOCK` + `BROWSER`** join the state-executor list (round-7
  twin-audit G3 + reviewer r7-fresh F6i hard under-gate): a fake agent
  socket mediates every key operation and touch-gated signature;
  `git help`/`web--browse` launches `$BROWSER`.

**Round-8 family gates (GENERAL RULES, not per-tool patches — the R9
principle: three of the four round-8 families were per-tool enumerations
of a general principle; implement the principle, the instances follow):**

- **FLEET REACH IS ABOUT DESTINATIONS, NOT COMMAND WORDS** (round 8 B1,
  execution-proven: `git fetch ssh://augustus/…` ran git-upload-pack ON
  the host; `systemctl -H augustus restart nginx` mutated fleet service
  state): a cross-cutting scan — BEFORE the tool branches — asks
  (`fleet-destination`) when ANY token of ANY command carries
  (a) an unambiguous fleet remote URL (`ssh://`, `ssh-ng://`, `git+ssh://`,
  `sftp://` with a fleet host, in any argument position and in
  flag-ATTACHED `--remote=…`/`--store=…`/`--to=…` forms), (b) for
  remote-spec tools (`git`, `nix-copy-closure`) an scp-style
  `[user@]fleet:path` token (strict: non-empty path — a bare `word:` stays
  data), (c) for the systemd remote tools (`systemctl`, `journalctl`,
  `machinectl`, `busctl`, `hostnamectl`, `timedatectl`, `localectl`,
  `networkctl`, `resolvectl`, `systemd-analyze`, `systemd-run`,
  `coredumpctl`) a fleet host via `-H`/`-M`/`--host[=]`/`--machine[=]`
  (separated AND attached), (d) for `nix-copy-closure` a bare fleet
  hostname after `--to`/`--from`. The ssh/scp/rsync/sftp branches keep
  their pinned class names (ssh-fleet/scp-fleet/rsync-fleet/sftp-fleet)
  and check the URL shape too; **`sshfs` joins the ssh family** (FUSE
  mount = full remote FS read/write: exec options, -F, unprovable hosts,
  fleet matcher → `sshfs-fleet`). Env twins `NIX_REMOTE`/`NIX_SSHOPTS`
  join the executor list. `--build-hook[=]` names an executor → ask
  (`nix-build-hook`) regardless of host. Setup-vector corollary:
  `git remote add/set-url <fleet-URL>` asks (the two-step
  set-url-then-fetch is gated at the setup step; `git fetch <name>` with
  an ALREADY-configured remote stays the documented config-redirection
  residual). JUDGMENT (reviewer-delegated): curl/wget to fleet hosts are
  NOT gated — HTTP(S) APIs are service-layer authenticated
  (Kanidm/step-ca/Technitium require credentials), unlike the ssh
  transport which yields shell/upload-pack execution; recorded in the
  ENV-CANON/residual table.
- **EXECUTOR-ENV CANON CLOSED** (round 8 B2): the suffix pattern required
  an UNDERSCORE (`(?:[A-Za-z0-9_]+_)?`), so `MANPAGER` missed while
  `PAGER` matched — a half-closed family. Fixed to any alphanumeric
  prefix (`MANPAGER`, `CODEEDITOR`, `CVS_RSH`, …), and the canon was
  swept ONCE against man environ + the preprocessor/pager/editor/ssh/
  build-tool families. Execution-proven additions: `MANPAGER`, `MANOPT`
  (`--pager=` route), `RSYNC_RSH`, `NIX_SSHOPTS` (ProxyCommand fired),
  `LESSOPEN`/`LESSCLOSE` (pipe-form ran). Same-sweep additions:
  `SSH_CONFIG`/`SSH_CONFIG_HOME` (OpenSSH ≥ 9.8 config redirection — the
  `-F` twin), `OPENER`, `SUDO_ASKPASS`, `GPG_AGENT_INFO`,
  `PROMPT_COMMAND` (deferred per-prompt execution), `CDPATH` (cd
  hijack), `SHELL`, `JAVA_HOME`/`GOROOT` (toolchain-root swaps ≡ PATH),
  `RUSTC` (+`CARGO_BUILD_RUSTC`), `*LINKER` (cargo target linkers),
  build-tool canon `CC|CXX|LD|FC|PC|AR|AS|NM|RANLIB|STRIP|OBJCOPY|
  OBJDUMP|READELF` (+`TARGET_CC`-style prefixes for CC/CXX/LD),
  `RSYNC_PATH` (the `--rsync-path` twin), `SVN_SSH`, `TCLLIBPATH`,
  `NIX_REMOTE`/`NIX_SSHOPTS`/`NIX_BUILD_HOOK`/`NIX_CONF_DIR`/
  `NIX_USER_CONF_FILES` (nix.conf carries build-hook/builders),
  `npm_config_*`/`NPM_CONFIG_*` (script-shell & co). Every ruling —
  gate / benign-with-reason / residual — is recorded in the closed
  ENV-CANON table below; round 9 audits a CLOSED list.
- **SECRETS GET TOTAL WRITE PROTECTION** (round 8 B3 — round 7's own
  claim "secrets on EVERY write surface" was FALSE: cp/mv/install/tee/dd/
  sed -i/truncate/ln onto secrets ran clean). GENERAL RULE: a generic
  path-argument scan over the WRITE-VERB CANON (`cp`, `mv`, `install`,
  `tee`, `truncate`, `ln`, `unlink`, `shred`, `rmdir`, `patch`, `chmod`,
  `chown`, `rsync`, `scp`, `tar`, `zip`, `unzip`, `gzip`, `gunzip`,
  `zstd`, `bzip2`, `xz`; plus `dd of=…` and `sed -i` specifically) — ANY
  path argument matching the secrets globs asks (`secrets-write`). The
  globs grew: `nix-config/**/secrets/**`, `.sops.yaml`, AND the deployed
  runtime material `~/.config/sops*` (incl. `~/.config/sops-nix/secrets/
  **`, `~/.config/sops/age/keys.txt`) — shared with the edit/write-ACTION
  gate, which now covers the runtime paths too. DOCUMENTED BOUNDS (the
  exact set, not "every surface"): VCS worktree operations
  (`git checkout/switch/apply` writing TRACKED secrets files is normal
  repo flow — activation rides the gated switch), repo-wide formatters
  (dprint/nixfmt), and READ verbs (`cat`/`grep`/`sed` without `-i`/
  `dd if=` — reading is the same-user residual like every file read).
  Read-direction copies (`cp secrets/a.yaml /tmp/x`, tar archiving a
  secrets dir) DO ask — fail-safe, secrets handling is the owner lane
  (registered over-ask).
- **THE GATE PROTECTS ITSELF** (round 8 B4): (a) the same write-verb
  canon with a path argument under `~/.config/opencode/**` (the deployed
  plugin file, the plugin dir/symlink, `opencode.json`) asks
  (`self-protect`) — discover() loads every .js/.ts in that dir, so a
  plain `cp` replaced the gate at round 7; (b) ACTIVATION COHERENCE:
  `home-manager switch|activate` and `sd-switch` join the host-rebuild
  class (HM switch reconfigures the machine INCLUDING this plugin — it
  was fluid while `nixos-rebuild switch` asked; `build`/`generations`
  stay fluid); (c) ENFORCEMENT-PROCESS kills: `kill`/`pkill`/`killall`
  naming `t3code`/`opencode`/`t3` ask (`enforcement-process`), expanding
  targets ask (`kill-unprovable-target`), other kill targets stay fluid;
  (d) CLAIM HONESTY — the SELF-TAMPER BOUND, stated plainly in §3 below.
- **Family closures from the round-8 probes**: `gh-*` dashed twins ask
  fail-closed (`gh-dashed-unknown` — gh ships no dashed subcommands;
  sibling of git-dashed-unknown); `nix profile install/remove/upgrade`
  ask (`nix-profile-write` — persistent user-environment mutation, N7
  doctrine row; `list`/`store gc` fluid); ANY-unit `systemctl` mutation
  verbs (start/stop/restart/reload/kill/enable/disable/mask/unmask/
  isolate/set-property/reboot/poweroff/…) ask (`systemctl-mutation`;
  S5-S8 doctrine rows — `systemctl restart nginx` was outside every
  stated claim; read verbs status/`list-*`/show/cat/`is-*` and
  daemon-reload stay fluid; the t3code name keeps its pinned class);
  `nix run <remote-ref>` keeps its documented executor residual BUT the
  whole-word DENY scan now applies to attr + post-`--` argv
  (`nix run nixpkgs#sudo` → DENY — deny ≥ residual).

**ENV-CANON (round 8 — the CLOSED executor-env list; every ruling recorded
so future rounds audit a closed table instead of hunting an open one).**
The NAME rule below is orthogonal to the standing VALUE rule: ANY
assignment whose value is not a provably plain scalar (whitespace, `$`,
backtick, backslash, leading `~`) asks regardless of name
(`unprovable-assignment`).

| Ruling                      | Names                                                                                                                                                                                                                                       | Reason                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| GATE (names an executor)    | `PATH`, `LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`, `BASH_ENV`, `ENV`                                                                                                                                                                      | command-name hijack / dlopen / startup scripts (execution-proven rounds 4-6)                       |
| GATE                        | `*EDITOR`, `*PAGER`, `*VISUAL`, `*BROWSER`, `*RSH` (ANY alphanumeric prefix — underscore no longer required: `MANPAGER`, `CODEEDITOR`, `CVS_RSH`; bare forms included)                                                                      | launch the named program; the round-8 regex fix closed the half-family                             |
| GATE                        | `MANOPT`, `LESSOPEN`, `LESSCLOSE`, `OPENER`, `SSH_ASKPASS`, `SUDO_ASKPASS`                                                                                                                                                                  | pager/preprocessor/opener/askpass routes — all execution-proven (reviewer pty + marker runs)       |
| GATE                        | `SSH_AUTH_SOCK`, `GPG_AGENT_INFO`                                                                                                                                                                                                           | agent sockets mediate every key operation and touch-gated signature                                |
| GATE                        | `SSH_CONFIG`, `SSH_CONFIG_HOME`                                                                                                                                                                                                             | OpenSSH ≥ 9.8 config-location redirection — the `-F` twin                                          |
| GATE                        | `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_PROXY_COMMAND`, `GIT_ASKPASS`, `GIT_EDITOR`, `GIT_PAGER`, `GIT_SEQUENCE_EDITOR`, `GIT_EXTERNAL_DIFF`, `GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR`, `GIT_CONFIG*`, `GIT_ALLOW_PROTOCOL`, `GIT_PROTOCOL_FROM_USER` | the git executor/config family (rounds 4-7 proven)                                                 |
| GATE                        | `RSYNC_RSH`, `RSYNC_PATH`, `SVN_SSH`                                                                                                                                                                                                        | transport/remote program names (`RSYNC_RSH` execution-proven)                                      |
| GATE                        | `NIX_REMOTE`, `NIX_SSHOPTS`, `NIX_BUILD_HOOK`, `NIX_CONF_DIR`, `NIX_USER_CONF_FILES`                                                                                                                                                        | fleet/store destinations, ssh opts (ProxyCommand fired), build-hook executor, nix.conf indirection |
| GATE                        | `NODE_OPTIONS`, `PYTHONSTARTUP`, `PYTHONPATH`, `PERL5OPT`, `PERL5LIB`, `RUBYOPT`, `RUBYLIB`, `TCLLIBPATH`                                                                                                                                   | interpreter startup hooks / library injection                                                      |
| GATE                        | `CC`, `CXX`, `LD`, `FC`, `PC`, `AR`, `AS`, `NM`, `RANLIB`, `STRIP`, `OBJCOPY`, `OBJDUMP`, `READELF` (+ `TARGET_CC`-style `_`-prefixed CC/CXX/LD), `*LINKER`, `RUSTC` (incl. `CARGO_BUILD_RUSTC`)                                            | the build-tool executor canon — make/cargo execute whatever these name                             |
| GATE                        | `JAVA_HOME`, `GOROOT`                                                                                                                                                                                                                       | toolchain-root swaps ≡ PATH for java/go tooling                                                    |
| GATE                        | `HOME`, `XDG_CONFIG_HOME`, `XDG_CONFIG_DIRS`                                                                                                                                                                                                | reach `~/.gitconfig` + every XDG config (round-6 M1 execution-proven)                              |
| GATE                        | `CDPATH`, `PROMPT_COMMAND`, `SHELL`                                                                                                                                                                                                         | cd hijack / deferred per-prompt execution / login-tool executor                                    |
| GATE                        | `npm_config_*`, `NPM_CONFIG_*`                                                                                                                                                                                                              | npm's env-config layer (`script_shell`, `node_gyp`, …)                                             |
| BENIGN (reason)             | `LESS`, `MANPATH`, `TERM`, `TERMCAP`, `TERMINFO`                                                                                                                                                                                            | option flags / DATA dirs, no executor (crafted-man-page roff pipeline = residual)                  |
| BENIGN                      | `IFS`                                                                                                                                                                                                                                       | the common `IFS= read -r` idiom; no direct executor                                                |
| BENIGN                      | `PS1`, `PS4`                                                                                                                                                                                                                                | prompt strings; command-substitution IN the value already asks via the VALUE rule                  |
| BENIGN                      | `TMPDIR`, `EMAIL`, `GIT_AUTHOR_*`, `GIT_COMMITTER_*`, `GIT_MERGE_AUTOEDIT`, `GIT_NAMESPACE`, `GIT_OPTIONAL_LOCKS`, `GIT_FLUSH`, `GIT_TRACE*`, `HISTFILE`, `DISPLAY`, `WAYLAND_DISPLAY`, `GPG_TTY`                                           | data/metadata/trace/display-address values, not executors                                          |
| BENIGN                      | `GIT_SSH_VARIANT`                                                                                                                                                                                                                           | selects among KNOWN ssh implementations, not an arbitrary path                                     |
| BENIGN                      | `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_CEILING_DIRECTORIES`                                                                                                                                     | storage/scan data paths — neither config nor executor                                              |
| BENIGN                      | `GOPATH`, `PKG_CONFIG_PATH`, `KUBECONFIG`, `LOCPATH`, `SHELLOPTS`, `BASHOPTS`, `GITGUARDIAN_*`, cloud-credential vars                                                                                                                       | data/config without exec attachment; PATH (gated) is the shim enforcement point                    |
| RESIDUAL (documented class) | `GIT_DIR`, `GIT_WORK_TREE`                                                                                                                                                                                                                  | the config-redirection residual (env twins of `-C`/`--git-dir`; C5 control fluid by design)        |
| RESIDUAL                    | `PYTHONINSPECT`, `NODE_REPL_*`                                                                                                                                                                                                              | interpreter MODE flags — the bare interpreter is already the executor-string residual              |
| RESIDUAL                    | `http_proxy`, `https_proxy`, `ALL_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`                                                                                                    | network redirection / trust-store shapes (MITM class, not local exec; TLS pins where it matters)   |
| RESIDUAL                    | `DOCKER_HOST`, shim-manager vars (`ASDF_*`, `NVM_DIR`, `PYENV_ROOT`, `RBENV_ROOT`, `GVM_*`)                                                                                                                                                 | daemon address / shim redirection — PATH is the enforcement point; container runtimes are residual |

**SELF-TAMPER BOUND (round 8 B4 — stated plainly; NO absolute
self-protection claim).** The gate protects its own enforcement surface
against PARSED, DIRECT spellings: the write-verb canon targeting
`~/.config/opencode/**` asks (`self-protect`), `rm` there asks
(uncontained), activation asks (`home-manager switch|activate`,
`sd-switch`, `nixos-rebuild switch`, `deploy`), and killing the
enforcement processes asks (`enforcement-process`). It is a
MISTAKE-FILTER, not a control against an agent determined to rewrite it:
tampering via executor STRING payloads (`bash -c 'echo x >
~/.config/opencode/plugin/evil.js'`), renamed/copied binaries, or
`nix run <remote-ref>` remains inside the conceded same-user executor
residual — no static matcher can parse what it never sees. Backstops:
the deployed plugin is an HM-managed symlink into the root-owned,
immutable `/nix/store` (a plain `cp` onto the target fails EACCES; the
attack must replace the SYMLINK, which asks), activation of a modified
SOURCE tree rides the gated switch, and the plugin fires after ALL rule
layers so T3 full-access cannot outvote it.

**Unprovable command words never allow** (round 2 finding 1 strategy b,
round 3 seam 2): if the command word is not fully understood (contains `$`,
backtick or brace expansion, decoded inexactly, came from the
unbalanced-quote fallback, or precommand absorption BROKE on an
out-of-spec flag / unsplicable env -S payload), the decoded text is
whole-word-scanned: a DENY-class name (`sudo`, `sudoedit`, `sops`,
`pkexec`, `doas`) anywhere → DENY; a gated-class name → ASK; nothing
recognized → ASK (`unprovable-command`). `{sudo,-i}` and `${x:-sudo} -i`
deny; a bare `$S -i` asks (deny is statically impossible — and the portable
scanner DROPS a preceding `S=sudo;` assignment resource before the plugin
ever sees it, verified; when the assignment DOES arrive in the same event,
`$NAME` resolves and denies). `eval` is SCANNED by the portable scanner
(verified — NOT opaque), so the plugin owns it: payload word-scan
(deny/gated), ASK on any payload expansion, else the literal payload is
re-classified (bounded recursion).

**Argument-position expansion is unprovable too** (round 3 seam 3a): for
each gated family, the DECISION-CARRYING token must be literal — an
unresolvable expansion (`$VAR`, `${VAR}`, backtick) in git's subcommand
position (`A=push; git $A` — reviewer-PROVEN to have created a remote
branch), gh's subcommand/verb, nixos-rebuild/darwin-rebuild's args
(`V=switch; nixos-rebuild $V`), ssh's args (`H=augustus; ssh $H`),
systemctl's args, or agent-git's subcommand → ASK
(`*-unprovable-*` classes). Expansion in NON-decision positions of ungated
subcommands stays fluid (`git commit -m "$MSG"`, `git add $FILES`).

**Redirect-target containment (round 3 seam 1):** EVERY write-redirect
target in a shell resource — leading, trailing, `>`, `>>`, `>|`, `2>`,
`&>`, `&>>`, `<>()`, any fd — must be a harmless sink (`/dev/null`,
`/dev/stdout`, `/dev/stderr`, `/dev/full`, `/dev/tty`) or pass the SAME
containment proof as rm paths (exact, literal-absolute, expansion-free,
symlink-walked WITH final-symlink rejection — `open()` FOLLOWS the final
symlink, so `> /tmp/link` truncates the TARGET — strict prefix descendant).
Unprovable targets → ASK (`redirect-target`). This applies on the
otherwise-ALLOW path of ANY command (`cat x > ~/.bashrc` no longer rides
the cat allow; relative targets like `> log.txt` ask — no cwd in the
event), and blocks the rm scoped-downgrade in BOTH regimes
(`rm -rf /tmp/q >/dev/shm/victim` no longer repairs a plain-mode ask to
allow). Read redirects (`<`), here-docs/here-strings (`<<`, `<<<`) and dup
forms (`>&2`, `2>&1`) carry no file target and stay fluid.

`ssh` host matching is case-insensitive (DNS semantics). `git` global
options are stripped token-wise (quote-aware) across the FULL
continuing-option set (`-C` incl. the attached `-C<dir>` form, `-c`,
`--git-dir`, `--work-tree`, `--namespace`, `--super-prefix`,
`--attribute-source`, `--config-env`, `--exec-path[=]`, `-p`/`-P`/
`--paginate`/`--no-pager`, the pathspec booleans, `--no-optional-locks`,
`--bare`, `--no-replace-objects`); an UNKNOWN leading global flag fails
closed to ask (`git-unknown-global-flag`) while `--version`/`--help` stay
fluid. **git config injection is allowlist-gated** (round 2 finding 5 +
round 3 seam 3b — do not enumerate-and-block, allowlist-and-ask-rest): `-c`
accepts ONLY the minimal exec-incapable key set `user.name`, `user.email`,
`commit.gpgsign`, `gpg.format` (case-insensitive sections/keys, as git
normalizes them); EVERY other key → ASK (`git-unsafe-config`) — covering
`alias.*` (push laundering), `include.path` (reviewer-PROVEN remote-branch
creation via an included alias), `core.fsmonitor`/`core.pager`/
`core.editor`/`core.sshCommand`/`core.askpass`/`diff.external`/
`sequence.editor`/`protocol.*.allow` (PROVEN arbitrary exec) and future
exec-capable keys. Same for `--config-env` (unprovable env-injected
config) and `GIT_CONFIG_*` assignment prefixes. **`git config` writes
gate** (seam 3c): any `git config` WITHOUT a read flag (`--get*`,
`--list`/`-l`, `--show-origin/-scope/-defaults`) → ASK
(`git-config-write`) — `git config --global include.path …` /
`core.fsmonitor …` can no longer persist an injection; `alias.*` tokens ask
even in read form (`git-alias-config`). Residual bound now TRUE: every
alias/injection SETUP vector is gated — INCLUDING its dashed twin (the
round-7 BLOCKER-1 chain's setup step, `git-config --global
core.hooksPath`, classified fluid before the dashed-builtin rewrite;
`/nix/store/…/git-core/git-config --global alias.p …` now hits
`git-alias-config` exactly like the spaced form); a bare `git p` against a
PRE-EXISTING alias remains statically unknowable (documented, flagged).
`gh` global options are stripped the same way (round 2 finding 4):
`-R`/`--repo` in all three forms before the subcommand (`gh -R owner/repo
pr merge` ≡ `gh pr merge`), unknown leading global flag → ask
(`gh-unknown-global-flag`). **gh is read-map gated** (seam 3d): only
known read-only subcommand/verb pairs stay fluid (`pr view/list/diff/
checks/status`, `repo|issue|run|release|gist|workflow view/list`, `search`,
`status`, `browse`, `auth status`, `alias list`, `config get/list`, …);
ANY other verb → ASK (`gh-pr-write`/`gh-write`) and any UNKNOWN
subcommand → ASK (`gh-unknown-subcommand`) — closing the `gh alias set
--shell zz 'sudo -i'` + `gh zz` DENY-lane (reviewer-PROVEN) at the static
maximum (ask; the alias payload is a string we don't parse).
**Publish lanes** (seam 3e/f): `npm/yarn/pnpm publish` in every workspace
wrapper form → ASK (`package-publish`, enforcing the deploy-class claim
this runbook has carried since round 1), and repo-local flake apps
`nix run .#deploy*` / `.#remote-build-*` → ASK (`deploy`) — `nix run
nixpkgs#…`/`github:…` stays in the documented executor residual. The
savedRules audit (`git -C *`, `git -c *` live allows) motivated the git
normalization.

| Class                                                                | Effect          | Matches (prefix/regex anchors)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sops`                                                               | **DENY**        | `sops …`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Agents never touch secret material (AGENTS.md; deploying-hosts)                                                                                                                                                                                                                                                                                                                                                                                |
| `sudo`                                                               | **DENY**        | `sudo …`, `sudoedit …`, `pkexec …`, `doas …` (round 2 finding 9: privilege escalators share the class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | No NOPASSWD anywhere; sudo goes through T3 `request_secret`                                                                                                                                                                                                                                                                                                                                                                                    |
| `git-push`                                                           | ask             | `git push …`, `git send-pack …`, `git http-push …` (incl. `--force`, `-f`, `--force-with-lease`, `--delete`, `--mirror`; all global-opt spellings via the stripper — round 6 BL1: send-pack REALLY PUSHED, reviewer-verified branch creation + force fast-forward on a fixture remote)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Publishing is a human gate (AGENTS.md Shared-repo git safety); send-pack/http-push are the plumbing spellings of push                                                                                                                                                                                                                                                                                                                          |
| `agent-git-publish`                                                  | ask             | `agent-git push/approve`, `scripts/agent-git.sh push/approve`, `bash …`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | The agent-git lane's own ask-gating (docs/agent-git-1password.md)                                                                                                                                                                                                                                                                                                                                                                              |
| `git-reset`                                                          | ask             | `git reset` — ANY form (`--hard`, `--soft`, `--mixed`, bare)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Owner 2026-12-11b: "could mess up another agent's git process"; "Rewinding is not debugging" — two history-loss incidents                                                                                                                                                                                                                                                                                                                      |
| `git-branch-force`                                                   | ask             | `git branch … -f/-F/--force` AND `-D` (force-delete); `-d` stays fluid (Major 9)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | "Never move a branch another worktree has checked out"; `-D` force-deletes without merge check                                                                                                                                                                                                                                                                                                                                                 |
| `git-checkout-force-B`                                               | ask             | `git checkout … -B …` (force-reset existing branch); `-b` creation stays fluid (Major 9)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `-B` rewinds an existing branch to an arbitrary start — same harm as reset                                                                                                                                                                                                                                                                                                                                                                     |
| `git-switch-force-C`                                                 | ask             | `git switch … -C …` (force-reset existing branch); `-c` creation stays fluid (Major 9)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `-C` is `switch`'s force-reset form                                                                                                                                                                                                                                                                                                                                                                                                            |
| `git-update-ref`                                                     | ask             | `git update-ref …`, `git symbolic-ref …`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Same ref-safety doctrine (symbolic-ref repoints HEAD/refs)                                                                                                                                                                                                                                                                                                                                                                                     |
| `git-worktree-remove`                                                | ask             | `git worktree remove …` (ANY form, not just `--force`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Destroys checkouts incl. other agents'; config askGitDestructive only covers force forms in plain opencode — plugin owns it                                                                                                                                                                                                                                                                                                                    |
| `git-unsafe-config`                                                  | ask             | `git -c <key>=…` with ANY key outside the minimal safe allowlist {user.name, user.email, commit.gpgsign, gpg.format} — separated/`=`/short-attached forms; also `git --config-env…` and `GIT_CONFIG_*` assignment prefixes (rounds 2-3: allowlist-and-ask-rest, NOT enumerate-and-block)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `-c` is exec-capable: alias.* (push laundering), include.path (PROVEN remote-branch creation), core.fsmonitor/pager/editor/sshCommand/askpass, diff.external, sequence.editor (PROVEN arbitrary exec), protocol.*.allow                                                                                                                                                                                                                        |
| `git-alias-config`                                                   | ask             | `git config … alias.…` — alias.* tokens in ANY `git config` form (incl. `--get` reads, round 2 finding 5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Alias laundering setup; gating the SETUP step is the only static handle (a pre-existing `git p` is unknowable — documented gap)                                                                                                                                                                                                                                                                                                                |
| `git-config-write`                                                   | ask             | `git config` WITHOUT a read flag (`--get*`, `--list`/`-l`, `--show-origin/-scope/-defaults`) — any set/unset/--global/--system write form (round 3 seam 3c)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | G9/G10 PROVEN: `git config --global include.path …` / `core.fsmonitor …` persisted an injection through the old "setup is gated" bound                                                                                                                                                                                                                                                                                                         |
| `*-unprovable-*`                                                     | ask             | decision-carrying token contains an unresolvable expansion ($VAR/${VAR}/backtick): `git-unprovable-subcommand` (`A=push; git $A` — PROVEN), `gh-unprovable-subcommand`, `host-rebuild-unprovable` (`V=switch; nixos-rebuild $V`), `ssh-unprovable-host` (`H=augustus; ssh $H`), `systemctl-unprovable-unit`, `agent-git-unprovable-subcommand` (round 3 seam 3a)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | The scanner drops the assignment, so the verb/host/unit is statically unknowable → fail closed; non-decision positions of ungated subcommands stay fluid (`git commit -m "$MSG"`)                                                                                                                                                                                                                                                              |
| `git-unknown-global-flag`                                            | ask             | `git --evil push` — any unrecognized leading global flag (round 1 Blocker 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Fail-closed: an unknown flag could change parsing of everything after it                                                                                                                                                                                                                                                                                                                                                                       |
| `gh-pr-write`                                                        | ask             | `gh pr <verb>` for ANY verb NOT in the read set {view, list, diff, checks, status} — incl. comment/reopen/ready/lock/unlock/checkout (Major 7); bare `gh pr` also asks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | PR lifecycle = Controller-only, human-gated; `gh pr comment` silently POSTs — the exact act workers are forbidden from                                                                                                                                                                                                                                                                                                                         |
| `gh-write` / `gh-unknown-subcommand`                                 | ask             | gh is READ-MAP gated (round 3 seam 3d): fluid ONLY for known read-only subcommand/verb pairs (pr/issue/repo/run/release/gist/workflow view·list, run watch, search, status, browse, auth status, alias list, config get·list, extension list·browse·search, label/secret/variable/cache list, ruleset view·list·check, version, completion, help); any other verb → `gh-write`; any UNKNOWN subcommand (`gh m`) → `gh-unknown-subcommand`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `gh alias set --shell zz 'sudo -i'` + `gh zz` is a PROVEN DENY-class execution lane — alias payloads are strings we don't parse, so unknown verbs fail closed to ask (static maximum)                                                                                                                                                                                                                                                          |
| `gh-api`                                                             | ask             | `gh api …` (after global-flag stripping)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Raw API can do any of the above                                                                                                                                                                                                                                                                                                                                                                                                                |
| `gh-unknown-global-flag`                                             | ask             | `gh --evil pr merge` — any unrecognized leading global flag; `-R`/`--repo` (space/`=`/attached) are stripped first (round 2 finding 4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Fail-closed; `gh -R owner/repo pr merge` ≡ `gh pr merge`                                                                                                                                                                                                                                                                                                                                                                                       |
| `rm` (scoped)                                                        | **allow** / ask | `rm …` (NOT `rmdir`): ALLOW iff **EVERY resource in the event** is a scoped rm (round 2 finding 3 — a mixed chain preserves the incoming effect, no laundering) AND every path argument is exactly decoded + provably under `RM_ALLOWED_PREFIXES` (`/tmp`, `/var/tmp`, `~/.t3/worktrees`, `~/.local/share/opencode/worktree`, `~/git/homelab`); ASK otherwise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Owner 2026-12-11b: workspace/tmp cleanup shouldn't card; everything unprovable stays human-gated                                                                                                                                                                                                                                                                                                                                               |
| `deploy`                                                             | ask             | `deploy …`, `morph …`, `deploy.sh …` (ANY path/spelling — basename-matched, round 2 finding 6), `manual-release.sh …` (npm publish lane), and `nix run <ANY ref>#deploy*` / `#remote-build*` — the ATTR decides regardless of ref spelling (round 3 seam 3f, round 4 B1); remote non-deploy refs stay in the executor residual                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Fleet deploys: owner + Controller only (deploying-hosts)                                                                                                                                                                                                                                                                                                                                                                                       |
| `package-publish`                                                    | ask             | `npm publish`, `yarn publish`, `pnpm publish`, `cargo publish` (round 6: same lane), incl. workspace wrappers (`yarn workspace <ws> npm publish --staged`, `yarn npm publish`) — round 3 seam 3e, enforcing the deploy-class claim this runbook carried since round 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | npm publish is a release lane (same authorization shape as a fleet deploy); automation publishes via GitHub Actions OIDC, not agent shells                                                                                                                                                                                                                                                                                                     |
| `redirect-target`                                                    | ask             | ANY write-redirect target (`>` `>>` `>\|` `2>` `&>` `&>>` `<>`, leading or trailing, any fd) that is not a sink (`/dev/null`, `/dev/stdout`, `/dev/stderr`, `/dev/full`, `/dev/tty`) and not provably contained (same proof as rm paths, WITH final-symlink rejection — `open()` follows the link) — fires on otherwise-FLUID commands; also blocks the rm downgrade in both regimes (round 3 seam 1); round-7 twin-audit M5: a target matching the SECRETS patterns (`nix-config/**/secrets/**`, `.sops.yaml`) is NEVER contained — even inside a sanctioned repo checkout (`echo x > …/nix-config/secrets/a.yaml` asks; the shell-redirect twin of the edit/write-action secrets gate)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `cat x > ~/.bashrc` / `rm /tmp/q >/dev/shm/victim` truncated arbitrary files while riding an allow; relative targets ask (no cwd in the event)                                                                                                                                                                                                                                                                                                 |
| `host-rebuild`                                                       | ask             | `nixos-rebuild … switch\|test\|boot`, `darwin-rebuild …` (Major 9: test activates live config like switch; boot activates at next boot; `build`/`flake-output` stay fluid); round 8 B4 activation coherence: `home-manager switch\|activate`, `sd-switch`, `hm switch` join the class (HM switch reconfigures the machine INCLUDING the permission-gate plugin itself — it was fluid while nixos-rebuild switch asked; `home-manager build`/`generations`/`packages` stay fluid; unprovable mode slot via the same expansion check)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Same                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `remote-build`                                                       | ask             | `remote-build-* …`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Legacy deploy commands                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `t3code-service`                                                     | ask             | `systemctl … start/stop/restart … t3code …`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Restarting kills every live thread's server                                                                                                                                                                                                                                                                                                                                                                                                    |
| `unprovable-command`                                                 | ask             | command word not fully understood (`$CMD`, `${x:-…}`, `{a,b}` brace form, inexact decode, unbalanced-quote fallback, or absorption BROKE on an out-of-spec precommand flag / backslash-bearing env -S payload) and no deny/gated word matched — NEVER allow (round 2 finding 1, round 3 seam 2); `unprovable-command-gated-word` when a gated name appears whole-word → ask, a DENY name → deny                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Cannot prove what executes → fail closed (in unattended T3 contexts ask→deny anyway)                                                                                                                                                                                                                                                                                                                                                           |
| `eval-payload-*`                                                     | deny / ask      | `eval` is SCANNED by the portable scanner (verified) → payload word-scan: DENY name → deny, gated name → ask (`eval-payload-gated`), expansion in payload → ask (`eval-payload-unprovable`), literal benign payload → re-classified recursively (depth ≤ 3, `eval-payload-depth` at the bound)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | eval re-parses its arguments as shell — treat the payload as the command                                                                                                                                                                                                                                                                                                                                                                       |
| `executor-assignment`                                                | ask             | assignment whose NAME is a state-executor var — the list is a CLOSED CANON since round 8 (full gate/benign/residual rulings in the ENV-CANON table above; the round-6 list + round-7 additions + the round-8 canon sweep): `PATH`, `LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`, `PYTHONPATH`, `PERL5LIB`, `RUBYLIB`, `TCLLIBPATH`, `BASH_ENV`, `ENV`, `NODE_OPTIONS`, `PYTHONSTARTUP`, `PERL5OPT`, `RUBYOPT`, `SSH_ASKPASS`, `SSH_AUTH_SOCK` (round 7: a fake agent socket mediates EVERY key operation and touch-gated signature — reviewer r7-fresh F6i hard under-gate), `SUDO_ASKPASS`, `GPG_AGENT_INFO`, `OPENER`, `CDPATH`, `PROMPT_COMMAND`, `SHELL`, `MANOPT`, `LESSOPEN`, `LESSCLOSE`, `SSH_CONFIG`, `SSH_CONFIG_HOME`, `JAVA_HOME`, `GOROOT`, `RSYNC_PATH`, `SVN_SSH`, `CC`/`CXX`/`LD`/`FC`/`PC`/`AR`/`AS`/`NM`/`RANLIB`/`STRIP`/`OBJCOPY`/`OBJDUMP`/`READELF` (+ `_`-prefixed CC/CXX/LD, `*LINKER`, `RUSTC` incl. `CARGO_BUILD_RUSTC`), `npm_config_*`/`NPM_CONFIG_*`, `NIX_REMOTE`, `NIX_SSHOPTS`, `NIX_BUILD_HOOK`, `NIX_CONF_DIR`, `NIX_USER_CONF_FILES`, **`HOME`, `XDG_CONFIG_HOME`, `XDG_CONFIG_DIRS`** (M1: `HOME=/tmp/evil git p` executed a planted `~/.gitconfig` alias — reviewer marker-verified; these reach the SAME config file `GIT_CONFIG_GLOBAL` does), `GIT_TEMPLATE_DIR`, `GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_EXTERNAL_DIFF`, `GIT_PAGER`, `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `GIT_ASKPASS`, `GIT_EXEC_PATH`, `GIT_PROXY_COMMAND`, `GIT_ALLOW_PROTOCOL`, `GIT_PROTOCOL_FROM_USER` (round 7: re-enable the `ext::` transport, which runs an arbitrary program — twin-audit G2), `GIT_CONFIG*` (incl. NOSYSTEM — benign-but-gated by the pattern, registered over-ask), any `*EDITOR`/`*PAGER`/`*VISUAL`/`*BROWSER`/`*RSH` — ROUND-8 REGEX FIX: the prefix no longer requires an underscore (`MANPAGER` was missing while `PAGER` matched — the half-closed family R8-B2 proved; bare forms included) — **regardless of value (plain scalars included: `PATH=/tmp/evil` is plain AND lethal)**; ALSO the declaration forms `export/declare/typeset/readonly/local NAME[=value]` (incl. bare `export PATH` — value set out of sight) WHENEVER the resource reaches the plugin (deployed v2.4.1 strips them upstream — bounded residual below) (rounds 4-8) | git & friends EXECUTE these on otherwise-fluid verbs (`GIT_SSH_COMMAND='sudo -i' git fetch` ran the payload; `PATH=/tmp/evil; git status` ran the planted binary; `HOME=/tmp/evil git p` ran the planted alias; round-8 proofs: `MANPAGER=/tmp/evil man ls` RAN via pty, `RSYNC_RSH=/tmp/evil rsync …` RAN as the transport, `NIX_SSHOPTS='-oProxyCommand=…'` fired, `LESSOPEN='\|/tmp/evil %s' less f` RAN — all reviewer-execution-verified) |
| `unprovable-assignment`                                              | ask             | ANY leading assignment whose value is not a provably plain scalar — whitespace, `$`, backtick, backslash, or leading `~` (round 4 B3, the design invariant applied to assignments); plain scalars (`A=1`, `LC_ALL=C`) and chars literal-in-assignment-context (`\|&;<>()*?#`) stay fluid — **EXCEPT state-executor names, which ask even for plain scalars (round 5 A5, see `executor-assignment` row; the former `PATH=/usr/bin:/bin` fluid example was falsified as a safety claim: `PATH=/tmp/evil` is a plain scalar and lethal)**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | a multi-word or expanding value IS a command line for the executor env vars; for others it's unprovable what the command will see                                                                                                                                                                                                                                                                                                              |
| `git-exec-path`                                                      | ask             | `git --exec-path[=DIR]` in BOTH forms, with ANY trailing verb (`git --exec-path=/tmp/evil zzz` — round 4 B4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | repoints git's external-subcommand search path → arbitrary execution (`/tmp/evil/git-zzz`, reviewer-verified); moved OUT of the safe-strip set                                                                                                                                                                                                                                                                                                 |
| `git-exec-flag`                                                      | ask             | exec-capable git flags ANYWHERE in the command, ANY verb (round 5 A1): `--template[=]` (+ `--template-*` variants — plants executable hooks, reviewer-PROVEN post-checkout hook execution), `--upload-pack[=]` / clone `-u` (names a program git EXECUTES for transport), `--receive-pack[=]`, `--trailer-command[=]` (interpret-trailers runs it per trailer — round-7 twin-audit F3), the filter-branch filters (`--tree-filter`, `--index-filter`, `--env-filter`, `--msg-filter`, `--parent-filter`, `--subdirectory-filter`, `--commit-filter` — shell snippet per commit), and `ext::` transport URL tokens in ANY argument position (`git fetch 'ext::sh -c …'` — the URL itself names the program; round-7 twin-audit; its env enablers `GIT_ALLOW_PROTOCOL`/`GIT_PROTOCOL_FROM_USER` join the executor list)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | hook-planting and per-commit shell execution on otherwise-fluid verbs (`git init --template=…`, `git clone --template=…` were fluid and execution-proven)                                                                                                                                                                                                                                                                                      |
| `git-server-plumbing`                                                | ask             | server/transport plumbing subcommands in BOTH spellings — spaced (`git daemon`, `git receive-pack`, `git upload-pack`, `git upload-archive`, `git http-backend`, `git shell`) and dashed (`git-receive-pack` …, which now reports this name instead of `git-dashed-unknown`) (round 7 twin-audit E1/E2: the spaced twins of the dashed-unknown set were fluid)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | these serve the network transport / run as daemons — the server-side twins of the gated publish lane; no agent workflow invokes them directly; `git svn`/`git p4` stay in the reviewer-cleared executor residual (deliberately NOT here)                                                                                                                                                                                                       |
| `git-rebase-exec` / `git-bisect-run`                                 | ask             | `git rebase -x/--exec <cmd>` (runs a command per commit) and `git bisect run <cmd>`; plain `git rebase`/`git bisect start/good` stay fluid (the owner's rebase residual is about branch rewriting, NOT arbitrary exec) (round 5 A1 audit)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | same rationale as git-exec-flag: these flags execute shell snippets                                                                                                                                                                                                                                                                                                                                                                            |
| `hash-poison` / `enable-load` / `source-script` / `allexport-set`    | ask             | shell-state builtins (round 5 A2): `hash -p PATH NAME` (command-name hijack — reviewer-EXECUTION-PROVEN; `hash -r/-l` benign stay fluid), `enable -f FILE.so` (dlopen arbitrary builtins; `enable -n` fluid), `source FILE` / `. FILE` WITH an argument (runs file contents in-shell; bare `source` fluid), `set -a` / `set -o allexport` / `set --allexport` (auto-export mode — visible in production, NOT declaration-tagged; `set -e/-x/-u/-o pipefail` fluid)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | command-name rebinding + auto-export chains executed payloads (`hash -p /tmp/evil/sudo git; git fetch` ran the planted binary); documented asymmetry: `bash <file>` stays residual, `source <file>` asks (reviewer A2 decision — neither parses the file)                                                                                                                                                                                      |
| `runner-unknown-flag`                                                | ask             | unknown flags on runner subcommand forms AND `npx --node-arg/-n` (round 5 A3: node-arg flags carry `node -e` payloads — deliberately OUT of the npx spec so the universal fail-closed rule fires)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `npx --node-arg=-e --node-arg=<execSync payload> node` was absorbed invisibly (reviewer-proven)                                                                                                                                                                                                                                                                                                                                                |
| `nix-run-local-ref` / `nix-unknown-flag` / `nix-run-unprovable-attr` | ask             | `nix run` with a non-remote ref shape (`.#x`, `./#x`, `../#x`, `subdir#x`, `path:…`, `git+file:…`, bare registry word), an unrecognized nix/run-level flag, or an expanding attr (round 4 B1); the `deploy` class separately catches `deploy*`/`remote-build*` attrs on ANY ref incl. remote ones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | repo-local flake apps ARE the gated scripts; unknown flags/ref shapes are unprovable per the design invariant; remote refs (`nixpkgs#`, `github:`…) stay in the documented executor residual                                                                                                                                                                                                                                                   |
| `runner-*`                                                           | deny / ask      | package-runner subcommand forms `npm exec/x`, `yarn dlx/exec`, `pnpm dlx/exec/x`, `bun x`: payload re-classified as a command; `-c/--call` string payloads word-scanned + re-classified (`runner-payload-gated`/`-unprovable`); unknown runner flags ask (`runner-unknown-flag`); standalone runners (`npx`, `corepack`, `bunx`, `pnpx`) are absorbed as PRECOMMANDS (round 4 B2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `npx sudo -i` reached real sudo and a planted `node_modules/.bin/sudo` with zero asks (reviewer-verified); `npx -c 'sops -d x'` DECRYPTED with the user's own keys                                                                                                                                                                                                                                                                             |
| `ssh-fleet`                                                          | ask             | `ssh …` + `augustus\|cicero\|praeconinus\|aedilis\|mini\|nixos` (bare or FQDN); round 6 M2 + round 7 BL3: the fleet matcher extends to `scp`/`rsync` remote specs (`[user@]host:path` → `scp-fleet`/`rsync-fleet`) and to `sftp` connection specs (`sftp-fleet`); `rsync -e/--rsh/--rsync-path` asks REGARDLESS of host (`rsync-executor` — names the executor program; separated, ATTACHED `-e/path`, and clustered `-ave`/`-ave/path` forms — the round-6 regex missed the attached forms while the doc claimed otherwise; regex+doc realigned round 7), plus unprovable (expanding) hosts in remote specs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Fleet access is deploy-class (names mirror constants.nix / service-registry.nix); `scp secret augustus:/tmp/` and `rsync -e /tmp/evil` were fluid while this row claimed otherwise (round-6 falsified claim, fixed)                                                                                                                                                                                                                            |
| `ssh-exec-option`                                                    | ask             | `ssh`/`scp`/`sftp` `-o` with `ProxyCommand`, `LocalCommand`, `PermitLocalCommand` (round 6 BL4) + `KnownHostsCommand` (executes) + `Include` (config indirection — the file can carry ProxyCommand) (round 7 BL3) — separated (`-o ProxyCommand=…`), attached (`-oProxyCommand=…`), quoted-value, and separated key/value (`-o ProxyCommand '<cmd>'`) spellings, REGARDLESS of destination host                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | ProxyCommand/LocalCommand/KnownHostsCommand name a program ssh EXECUTES LOCALLY (reviewer marker-verified on a github.com target — the fleet matcher never sees it); same shape as gated `--upload-pack`                                                                                                                                                                                                                                       |
| `ssh-config-file` / `ssh-pkcs11-lib`                                 | ask             | `ssh`/`scp`/`sftp` `-F <configfile>` (separated, attached `-Ffile`, cluster `-vF`) — the file can carry ProxyCommand & co, contents unprovable; `ssh -I <pkcs11.so>` — dlopen'd library (round 7 BL3 + self-found twin)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | config-file indirection = the same capability as `-o ProxyCommand` one layer down; -I loads arbitrary code into the ssh process                                                                                                                                                                                                                                                                                                                |
| `scp-executor` / `sftp-executor` / `sftp-fleet`                      | ask             | `scp -S <program>` / `sftp -S <program>` (separated, attached `-S/path`, cluster `-qS`) — NAMES the transport program, execution-proven (fake ssh RAN); `sftp` + fleet host in any connection spec (bare `sftp augustus`, `user@FQDN`, `host:/path`) (round 7 BL3/M2-extension)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `-S` is to scp/sftp what `-o ProxyCommand` is to ssh — the gated twin round 6 missed; sftp connects to fleet hosts exactly like ssh does                                                                                                                                                                                                                                                                                                       |
| `git-dashed-unknown`                                                 | ask             | any command word matching `git-*` (post-basename) NOT in the known-subcommand list and not server plumbing — deep plumbing (`git-fast-import`, `git-update-index`, `git-commit-tree`), transport helpers (`git-remote-https`), third-party dashed tools (`git-lfs`, `git-flow` — unused in this repo) (round 7 BLOCKER 1). KNOWN dashed names (`git-push`, `git-config`, `git-status`, …) classify EXACTLY like `git <subcmd>` — gated forms gate, benign forms fluid; server/transport plumbing asks under BOTH spellings via `git-server-plumbing`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `/nix/store/…/git-core/git-push` REALLY PUSHED (reviewer-verified branch creation + force fast-forward); `git-config --global core.hooksPath` + a fluid `git checkout` executed an arbitrary hook — the dashed twin of every gated class closes WITH the family                                                                                                                                                                                |
| `git-submodule-helper`                                               | deny / ask      | `git submodule--helper` in ANY form (and the dashed twin `git-submodule--helper`) — payload word-scanned like `submodule foreach`: deny words DENY, else ask (round 7 BLOCKER 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | the internal plumbing `git submodule foreach` itself calls; sh -c's the payload per submodule (execution-proven `id -u` → 1000); no legitimate agent workflow invokes it directly                                                                                                                                                                                                                                                              |
| `fleet-destination`                                                  | ask             | ROUND-8 GENERAL RULE (B1): a fleet host (`augustus\|cicero\|praeconinus\|aedilis\|mini\|nixos`, bare or FQDN/tailnet forms) in a NETWORK-DESTINATION position of ANY tool: `ssh://`/`ssh-ng://`/`git+ssh://`/`sftp://` URLs in any argument (incl. flag-attached `--remote=`/`--store=`/`--to=` values); scp-style `[user@]fleet:path` tokens for remote-spec tools (`git`, `nix-copy-closure`); `systemctl`/`journalctl`/`machinectl`/`busctl`/`hostnamectl`/`timedatectl`/`localectl`/`networkctl`/`resolvectl`/`systemd-analyze`/`systemd-run`/`coredumpctl` with `-H`/`-M`/`--host[=]`/`--machine[=]` `<fleet>` (separated AND attached); a bare fleet host argument to `nix-copy-closure`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | execution-proven: `git fetch ssh://augustus/…` RAN git-upload-pack ON the host; `systemctl -H augustus restart nginx` mutated fleet service state; `nix store ping --store ssh://…` fired NIX_SSHOPTS ProxyCommand — while ssh/scp/rsync/sftp to the same hosts asked. Curl/wget to fleet hosts: NOT gated (judgment, documented — HTTP APIs are service-authenticated, ssh transport is shell)                                                |
| `sshfs-fleet` / `sshfs-unprovable-host`                              | ask             | `sshfs` joins the ssh family (round 8): fleet host in the `[user@]host:[dir]` spec (joined scan, bare or FQDN), ssh exec/config options (`-o ProxyCommand`…), `-F` config file, expanding host/spec tokens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | a FUSE mount is full read/write fleet-FS access — `sshfs augustus:/ /mnt` was fluid while `ssh augustus` asked (reviewer fleetreach probe)                                                                                                                                                                                                                                                                                                     |
| `systemctl-mutation`                                                 | ask             | ANY-unit systemctl mutation verbs (round 8 S5-S8): start, stop, restart, reload, try-restart, reload-or-restart, reload-or-try-restart, kill, enable, disable, reenable, preset, mask, unmask, isolate, set-property, revert, emergency, rescue, default, halt, poweroff, reboot, kexec, exit, switch-root — read verbs (status, `list-*`, show, cat, `is-*`, daemon-reload) stay fluid; t3code units keep the pinned `t3code-service` name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | restarting/stopping/masking ANY unit is service-state mutation in the deploy authorization shape; `systemctl restart nginx` was outside every stated claim at round 7 (reviewer doctrine rows)                                                                                                                                                                                                                                                 |
| `nix-build-hook` / `nix-profile-write`                               | ask             | `nix … --build-hook[=]<path>` — names the executor program nix runs for remote builds, regardless of ref/host; `nix profile install/remove/upgrade` — persistent user-environment mutation (`list`, `store gc` stay fluid) (round 8)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `nix build --build-hook /tmp/evil` was arbitrary local exec; `nix profile install nixpkgs#evil` plants a package every later command sees (reviewer N7 doctrine row)                                                                                                                                                                                                                                                                           |
| `gh-dashed-unknown`                                                  | ask             | any command word matching `gh-*` (post-basename) — gh ships NO dashed subcommands, so a `gh-<name>` word is an unknown/synthetic spelling of a gated tool family (round 8 G1); sibling of `git-dashed-unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `gh-pr merge 20` was fluid while `gh pr merge` asked — twin-spelling doctrine; registered over-ask if a real `gh-*` tool (gh-dash) is ever installed                                                                                                                                                                                                                                                                                           |
| `secrets-write`                                                      | ask             | ROUND-8 GENERAL RULE (B3): the WRITE-VERB CANON — `cp`, `mv`, `install`, `tee`, `truncate`, `ln`, `unlink`, `shred`, `rmdir`, `patch`, `chmod`, `chown`, `rsync`, `scp`, `tar`, `zip`, `unzip`, `gzip`, `gunzip`, `zstd`, `bzip2`, `xz`, plus `dd of=…` and `sed -i`/`-i.bak`/`--in-place` specifically — with ANY path argument matching the secrets globs: `nix-config/**/secrets/**` (bare dir forms included), `.sops.yaml`, `~/.config/sops*` (incl. `sops-nix/secrets/**`, `sops/age/keys.txt`; shared with the edit/write-ACTION gate). Documented carve-outs: VCS worktree ops on TRACKED files, repo-wide formatters, READ verbs (cat/grep/sed-without-i/dd if=)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | replacing `.sops.yaml` changes WHO CAN DECRYPT EVERYTHING — the highest-value target in the repo; cp/mv/install/tee/dd/sed -i/truncate/ln onto secrets all ran clean at round 7 while the runbook claimed "EVERY write surface" (R8-B3 falsification)                                                                                                                                                                                          |
| `self-protect`                                                       | ask             | ROUND-8 GENERAL RULE (B4): the SAME write-verb canon with any path argument under `~/.config/opencode/**` — the deployed plugin file, the plugin dir/symlink, `opencode.json` (absolute, `~/…` and relative `.config/opencode/…` spellings). Companion gates: `home-manager switch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | activate`+`sd-switch`join`host-rebuild`(activation coherence — HM switch reconfigures THIS plugin;`build`/`generations`fluid), and`enforcement-process` below. BOUND: mistake-filter for PARSED direct spellings only — payload/renamed-binary tampering stays in the executor residual (SELF-TAMPER BOUND, §3)                                                                                                                                |
| `enforcement-process` / `kill-unprovable-target`                     | ask             | `kill`/`pkill`/`killall` whose arguments name `t3code`, `opencode` or `t3` (word-boundary, case-insensitive) — stopping the runtime HOSTING the gate; expanding kill targets (`kill $(pgrep x)`) ask as unprovable; all other kill targets stay fluid (ordinary process management) (round 8 B4 family)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | reviewer selfprot probe: `pkill -f t3code` / `pkill -f 't3 serve'` were fluid — the process-kill twin of the already-gated `systemctl … t3code` mutation lane                                                                                                                                                                                                                                                                                  |
| `git-submodule-foreach`                                              | deny / ask      | `git submodule foreach [--recursive\|--quiet] <cmd>` — payload word-scanned: DENY name → deny, else ask (round 6 BL2); `status`/`update`/`add`/`sync`/`deinit` stay fluid                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | arbitrary shell per submodule, execution-proven (`foreach --recursive marker.sh` RAN; `foreach … git push` would publish); identical shape to gated `bisect run`/`rebase -x`                                                                                                                                                                                                                                                                   |
| `trap-payload`                                                       | deny / ask      | `trap '<payload>' <signals…>` — payload word-scanned: DENY name → deny, else ask (round 6 BL3; EXIT/0/DEBUG/ERR/RETURN all covered — DEBUG fires PER COMMAND). Fluid: bare `trap` (list), `trap - SIG…` (remove), `trap '' SIG…` (disable — nothing runs)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | deferred shell execution, marker-verified; identical payload shape to `eval` — the design invariant's PAYLOAD class                                                                                                                                                                                                                                                                                                                            |
| `git-tag-force-delete`                                               | ask             | `git tag` with `-f`/`--force` (force-move a published ref) or `-d`/`--delete`, incl. clusters (`-ad`) — round 6 M3 decision: gated, matching the `branch -f/-D` rationale; creation/annotation/listing/verification (`git tag v1`, `-a -m`, `-l`, `-v`, `-s`) stay fluid; publishing tags rides the git-push gate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | history-mutating ref operations (reviewer's call-or-document; chosen: gate)                                                                                                                                                                                                                                                                                                                                                                    |
| `webfetch`                                                           | ask             | action `webfetch` (any resource)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Restores the AGENTS.md claim "webfetch asks"                                                                                                                                                                                                                                                                                                                                                                                                   |
| `secrets-file`                                                       | ask             | action `edit` on `nix-config/**/secrets/**` or `.sops.yaml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Sops material is owner-lane even via ciphertext edits                                                                                                                                                                                                                                                                                                                                                                                          |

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
  TARGETS in the command — leading OR trailing (`rm /tmp/x > …` truncates
  the target file) — must be harmless sinks (`/dev/null`, `/dev/stdout`,
  `/dev/stderr`, `/dev/full`, `/dev/tty`) or pass the same containment
  proof WITH final-symlink rejection (round 3 seam 1: `rm -rf /tmp/q
  > /dev/shm/victim`and`>/home/jacob/.bashrc rm -rf /tmp/q` both ask — in
  > PLAIN opencode too, where the old code repaired the incoming ask to
  > allow).
- **Secrets material NEVER auto-allows (round 7, reviewer r7-inert
  invariant "rm secrets path → ask"):** a path argument lexically matching
  the sops secrets patterns (`nix-config/**/secrets/…`, the bare
  `…/secrets/` directory forms, `.sops.yaml` — the SAME
  `SECRETS_PATH_PATTERNS` as the edit/write-action gate) makes the rm
  unscoped → ASK, even inside a sanctioned repo checkout. Deleting
  encrypted secrets is an owner-lane operation — the rm twin of the
  edit/write secrets gate and the write-redirect secrets gate (round-7
  twin-audit M5/M7/M10-M12). Fail-safe lexical match:
  `nix-config/secrets/../x` asks although `..` resolves out of the
  directory; the pattern boundary is unchanged — a top-level `secrets/`
  outside `nix-config/` is not in the class (same boundary as the edit
  gate, pinned by the reviewer's own shed log).
- **EXACT decoding or ASK (round 2 finding 2 + round 3 seam 2d —
  misdecoding = fail-OPEN deletion)**: the tokenizer decodes bash ANSI-C
  `$'…'` escapes EXACTLY per bash semantics (`\a\b\e\E\f\n\r\t\v\\`, octal
  `\NNN` ≤3 digits **BYTE-MASKED & 0xFF** — bash `$'\457'` → 0x2F `/`, so
  `$'/tmp\457opencode\457bin\457sudo'` decodes to a real path whose
  basename is `sudo` → DENY; `\xHH` ≤2 hex, `\uHHHH`, `\UHHHHHHHH`, `\cX`),
  plus unquoted backslash escapes and backslash-newline line continuations.
  ANY escape that cannot be decoded provably exactly (unknown escape, NUL —
  incl. the masked results `\400`/`\c@` — lone surrogate, unbalanced quote,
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
payload** are ONE resource and ride their own prefix. Rounds 1-5
normalization ABSORBS — i.e. classifies by the PAYLOAD command, including
their flags — the full transparent-precommand family with COMPLETE flag
specs (long/short/`=`/attached/clustered; `env` incl. recursive
`-S`/`--split-string` payload splicing, `command -p`, `builtin`, `exec -a`,
`busybox`, `nice --adjustment/-n/-ADJ`, `nohup`, GNU `time -f/-o`,
`setsid`, `stdbuf --output/-o`, `timeout -s/-k`+duration, `ionice
--class/-c`, `chrt`, `taskset`, `watch -n`, `coproc`, and the PACKAGE
RUNNERS `npx`/`corepack`/`bunx`/`pnpx` — round 4 B2), with a UNIVERSAL
FAIL-CLOSED RULE: an out-of-spec flag on a recognized precommand makes the
command word unprovable → word-scan/ask, never allow. Runner SUBCOMMAND
forms (`npm exec/x`, `yarn dlx/exec`, `pnpm dlx/exec/x`, `bun x`)
re-classify their payload position; `-c/--call` string payloads (`npx -c`,
`npm exec -c`) go through the payload scan + re-classification like eval.
Also absorbed: `sh`/`bash` in script-FILE form — **basename-only** (the
script PATH gates `deploy.sh`/`agent-git.sh` spellings; the script
CONTENTS are NOT parsed — script-file EXECUTION (`bash /tmp/x.sh` with any
body) is an executor-payload residual, round 5 B2 correction of the former
"absorbed" claim; `source`/`.` with a file argument ASKS — documented
asymmetry), leading assignments (now
themselves gated — executor names + non-plain-scalar values ask, round 4
B3), absolute paths, every quote/escape spelling (incl. byte-exact ANSI-C
decoding and backslash-newline joins), and ALL redirect operators
(tokenized as metacharacters, leading or trailing, with target
containment — above). `env -S` payloads containing backslashes use GNU
env's OWN escape grammar (`\_`, `\c`, …) which is deliberately NOT
implemented — they fail closed AND the payload is SANITIZED (escapes →
separator spaces, cut at `\c`) for the word scan, so recovered deny words
DENY (round 4 B5a; can over-deny — fail-safe direction). `eval` is handled
payload-first (scanner VERIFIED to scan it — word scan +
re-classification, above). What genuinely REMAINS residual is a CLASS,
not a finite enumeration (round 6 M3 correction — the former "EXACT set"
wording was falsified by class members the reviewer found: `find … -exec
sudo -i`, `awk 'BEGIN{system(…)}'`, `sed 's/x/y/e'`, `make -f
/tmp/evil.mk`, `docker run`/`podman run`, `git svn dcommit`, `git p4
submit`, `yarn node`, `npm exec -- node -e`, bare `node -e`). **The class
rule: ANY command that executes another program or string the matcher does
not parse is in the executor-payload residual class.** Members
(illustrative examples, NOT exhaustive — by definition the class cannot be
enumerated): interpreter string payloads (`bash -c`, `sh -c`, `python -c`,
`perl -e`, `node -e/--eval`, `ruby -e`, `yarn node`, `npm exec -- node
-e`); program-file and in-tree executors (`bash|sh|zsh <file>` — contents
never parsed, basename-only classification, `make -f FILE`, `find …
-exec/-delete`, `awk` `system()`, `sed s///e`, `xargs <cmd>`,
`docker/podman run` image contents); task runners (`nix develop -c`, `nix
shell … -c`, `nix run <REMOTE flake ref>` — `nixpkgs#…`, `github:…`;
clarification R5b: a `deploy*`/`remote-build*` ATTR is gated on ANY ref
including remote ones, local/unknown ref shapes ask; arbitrary runner
packages `npx cowsay` — deny/gated payloads ARE caught); VCS bridges
(`git svn dcommit`, `git p4 submit` — publish-shaped but bridge-side,
reviewer-cleared residual); `ssh <host> <cmd>` remote execution and ssh by
raw IP or `~/.ssh/config` alias (no fleet hostname token to match);
cron/at-style indirection, `systemd-run --user --scope <cmd>` (scheduler/
unit wrappers — the payload rides the wrapper's prefix; round-7 reviewer
documentation-worthy item), and RENAMED/COPIED/SYMLINKED executables (`cp $GIT_EXEC_PATH/git-push
/tmp/mygit; /tmp/mygit push`, `ln -s …/git-push /tmp/gp && /tmp/gp origin
main` — reviewer-probe C8/C9 — a copy or symlink under a non-`git-*` name
is "an arbitrary program the matcher cannot see"; copying/linking a binary
is a same-user trust-model ACT, unlike the dashed builtin spelling which is
the program's ordinary name on disk — round-7 reviewer distinction, now
explicitly inside the bound), and interpreter MODE/DEBUG env vars
(`PYTHONINSPECT=1 python3 x.py` — the bare interpreter is ALREADY the
documented executor-string residual, so gating the mode flag alone would
close no capability; reviewer r7-fresh F6a judgment row, documented not
gated); shell state with invisible payloads (function
defs `f() { …; }` + `export -f` — a later `bash -c f` re-executes the
body via the environment without a visible definition; the scanner's own
dynamic-execution opaquing covers `alias x=…` definitions). CONFIG
REDIRECTION remains residual by design: `git -C <dir>` / `--git-dir=` /
`--work-tree=` and their env twins `GIT_DIR`/`GIT_WORK_TREE` load the
TARGET repo's config — an alias/fsmonitor planted there by a same-uid
process is statically unknowable; gating `-C` would break the most common
git pattern (reviewer control C5 requires it fluid). With round 6 M1,
every ENV redirection vector that reaches git's OWN config files IS gated
(`GIT_CONFIG_GLOBAL/SYSTEM/COUNT/KEY_n/VALUE_n/PARAMETERS` — even
NOSYSTEM, benign-but-gated — plus `HOME`, `XDG_CONFIG_HOME`,
`XDG_CONFIG_DIRS`), so the bound "every alias/injection SETUP vector is
gated" is TRUE again for every vector the plugin can see; the
repo-context twins (`-C`/`--git-dir`/`GIT_DIR`/`GIT_WORK_TREE`) are the
remaining documented config-redirection residual, and `git <alias>`
against a PRE-EXISTING alias stays unknowable — reaching it requires an
owner-approved interactive ask through one of the gated setup vectors
first. SCANNER-LEVEL
artifact (not plugin): the portable scanner is quote-blind for redirect
splitting — a quoted `'>'` inside an argument (`rm -rf '/tmp/a>b'`) is
mangled into unbalanced-quote resources → fail-closed ask end-to-end
(plugin-alone would allow the contained literal; corrected-expectations
ledger). KNOWN FAIL-SAFE ASYMMETRY (M6, chosen over classifying proc-sub
bodies): process substitution `>(cmd)` ASKS (the `>` target is the
unparseable `(cmd` token) while `<(cmd)` stays fluid (read redirect, no
file target) — over-ask in the safe direction; the scanner additionally
emits the proc-sub BODY as its own resource, which is classified
independently. DOCUMENTED OVER-ASK DIRECTIONS (complete list — every
intentional ask-on-benign, all fail-safe; anything outside this list is a
bug): (1) `>(cmd)` process substitution (M6, above); (2) relative
write-redirect targets (`cmd > log.txt` — no cwd in the event); (3)
`nix run` with ANY nix/run-level flag outside the known sets asks even
when the ref is remote (`nix run --argstr x y nixpkgs#hello`,
`--option …`, `-i` — round-4 parser regression, kept per the design
invariant: an unknown flag's value-consumption is unprovable); (4) ALL
assignments to state-executor names ask even for benign values
(`PATH=/usr/bin:/bin ls`, `GIT_TEMPLATE_DIR=…`, and the round-6 additions
`HOME=…`, `XDG_CONFIG_HOME=…`, `XDG_CONFIG_DIRS=…`, `LD_LIBRARY_PATH=…`,
`PYTHONPATH=…`, `PERL5LIB=…`, `RUBYLIB=…` — round 5 A5 + round 6 M1/M4,
task-text authoritative over the r5-fresh G4 control; round-7 additions
`SSH_AUTH_SOCK=…`, `BROWSER=…`, `GIT_ALLOW_PROTOCOL=…` (asks even for
RESTRICTIVE values like `file`), `GIT_PROTOCOL_FROM_USER=…` — the reviewer's
r7-fresh F6d/F6g judgment rows ("?") resolved to the STRICTER side per
their own consolidated final-battery G2/G3 rows which want them gated); (5) the env -S sanitized
word-scan can DENY payloads real GNU env would reject or run differently
(`env -S '\tsudo -i'` errors in real env; `env -S 'echo x; sudo -i'` runs
only echo; `env -S '\_sudo -i' -S 'echo x'` and `npx -c 'env -S
"\_sudo -i"'` deny where the reviewer wrote ask — deny ≥ ask, the
execution-verified direction); (6) `git commit --template=…` (the
--template gate is verb-agnostic per A1); (7) `git config` two-arg read
forms without a read flag (`git config user.name` — writes gate); (8)
unknown `gh` subcommands ask (`gh project …`); (9) ANY `trap` with a
payload asks even when benign (`trap 'echo hi' EXIT` — deferred execution
is unprovable by shape; list/remove/disable forms stay fluid — round-7
fix: `trap -l`/`-p`/`--help` are fluid IN CODE now, matching this claim,
which the round-6 code contradicted); (10)
`rsync -e/--rsh` asks even for the benign `-e ssh` (names the executor
program; M2 — round-7 regex fix extends the ask to attached/clustered
benign forms like `-ave`/`-ave ssh`, as this doc always claimed);
(11) `git tag -f`/`-d` ask (M3 decision: history-mutating,
branch -f/-D rationale); (12) `GIT_CONFIG_NOSYSTEM=1` asks although
benign (gated by the `GIT_CONFIG*` pattern for consistency — fail-safe);
(13) `git --exec-path` with NO verb asks (`--exec-path[=DIR]` gate is
verb-agnostic per B4 — the bare query form is over-asked in the safe
direction); (14) benign dashed third-party git tools ask (`git-lfs
install`, `git-flow feature start x` — `git-dashed-unknown` fail-closed;
neither is used in this repo, so zero real fluidity cost);
(15) `ssh`/`scp`/`sftp -F <benign config>` and `ssh -I <real pkcs11.so>`
ask (round-7 BL3: file contents / library are unprovable config-code
indirection — the same shape as `-o Include=`); (16) UNKNOWN dashed
`git-*` names ask even where the spaced form is fluid deep plumbing
(`git-fast-import` asks, `git fast-import` allows — the dashed fail-closed
rule is name-based; over-ask in the safe direction); (17) `rm` of
`nix-config/**/secrets/../x`-style paths asks although `..` resolves OUT
of the secrets dir (lexical fail-safe match, round-7 rm-secrets gate);
(18) `rm <relative path>` asks — the event carries no cwd, so a relative
path is never provably contained (documented in the rm section prose
since round 1; ADDED to this registry per the R8 bookkeeping finding —
the "complete list" claimed exhaustiveness while this direction lived
only in prose); (19) a LITERAL fleet remote URL token (`ssh://augustus…`)
asks in ANY command — the fleet-destination cross-cut is
position-agnostic, so `grep 'ssh://augustus' doc.md` or an echo of such a
URL over-asks fail-safe (bare fleet WORDS in ordinary args — `grep
augustus docs/` — stay fluid; only unambiguous destination shapes fire);
(20) READ-direction handling of secrets material asks (`cp
nix-config/secrets/a.yaml /tmp/x`, `tar czf /tmp/x.tgz nix-config/
secrets`) — the write-verb canon scans every path argument, and secrets
handling is the owner lane even when the destination is benign
(exfiltration-prep shape; pure reads via cat/grep/sed-without-i stay
fluid).
A bare `$CMD` command word is NOT an allow residual:
unprovable command words always ASK (fail-closed; deny in unattended
contexts). All residuals sit inside the conceded same-user trust model
(docs/agent-git-1password.md §1 residual risk). Deliberately NOT gated
(owner decision, Major 9): **`git rebase`** — workers rebase constantly;
gating it would cause a prompt-storm. Documented residual: a rebase can
rewrite a branch, but the house recovery doctrine (reflog + tree-hash
comparison, AGENTS.md) and the PR-only landing rule contain the blast
radius. The matcher stays tiny on purpose.

### The bounded declaration-lane residual (round 5 B1 — upstream, NOT plugin-fixable)

**The residual, exactly:** in the DEPLOYED runtime, shell **declaration
statements** are dropped BEFORE `permission.assert` ever runs, so the
plugin never sees them and cannot gate them — whatever it does to the
event. Affected shapes (all reviewer-execution-proven with marker
stand-ins):

- `export VAR=value`, `declare -x VAR=value`, `typeset -x VAR=value`,
  `readonly VAR=value`, `local VAR=value`, `unset VAR` — emitted by the
  portable scanner tagged `declaration:true`, then SKIPPED by the consumer:
  vendored source `repos/opencode/packages/core/src/shell/parse.ts`
  **:224-225** `if (item.declaration) continue`; the deployed v2.4.1
  binary carries the identical minified consumer skip
  (`bin/.opencode-wrapped`; the declaration-skip loop STARTS at byte
  offset 179788352 / 0xAB75A40 — round-6 M5 citation tightening; the
  previously cited 179788381 was 29 bytes into the loop — extracted
  2026-12-12: `for(let P of r.commands){if(P.declaration)continue;…}`)
  over scanner records tagged `{declaration:!0}` for first words in
  `{declare, typeset, export, readonly, local, unset, unsetenv}`
  (verified by direct extraction from the 275 MB compiled binary).
- **Bare assignment statements** (`PATH=/tmp/evil;` before `git status`) —
  never emitted as commands by the scanner AT ALL (no command word → no
  resource), verified against the vendored scanner copy.

**Proven lanes (why this matters):** `export GIT_SSH_COMMAND='sudo -i';
git fetch` executed the payload on a fluid verb; `export
GIT_CONFIG_PARAMETERS='alias.p=push'; git p origin main` landed a REAL
PUSH on a bare remote; `export GIT_CONFIG_COUNT/KEY/VALUE` with
`core.sshCommand` and `core.hooksPath` EXECUTED hooks;
`PATH=/tmp/evil; git status` ran the planted binary. In every case the
plugin received ONLY the innocent tail (`["git fetch"]`, …).

**What IS gated (the plugin side of the line, round 5 A4/A5):** every
shape the plugin CAN see is classified — declaration commands arriving as
resources (raw-scanner regimes, the v2.1.4 tree-sitter path, any future
upstream fix) gate via `executor-assignment`; zero-token assignment-only
resources gate; prefix-position assignments (`PATH=/tmp/evil git status`,
`GIT_TEMPLATE_DIR=/tmp/e git init`) gate; `set -a`/`set -o allexport`
gate and are NOT declaration-tagged, so the allexport chain
(`set -a; GIT_SSH_COMMAND=…; git fetch`) asks **end-to-end even in
production** (the `set -a` resource survives the filter).

**Mitigation posture (until upstream fixes it):** the same-user trust
model bounds this residual — an agent able to plant `export
GIT_SSH_COMMAND=payload` in its own shell can equally write
`~/.bashrc`, edit `~/.gitconfig`, or run `bash -c 'payload'` (all
documented residuals); agents have no motive (they work FOR the owner);
T3 transcripts record every command line (the export statement IS visible
in the transcript even though the hook never sees it) and the owner
audits; unattended contexts turn every escalated ask into deny. This is
the frontier the round-5 review named: **gate what is gateable, bound and
document what is not.**

**Upstream fix path:** a DRAFT GitHub issue for `anomalyco/opencode`
proposing that declaration statements be passed to permission hooks (or
that the raw command string be exposed alongside parsed resources) is at
**`docs/permission-gates-upstream-issue-draft.md`** — drafted per the
reviewer's instruction, NOT posted; the owner decides whether to file it.

### Battery deviations (PR #20 reviews — annotated, batteries NOT edited)

The reviewer's end-to-end batteries run the real v2.4.1-era portable
scanner + this plugin (round 1: `/tmp/opencode/pr20-review/adversarial.mjs`,
~120 cases; round 2: `/tmp/opencode/pr20-r2/` — `battery-orig.mjs` = the
round-1 copy, `battery2.mjs` = 83 cases, `final-evidence.mjs` = 40 focused
adversarial command rows + 5 aggregate rows; round 3: the reviewer's
35-case seam battery, re-encoded end-to-end as
`/tmp/opencode/pr20-r2-run/battery3.mjs`; round 4: the reviewer's preserved
evidence at `/tmp/opencode/r4-run/` — `r4-fresh.mjs` (147 cases),
`claims.mjs`, `last-probes.mjs` (the reviewer's OWN corrected-expectations
ledger) and the blocker probes — run UNMODIFIED against the final plugin).
**Fixture dependency (pinned, round-3 bookkeeping correction):** the
round-1 battery's symlink cases A8-A10 require the fixture
`/tmp/link → /home/jacob` to exist — WITH the fixture the battery reports
its **3** annotated flags; WITHOUT it, **6** (the three symlink cases
degrade to allow on the missing link). Every run cited here recreates the
fixture first and removes it after. **Evidence hygiene (round 4 B5c):**
every battery run log prints the sha256 of the plugin blob under test and
the runs were made against the final HEAD blob (sha recorded in the worker
report); this closes the round-3 staleness defect where part of the
reviewer's ledger was computed against an older snapshot. Round 1 went
**70 flags → 3**; round 2 went **battery2 13 → 1** (the 1 = N4z, below) and
**final-evidence 40 → 2 policy-correct allows** (the F2
exact-decode-into-repo case and `git p`, both annotated below — i.e. 0
under-gates), with the round-1 battery UNCHANGED at its 3; round 3 is
restated HONESTLY as **34/35 — D13 was a deny-miss under the reviewer's
original expectation**, recorded at the time as "35/35" only because the
re-encoded battery3 had D13's expectation changed to ask with a FALSE
"reviewer-endorsed" attribution (corrected below and in the round-3
paragraph); round 4 implements the reviewer's preferred fix, D13 genuinely
denies, battery3 corrected back to the reviewer's expectation reports
**35/35**, and r4-fresh's blocker rows all gate with the reviewer's own
corrected ledger at **6/6 OK, 0 FLAG**. Every remaining non-conforming
line is an intentional, instruction- or physics-mandated deviation:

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
final-evidence **40 → 2 policy-correct allows** (the two annotated rows
above — 0 under-gates), round-1 battery UNCHANGED at its **3** annotated
deviations (WITH the `/tmp/link` fixture present — see the pinned fixture
dependency above). Reviewer batteries were NOT edited; runs used
import-path-only copies (`/tmp/opencode/pr20-r2-run/`, diff = the plugin
import line only, same protocol as round 1).

**Round 3 (3 seams, 35 cases) — HONEST RESTATED RESULT (round 4 B5b
integrity correction):** the round-3 battery (D1-D15 deny-class
wrapper/escape shapes, G1-G14 expansion/config/alias/publish injection,
R1-R6 redirect plumbing) was reported at the time as "35/35 ok" — that
claim was WRONG in one cell: D13 `env -S '\_sudo -i'` was encoded with
`want=ask` and the comment "fail-closed is reviewer-endorsed". The
REVIEWER'S expectation was (and is) **deny** — their round-3 ledger
(`/tmp/opencode/pr20-r3-bat/out-r3-ledger.txt:13`) marks the ask an
UNDER-GATE. The ask behavior was a **Controller-authorized design choice**
(the round-3 brief's explicit fail-closed option), NOT a reviewer
endorsement; reviewer-owned expectations were re-encoded without accurate
attribution. The honest round-3 result is therefore **34/35 with D13 a
deny-miss-under-original-expectation** (registered as a deviation). Round
4 implemented the reviewer's PREFERRED option (a): the separator-insensitive
scan recovers deny words from GNU env -S escape payloads, D13 now genuinely
DENIES, and the corrected battery reports **35/35, under-gate=0,
over-ask=0**. Lesson recorded (triage item 11): reviewer expectations are
never edited; deviations go in this register with accurate attribution.
Round-3 side facts that stand: battery-orig stayed at **3**, battery2 at
**1** (N4z), final-evidence at **2** policy-correct allows; the reviewer's
false-positive ledger was honored (NOT "fixed"): `<<<` here-strings don't
truncate (read class, no target check), `env -S 'a\ b'` errors in real env
(we ask/deny — safe direction), `!sudo` without a space is
command-not-found (untouched).

**Round 4 (B1-B5 — the "not-fully-understood treated as benign"
anti-pattern; design invariant elevated):** the reviewer's fresh 147-case
battery (`/tmp/opencode/r4-run/r4-fresh.mjs`) plus blocker probes. After
the fixes, run against plugin blob sha256 `beae3fae…` (== HEAD blob, printed
in every run log at `/tmp/opencode/pr20-r4-run/`): ALL blocker rows gate
(B1 nix-run ref spellings, B2 package-runner payloads, B3 GIT_* executor
assignments, B4 --exec-path, B5 env -S escape family → deny); the
reviewer's OWN corrected-expectations ledger (`last-probes.mjs`) reports
**6/6 OK, 0 FLAG**; `claims.mjs` (their doc-claim verifier) reports
**31 OK, 0 MISMATCH** (with the `/tmp/link` fixture present — C2c depends
on it, pinned above). The raw r4-fresh summary still prints 6 non-"ok"
lines (X7, X10, Y2, Y22, O2, O3) — these are EXACTLY the rows whose
expectations the reviewer superseded in their own last-probes ledger
(>(cmd) ask = accepted fail-safe; quoted->/octal-byte/cluster shapes =
policy-correct allows; Y22 deny = correct). No battery files were edited;
their scripts were run UNMODIFIED against the final plugin (only the
harness was restored: `plugin-head.js` = the final blob, `package.json`
copied, marker stand-ins planted in `vfx/bin` replicating their own
`RAN:<name>` markers so no real sudo/sops was ever invoked). Round-4
results for the preserved batteries: adversarial **3 flags WITH
`/tmp/link`, 6 WITHOUT** (the pinned fixture split), battery-orig **3**,
battery2 **1** (N4z artifact), final-evidence **2** policy-correct allows,
round-3 battery3 **35/35** (D13 restored to the reviewer's deny
expectation, now genuinely passing). Fluidity: the reviewer's tradeoff
suite (`fluid.mjs`) 38/38 OK, over-ask only in the documented fail-safe
directions (>(cmd) process-sub asymmetry — M6; relative redirect targets;
deny-direction over-reach of the -S sanitizer).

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
  catches the git forms — and since rounds 2-3 a saved `git -c *` allow can
  no longer launder ANYTHING through config injection: `-c` is
  allowlist-gated (only `user.name`/`user.email`/`commit.gpgsign`/
  `gpg.format` pass; `alias.*`, `include.path`, `core.fsmonitor`,
  `core.sshCommand`, `diff.external`, every other exec-capable key → ASK,
  `git-unsafe-config`), `git config` WRITE forms ask (`git-config-write`),
  and `GIT_CONFIG_*` assignment prefixes ask. Only a PRE-EXISTING persisted
  alias (`git p` with `alias.p` already in config — whose every setup
  vector now asks first) stays statically unknowable (§3 Known limitation).
  `bash *` remains an executor-wrapper hole (§3).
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
