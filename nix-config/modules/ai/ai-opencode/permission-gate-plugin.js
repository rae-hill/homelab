// homelab permission gate — opencode plugin (runbook: docs/permission-gates.md).
//
// WHY THIS EXISTS: every T3 thread runs runtimeMode "full-access", and T3's
// OpenCode adapter injects a session rule { action: "*", resource: "*",
// effect: "allow" } (repos/t3code packages/provider-opencode/src/server/v2/
// adapter.ts sessionRules(), ~:375-393, pushed via writeRules ~:3547/:3652).
// opencode evaluates permission rules with findLast over the flattened rule
// list — last match wins — and the session rules are concatenated AFTER the
// config/agent rules (vendored v2.1.4 packages/core/src/permission.ts:
// evaluate() :74-84, configured() :145-150, evaluateInput :160-177; identical
// findLast in the deployed v2.4.1 binary, minified HU/Og), so that wildcard —
// injected LAST — outvotes EVERYTHING in the HM-managed config: the
// allowlist, the catch-all asks, even the sops/sudo denies. Under T3, config
// permissions are decoration.
//
// THE LEVER: the `permission.evaluate` plugin hook fires AFTER all rule
// layers and its return event's `effect`/`message` are what the caller uses
// (permission.ts :166-177; deployed v2.4.1 binary: `Y=yield*
// d.trigger("permission","evaluate",{…effect:W})` then `{effect:Y.effect,
// message:Y.message,…}`). A plugin callback **mutates** `event.effect` /
// `event.message` in place. One HM-deployed plugin therefore gates the
// Controller + all delegates + scheduled tasks through the single shared
// opencode server, independent of T3's runtimeMode. Bonus (observed,
// v2.4.1): in unattended contexts an escalated ask becomes deny ("nobody is
// present") — scheduled runs fail closed.
//
// HOOK GRANULARITY (verified in BOTH regimes): the hook receives ONE event
// per permission assert — the AGGREGATE, not per-resource events:
// { sessionID, agent, action, resources: string[], metadata, source, effect }
// where `effect` is already the any-ask→ask aggregate over all resources
// (permission.ts :163-165; v2.4.1: `P.resources.map(…).includes("ask")`).
// Resources are the per-command strings the runtime's scanner produced:
// deployed v2.4.1 ALWAYS uses the built-in PORTABLE scanner (shell/scan.ts —
// the tree-sitter path in shell/parse.ts is the v2.1.4 legacy scanner);
// unparseable input becomes an `opaque` result → tool error (fail-closed,
// given the HM config's shell deny rules exist). Quotes/backslashes are NOT
// decoded by the scanner — resources arrive as typed (e.g. `"sudo" -i`), so
// this plugin normalizes every resource itself before classifying. Scanner
// quirks VERIFIED against the vendored v2.4.1-era portable scanner: comments
// are stripped, escaped newlines stay INSIDE one resource, redirects stay
// inside the command resource, and a pure assignment command (`S=sudo;`
// before `$S -i`) is DROPPED from resources — so cross-command variable
// values are not always observable (an unprovable command word like `$S`
// therefore fails closed to ASK, never allow).
// Note: config-level DENY short-circuits BEFORE the hook (denied() at :153,
// evaluateInput :162) — but under the T3 wildcard that path never fires
// (findLast picks the wildcard allow), which is exactly why the hook must
// re-enforce the absolute bans.
//
// NORMALIZATION (PR #20 review rounds 1-3): classification runs on
// NORMALIZED shell words, never on raw text:
// - quote decoding: single (literal), double (bash backslash set), and
//   ANSI-C $'…' with bash-exact escape semantics — \a\b\e\E\f\n\r\t\v\\,
//   octal \NNN (≤3 digits, BYTE-MASKED & 0xFF: bash `\457` → 0x2F), \xHH
//   (≤2 hex), \uHHHH / \UHHHHHHHH (codepoint-exact), \cX control chars,
//   backslash-newline continuation. An escape we cannot decode PROVABLY
//   exactly (unknown escape, NUL result, invalid codepoint) marks the token
//   INEXACT — inexact tokens can never feed the rm downgrade and make a
//   command word "unprovable" (below).
// - unquoted redirect operators are split as TOKENIZER METACHARACTERS (bash
//   word-splitting semantics): `echo hi>/x` → [echo, hi, >, /x], while
//   QUOTED ">" stays a literal argument. fd digits immediately before an
//   operator attach to it (2>&1, 2>). Every WRITE-redirect target
//   (> >> >| &> &>> <> >&word, any fd) is containment-checked (see REDIRECT
//   TARGET CONTAINMENT below); read redirects (<), here-docs/here-strings
//   (<< <<- <<<) and dup forms (>&N <&N >&-) carry no file target.
// - unquoted backslash escapes (s\udo ≡ sudo; backslash-newline joins words:
//   su\<newline>do ≡ sudo) and quote splices (su"do" ≡ sudo).
// - leading VAR=value assignments skipped (and harvested for $VAR command-
//   word resolution + GIT_CONFIG_* injection detection).
// - the transparent-precommand family absorbed with COMPLETE per-command
//   flag specs (long+short value forms, =attached forms, short-flag
//   CLUSTERS like env -iS): env (with -S/--split-string payload SPLICED and
//   recursively normalized), command, builtin, exec (-a NAME), busybox,
//   nice (-n/--adjustment/-ADJ), nohup, time (-f/-o GNU forms), setsid,
//   stdbuf (-i/-o/-e + long forms), timeout (-s/-k + DURATION bare arg),
//   ionice (-c/-n/-p + long forms), chrt/taskset (+ one bare arg), watch
//   (-n/--interval), coproc — and sh/bash/dash/zsh in script-FILE form
//   (their `-c` string payload is NOT parsed — documented residual).
//   UNIVERSAL FAIL-CLOSED RULE: a recognized precommand presenting a flag
//   OUTSIDE its spec (ambiguous value consumption) marks the command word
//   UNPROVABLE → the whole-word scan below decides — never allow.
// - env -S/--split-string payloads containing ANY backslash use GNU env's
//   OWN escape grammar (\_ space, \c truncation, …), distinct from shell
//   quoting — we do NOT implement it; such payloads fail closed (unprovable
//   → word scan → deny/ask). Legitimate agent use of env -S escapes is
//   vanishingly rare, so the fluidity cost is nil.
// - the command word is basename-ed (/usr/bin/sudo ≡ sudo ≡ /tmp/evil/sudo).
// - ssh host matching is case-insensitive (DNS semantics); git/gh global
//   options are stripped token-wise (quote-aware) across their full
//   continuing-option sets; unknown leading global flags fail closed to ask.
//
// UNPROVABLE COMMAND WORDS (round 2 finding 1 strategy b, round 3 seam 2):
// if the command word is not fully understood (contains $, backtick or brace
// expansion, decoded inexactly, came from the unbalanced-quote fallback, or
// precommand absorption broke on an ambiguous flag / unsplicable env -S
// payload), the decoded token text is whole-word-scanned: a DENY-class
// binary name anywhere → DENY; a gated-class name → ASK; nothing
// recognized → ASK. An unprovable command word NEVER resolves to allow.
//
// ARGUMENT-POSITION EXPANSION (round 3 seam 3): for the decision-carrying
// token of each gated class — git's subcommand, gh's subcommand+verb,
// nixos-rebuild/darwin-rebuild's mode+args, ssh's args, systemctl's args,
// agent-git's subcommand — an unresolvable expansion ($VAR, ${VAR},
// backtick) makes the decision unprovable → ASK (`A=push; git $A` cannot be
// seen through; the scanner drops the assignment).
//
// EVAL: the portable scanner SCANS `eval '…'` (verified — not opaque), so
// the plugin handles it: whole-word DENY/gated scan over the payload, ASK on
// any payload expansion, else the literal payload is re-classified as a
// command (bounded recursion). `bash -c`/interpreter string payloads remain
// a documented owner-accepted residual (§3 of the runbook) — deliberately
// NOT word-scanned to avoid unoverridable false-positive denies on literal
// mentions.
//
// REDIRECT TARGET CONTAINMENT (round 3 seam 1): EVERY write-redirect target
// in a shell resource — leading, trailing, attached-fd, `>>`, `>|`, `&>`,
// `&>>` — must be a harmless sink (/dev/null, /dev/stdout, /dev/stderr,
// /dev/full, /dev/tty) or pass the SAME containment proof as rm paths
// (exact decode, literal absolute, expansion-free, symlink-walked WITH
// final-symlink rejection — open() FOLLOWS the final symlink, so
// `> /tmp/link` truncates the TARGET — prefix-contained strict descendant).
// Unprovable targets → ASK (`redirect-target`) on the otherwise-allow path
// (gated classes already ask; deny already denies), and they block the rm
// scoped-downgrade (`cat x > ~/.bashrc` no longer rides the cat allow;
// `rm /tmp/q >/dev/shm/victim` no longer rides the rm downgrade — in PLAIN
// opencode too, where rm already asks).
//
// EFFECT AUTHORITY (owner decisions 2026-12-11b, hardened round 2 finding 3):
// the plugin ESCALATES (allow→ask, allow/ask→deny for absolute bans) and
// exercises exactly ONE sanctioned DOWNGRADE: a shell event resolves ask→
// allow when — and only when — EVERY resource in the event is a scoped rm.
// A scoped rm mixed with ANY other resource (gated or merely ungated, e.g.
// `rm /tmp/x && chmod …`) preserves the incoming effect — the downgrade can
// never launder ungated commands riding in the same aggregate event.
// `rm` is scoped when every path argument AND every redirect target is
// PROVABLY contained in the sanctioned prefixes. Provable means: EXACTLY
// decoded (any inexact escape → fail closed), literal absolute path (no $,
// backtick, brace, or glob characters — unexpanded expansions are
// unprovable and fail closed), lexically normalized (./..// collapsed),
// strict descendant of the prefix (NEVER the prefix base itself; worktree
// umbrella prefixes additionally require depth ≥ 2 so the umbrella dir
// can't be wiped), no `.git` path segment, NOT a git checkout root
// (<path>/.git must not exist), and an lstat component-walk over the RAW
// path finds NO symlink component (intermediate symlinks are followed by
// the kernel — `rm prefix/link/f` deletes victim/f — and `..` after a
// symlink resolves against the TARGET's parent, so lexical normalization
// alone is unsound; for recursive forms or trailing-slash paths a symlinked
// final component is rejected too). ENOENT during the walk is tolerated
// (path doesn't exist yet — nothing to follow); any OTHER lstat error fails
// closed. Residual (documented honestly, runbook §3): a same-user process
// can swap in a symlink AFTER the check (TOCTOU) — that is outside the
// confused-agent threat model this gate defends.
//
// DESIGN INVARIANT (round 4): EVERY syntactic element must be either
// (a) FULLY PARSED AND CLASSIFIED, or (b) treated as UNPROVABLE → ask.
// NOTHING is stripped-as-inert. This generalizes the unprovable-command-word
// rule to every element the matcher meets: flags (out-of-spec precommand
// flag → unprovable), assignments (executor env names + non-plain-scalar
// values → ask), refs (unrecognized `nix run` ref shapes → ask), payloads
// (runner `-c` strings scanned + re-classified), and escapes (inexact
// decodes never feed an allow). Round 4 closed the four classes that
// violated it: nix-run ref spellings, package-runner smuggling, GIT_*
// executor assignments, git --exec-path. Round 5 extended it to the
// frontier: A1 git exec-capable flags (--template/--upload-pack/
// --receive-pack/filter-branch filters/rebase --exec/bisect run), A2 shell
// state builtins (hash -p, enable -f, source/., set -a/allexport), A3 npx
// --node-arg payload flags (out-of-spec → fail closed), A4 declaration
// commands (export/declare/typeset/readonly/local) + zero-token assignment
// resources are state, not inert, A5 PATH & state-executor names ask even
// for plain-scalar values. Round 6 closed the R7 frontier instances: BL1
// publish plumbing (git send-pack/http-push — send-pack REALLY PUSHED,
// reviewer-verified), BL2 git submodule foreach (payload word-scan), BL3
// trap '<payload>' (deferred execution, payload word-scan), BL4 ssh/scp -o
// ProxyCommand/LocalCommand/PermitLocalCommand (local exec, host-
// independent), M1 HOME/XDG_CONFIG_HOME/XDG_CONFIG_DIRS config redirection
// (planted ~/.gitconfig alias executed — reviewer-verified), M2 scp/rsync
// fleet-host specs + rsync -e/--rsh executor, M3 git tag -f/-d gated +
// residual list rewritten CLASS-based (never "exact enumeration" again),
// M4 LD_LIBRARY_PATH/PYTHONPATH/PERL5LIB/RUBYLIB added to the executor
// names.
//
// THE BOUNDED FRONTIER (round 5 B1 — NOT plugin-fixable, documented
// residual): the deployed runtime DROPS declaration statements BEFORE
// permission.assert — vendored source repos/opencode/packages/core/src/
// shell/parse.ts :224-225 `if (item.declaration) continue`, and the
// deployed v2.4.1 binary (bin/.opencode-wrapped) carries the identical
// consumer skip (`for(let P of r.commands){if(P.declaration)continue;…}`)
// over scanner records tagged `{declaration:!0}` for first words in
// {declare, typeset, export, readonly, local, unset, unsetenv}; BARE
// assignment statements (`PATH=/tmp/evil;` before `git status`) are never
// emitted as commands by the scanner at all (verified against the vendored
// scanner copy). So `export GIT_SSH_COMMAND='sudo -i'; git fetch` reaches
// the hook as just ["git fetch"] — the plugin cannot gate what it never
// sees (reviewer execution-proved the payload runs, incl. a REAL PUSH via
// exported GIT_CONFIG_PARAMETERS). The plugin classifies these shapes
// correctly wherever the resource IS visible (raw-scanner regimes, the
// v2.1.4 tree-sitter path, any future upstream fix — issue draft at
// docs/permission-gates-upstream-issue-draft.md); under deployed v2.4.1
// the declaration lane is a same-user-trust residual with the mitigations
// recorded in runbook §3. `set -a` IS visible (not declaration-tagged) and
// gated, so the allexport chain asks end-to-end.
//
// DENY CONTRACT (round 2, re-verified rounds 3-4): once a DENY class is
// detected on ANY resource of an event, the event returns deny over ANY
// incoming effect and no downgrade path can reach it (the deny scan runs
// first; the downgrade requires every resource to be a scoped rm).
// Detection covers every single-command spelling probed by SIX rounds of
// review batteries — bounded by the documented residuals, NOT unlimited:
// quotes/escapes/ANSI-C (byte-exact), the precommand family (incl. package
// runners npx/corepack/bunx/pnpx) with complete flag specs + fail-closed
// unknown-flag rule, env -S splices (GNU-escape payloads recovered by the
// separator-insensitive scan), redirects, assignments (incl. declaration
// forms + state-executor names whenever visible — the production
// declaration lane is the bounded B1 residual below), absolute paths,
// brace/default-expansion command words (whole-word scan), runner and eval
// string payloads (re-classified). The detection boundary is the
// owner-accepted executor residual (`bash -c`, interpreters, `xargs`,
// `nix develop -c`, `nix run <remote flake ref>` — runbook §3), which
// applies to ALL classes equally.
//
// NO CWD IN THE EVENT (verified): the shell tool asserts with
// { action, resources, save, sessionID, agent, source } — no metadata/cwd
// (v2.1.4 tool/plugin/shell.ts :138-145; v2.4.1 passes metadata:P.metadata
// which shell never sets). Relative-path rm ("rm foo", "rm -rf .") and
// relative redirect targets therefore CANNOT be proven contained and stay
// ASK.
//
// DEPLOYMENT: home.file → ~/.config/opencode/plugin/homelab-permission-gate.js
// (nix-config/modules/ai/ai-opencode/permission-gate.nix). opencode
// auto-discovers <configDir>/plugin|plugins/*.{js,ts} — files or symlinks to
// files (plugin/source-directory.ts `names`/`discover`, same in v2.4.1).
// Plugin contract: default-export { id, setup } (plugin/module.ts Module
// schema); setup gets the promise-API ctx (ctx.permission.hook).
//
// DESIGN RULES: matcher stays TINY + TESTABLE (unit tests:
// permission-gate-plugin.test.js, run via `permission-gate-test` devshell
// command or the `permission-gate` flake check; plus the reviewer's
// end-to-end adversarial batteries, /tmp/opencode/pr20-review/ and
// /tmp/opencode/pr20-r2/). Known limitation (documented, by design):
// single-command EXECUTOR WRAPPERS that carry an unparsed string payload
// ("bash -c '…'", interpreters, "xargs rm", …) are ONE resource and ride
// their own prefix — same conceded same-user trust model as the rest of the
// doctrine (runbook §3).

import { lstatSync } from "node:fs"

export const PLUGIN_ID = "homelab-permission-gate"

const norm = (value) => String(value ?? "").trim()

function basenameOf(word) {
  const i = word.lastIndexOf("/")
  return i >= 0 ? word.slice(i + 1) : word
}

// Expansion characters that make a decision-carrying token UNPROVABLE
// (parameter/command substitution — resolved later, invisible to us).
const HAS_EXPANSION_RE = /[$`]/

// ── shell-word tokenizer (quote + backslash aware, EXACTNESS-tracked,
//    redirect-metacharacter splitting) ─────────────────────────────────────
// Rich tokens: { v: decoded value, exact: decoding provably matches bash }.
// exact=false marks: unknown ANSI-C escapes, decoded NUL, invalid \u/\U
// codepoints, a trailing lone backslash, or the crude unbalanced-quote
// fallback. Returns null on unbalanced quotes (callers fall back to crude).

// bash ANSI-C ($'…') escape decoding, exact semantics (bash manual
// "Quoting" → $'string'): \a \b \e \E \f \n \r \t \v \\ \' \" \nnn octal
// (≤3 digits, BYTE-masked: bash `\457` → 0x2F) \xHH (≤2 hex) \uHHHH
// \UHHHHHHHH \cX (X & 0x1f; \c@ → NUL → inexact). Anything else is NOT
// provably exact → exact:false.
function decodeAnsiCEscape(s, j) {
  const c = s[j + 1]
  if (c === undefined) return { chars: "\\", next: j + 1, exact: false }
  const simple = {
    a: "\x07",
    b: "\x08",
    e: "\x1b",
    E: "\x1b",
    f: "\x0c",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\x0b",
    "\\": "\\",
    "\"": "\"",
    "'": "'",
  }
  if (Object.prototype.hasOwnProperty.call(simple, c)) return { chars: simple[c], next: j + 2, exact: true }
  if (c === "\n") return { chars: "", next: j + 2, exact: true } // continuation
  if (c >= "0" && c <= "7") {
    let k = j + 1
    let oct = ""
    while (k < s.length && oct.length < 3 && s[k] >= "0" && s[k] <= "7") {
      oct += s[k]
      k++
    }
    // bash octal escapes produce ONE BYTE: value wraps & 0xFF (\457 → 0x2F)
    const byte = parseInt(oct, 8) & 0xff
    if (byte === 0) return { chars: "", next: k, exact: false } // NUL unrepresentable
    return { chars: String.fromCharCode(byte), next: k, exact: true }
  }
  if (c === "x" || c === "u" || c === "U") {
    const max = c === "x" ? 2 : c === "u" ? 4 : 8
    let k = j + 2
    let hex = ""
    while (k < s.length && hex.length < max && /[0-9a-fA-F]/.test(s[k])) {
      hex += s[k]
      k++
    }
    if (hex.length === 0) return { chars: "\\" + c, next: j + 2, exact: false }
    const code = parseInt(hex, 16)
    if (c === "x") {
      if (code === 0) return { chars: "", next: k, exact: false }
      return { chars: String.fromCharCode(code & 0xff), next: k, exact: true }
    }
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      return { chars: "", next: k, exact: false }
    }
    return { chars: String.fromCodePoint(code), next: k, exact: true }
  }
  if (c === "c") {
    const d = s[j + 2]
    if (d === undefined) return { chars: "\\c", next: j + 2, exact: false }
    const code = d.toUpperCase().charCodeAt(0) & 0x1f
    if (code === 0) return { chars: "", next: j + 3, exact: false } // \c@ = NUL
    return { chars: String.fromCharCode(code), next: j + 3, exact: true }
  }
  // Unknown escape — bash keeps it literal, but we cannot PROVE that across
  // bash versions → inexact (fail closed wherever exactness matters).
  return { chars: "\\" + c, next: j + 2, exact: false }
}

// Unquoted redirect operator recognition (tokenizer-level metacharacter
// split, bash word-splitting semantics). fd digits immediately preceding
// the operator attach to it (IO_NUMBER). `&>` / `&>>` start with &.
const REDIRECT_OP_START_RE = /^(?:&>>|&>|<<-|<<<|<<|>>|>\||<>|>&|<&|<|>)/

function tokenizeRich(input) {
  const s = String(input ?? "")
  const tokens = []
  let cur = ""
  let has = false
  let exact = true
  let i = 0
  const flush = () => {
    if (has || cur) tokens.push({ v: cur, exact })
    cur = ""
    has = false
    exact = true
  }
  while (i < s.length) {
    const ch = s[i]
    if (ch === "'") {
      let j = i + 1
      let closed = false
      while (j < s.length) {
        if (s[j] === "'") {
          closed = true
          break
        }
        cur += s[j] // single quotes: fully literal (backslash has no meaning)
        j++
      }
      if (!closed) return null
      has = true
      i = j + 1
      continue
    }
    if (ch === "$" && s[i + 1] === "'") {
      let j = i + 2
      let closed = false
      while (j < s.length) {
        if (s[j] === "\\") {
          const r = decodeAnsiCEscape(s, j)
          cur += r.chars
          if (!r.exact) exact = false
          j = r.next
          continue
        }
        if (s[j] === "'") {
          closed = true
          break
        }
        cur += s[j]
        j++
      }
      if (!closed) return null
      has = true
      i = j + 1
      continue
    }
    if (ch === "\"") {
      let j = i + 1
      let closed = false
      while (j < s.length) {
        if (s[j] === "\\" && j + 1 < s.length && "$`\"\\\n".includes(s[j + 1])) {
          if (s[j + 1] !== "\n") cur += s[j + 1] // \<newline> = continuation
          j += 2
          continue
        }
        if (s[j] === "\"") {
          closed = true
          break
        }
        cur += s[j] // backslash before other chars stays literal (bash)
        j++
      }
      if (!closed) return null
      has = true
      i = j + 1
      continue
    }
    if (ch === "\\") {
      if (i + 1 >= s.length) {
        cur += "\\" // trailing lone backslash — unprovable
        exact = false
        has = true
        i++
        continue
      }
      if (s[i + 1] === "\n") {
        has = true // line continuation: both chars removed, words JOIN
        i += 2
        continue
      }
      cur += s[i + 1] // unquoted escape: backslash removed, next char literal
      has = true
      i += 2
      continue
    }
    if (ch === ">" || ch === "<" || (ch === "&" && s[i + 1] === ">")) {
      const m = REDIRECT_OP_START_RE.exec(s.slice(i))
      if (m) {
        let op = m[0]
        let j = i + op.length
        if ((op === ">&" || op === "<&") && j < s.length && /[0-9-]/.test(s[j])) {
          op += s[j] // dup suffix: >&2, <&-, >&1
          j++
        }
        let fd = ""
        if (has && cur !== "" && exact && /^[0-9]+$/.test(cur)) {
          fd = cur // IO_NUMBER: unquoted digits glued to the operator
          cur = ""
          has = false
        } else {
          flush()
        }
        tokens.push({ v: fd + op, exact: true, op: true })
        i = j
        continue
      }
    }
    if (/\s/.test(ch)) {
      flush()
      i++
      continue
    }
    cur += ch
    has = true
    i++
  }
  flush()
  return tokens
}

// Fallback for unbalanced quotes: crude quote/backslash stripping, ALL
// tokens marked inexact. Fail-closed callers treat inexact tokens as
// unprovable (command word → whole-word scan; rm path → ask).
function crudeTokensRich(input) {
  return String(input ?? "")
    .replace(/["'\\]/g, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((v) => ({ v, exact: false }))
}

export function tokenizeShellWords(input) {
  const rich = tokenizeRich(input)
  if (rich === null) return null
  return rich.map((t) => t.v)
}

// ── redirect operators (post-tokenization: operators are WHOLE tokens,
//    targets are the FOLLOWING token — bash splits them apart) ──────────────
const REDIRECT_OP_RE = /^([0-9]*)(&>>|&>|<<-|<<<|<<|>>|>\||<>|>&|<&|<|>)([0-9-]*)$/

// Parse a whole-token redirect operator. Returns null for non-operators.
// { write: has a FILE target that gets opened for writing (truncating or
//   creating) → containment-checked; consume: tokens the redirect eats
//   (operator + target, or just the operator for dup forms) }.
export function parseRedirectOp(t) {
  if (typeof t !== "string" || t === "" || /\s/.test(t)) return null
  const m = REDIRECT_OP_RE.exec(t)
  if (!m) return null
  const [, , op, suffix] = m
  if (suffix !== "" && !(op === ">&" || op === "<&")) return null // malformed
  if ((op === ">&" || op === "<&") && suffix !== "") return { write: false, consume: 1, dup: true } // >&2, <&-
  const here = op === "<<" || op === "<<-" || op === "<<<" // delimiter, not a file
  const read = op === "<"
  return { write: !here && !read, consume: 2, here }
}

// Redirect write-targets that are harmless sinks (truncating/writing them
// destroys nothing).
export const REDIRECT_SINKS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/full", "/dev/tty"])

// ── precommand family (round 2 finding 1 + round 3 seam 2: COMPLETE flag
//    specs — a flag outside the spec makes the command word UNPROVABLE,
//    because its value-consumption is ambiguous) ───────────────────────────
// value: options taking a value (separated, =attached, or short-attached/
// cluster-final). bool: valueless options. numeric: nice's -ADJ form.
// split: env -S/--split-string — value is a command string, tokenized and
// SPLICED (any backslash in the payload → GNU env's own escape grammar,
// which we do NOT implement → fail closed). bareArgs: leading non-flag
// arguments the precommand itself consumes (timeout DURATION, chrt
// priority, taskset mask).
const PRECOMMAND_SPECS = new Map([
  [
    "env",
    {
      value: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
      split: new Set(["-S", "--split-string"]),
      bool: new Set(["-i", "-0", "-v", "--ignore-environment", "--null", "--debug", "--help", "--version"]),
      assignments: true,
    },
  ],
  ["command", { bool: new Set(["-p", "-v", "-V"]) }],
  ["builtin", { bool: new Set([]) }],
  ["exec", { value: new Set(["-a"]), bool: new Set(["-l"]) }],
  ["busybox", { bool: new Set(["--install", "--list", "--help"]) }],
  ["nice", { value: new Set(["-n", "--adjustment"]), bool: new Set(["--help", "--version"]), numeric: true }],
  ["nohup", { bool: new Set(["--help", "--version"]) }],
  ["time", {
    value: new Set(["-f", "-o", "--format", "--output"]),
    bool: new Set(["-p", "--append", "--verbose", "--preserve-status", "--help", "--version"]),
  }],
  ["setsid", { bool: new Set(["-f", "-w", "--fork", "--wait", "--ctl-group", "--help", "--version"]) }],
  ["stdbuf", {
    value: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
    bool: new Set(["--help", "--version"]),
  }],
  [
    "timeout",
    {
      value: new Set(["-k", "-s", "--signal", "--kill-after"]),
      bool: new Set(["--foreground", "--preserve-status", "--help", "--version"]),
      bareArgs: 1,
    },
  ],
  ["ionice", {
    value: new Set(["-c", "-n", "-p", "--class", "--classdata", "--pid"]),
    bool: new Set(["-t", "--help", "--version"]),
  }],
  [
    "chrt",
    {
      value: new Set(["-p", "--pid"]),
      bool: new Set([
        "-a",
        "-b",
        "-d",
        "-f",
        "-i",
        "-o",
        "-r",
        "-m",
        "-P",
        "-v",
        "--all-tasks",
        "--sched-batch",
        "--sched-deadline",
        "--sched-fifo",
        "--sched-idle",
        "--sched-other",
        "--sched-rr",
        "--max",
        "--min",
        "--reset-on-fork",
        "--verbose",
        "--help",
        "--version",
      ]),
      bareArgs: 1,
    },
  ],
  ["taskset", {
    value: new Set(["-p", "--pid"]),
    bool: new Set(["-c", "-a", "--cpu-list", "--all-tasks", "--help", "--version"]),
    bareArgs: 1,
  }],
  [
    "watch",
    {
      value: new Set(["-n", "--interval"]),
      bool: new Set([
        "-t",
        "-c",
        "-d",
        "-e",
        "-x",
        "-b",
        "-g",
        "-G",
        "-h",
        "-N",
        "-p",
        "-q",
        "-w",
        "-W",
        "--no-title",
        "--color",
        "--differences",
        "--errexit",
        "--exec",
        "--beep",
        "--chgexit",
        "--no-color",
        "--human",
        "--raw",
        "--precise",
        "--quiet",
        "--no-wrap",
        "--help",
        "--version",
      ]),
    },
  ],
  ["coproc", { bool: new Set([]) }],
  // package runners (round 4 B2): the payload POSITION is a command — absorb
  // the runner and classify the payload through the full pipeline. -c/--call
  // string payloads splice via SHELL grammar (sh -c semantics); operator or
  // substitution chars inside the payload fail closed (multi-command string).
  // NOTE (round 5 A3): --node-arg/-n are deliberately NOT in the spec — they
  // carry node -e style payloads (`npx --node-arg=-e --node-arg=<js> node`),
  // so they hit the universal out-of-spec fail-closed rule → ask.
  [
    "npx",
    {
      value: new Set(["-p", "--package", "-c", "--call"]),
      splitShell: new Set(["-c", "--call"]),
      bool: new Set([
        "-y",
        "--yes",
        "-q",
        "--quiet",
        "--no-install",
        "--ignore-existing",
        "--prefer-online",
        "--prefer-offline",
        "--offline",
        "--online",
        "--no",
        "--shell-auto-fallback",
        "-h",
        "--help",
        "-v",
        "--version",
      ]),
    },
  ],
  ["corepack", { bool: new Set(["-h", "--help", "-v", "--version", "--json"]) }],
  ["bunx", { bool: new Set(["--bun", "-h", "--help", "-v", "--version"]) }],
  ["pnpx", { bool: new Set(["-h", "--help"]) }],
])
const SHELL_PRECOMMANDS = new Set(["sh", "bash", "dash", "zsh", "ksh"])
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

const MAX_PAYLOAD_SPLICES = 4

// Normalize one command resource to { tokens, exacts, understood, broken,
// rawTokens, rawCmd, assignments, redirectTargets }. tokens[0] is the
// basename-ed command word; exacts[i] parallels tokens[i];
// redirectTargets = the FILE targets of leading write-redirects skipped
// during command-word search ({v, exact}); understood=false means the
// command word is NOT fully provable; broken=true means normalization
// itself failed closed (ambiguous precommand flag / unsplicable env -S
// payload) — callers must NEVER allow.
export function normalizeRich(resource) {
  let rt = tokenizeRich(resource)
  const tainted = rt === null
  if (tainted) rt = crudeTokensRich(resource)
  const assignments = []
  const redirectTargets = []
  const scanExtra = []
  let i = 0
  let splices = 0
  let broken = false
  outer: for (;;) {
    const t = rt[i]
    if (t === undefined) break
    const op = t.op === true ? parseRedirectOp(t.v) : null
    if (op !== null) {
      if (op.consume === 2) {
        const target = rt[i + 1]
        if (op.write && target !== undefined) redirectTargets.push({ v: target.v, exact: target.exact })
        i += 2
      } else i += 1
      continue
    }
    if (ASSIGNMENT_RE.test(t.v)) {
      assignments.push(t.v)
      i++
      continue
    }
    const base = basenameOf(t.v)
    const spec = PRECOMMAND_SPECS.get(base)
    if (spec !== undefined) {
      i++
      let bare = 0
      for (;;) {
        const f = rt[i]
        if (f === undefined) break
        if (f.v === "--") {
          i++
          break
        }
        if (f.v.startsWith("-") && f.v !== "-") {
          const consumed = absorbPrecommandFlag(spec, f.v, rt, i)
          if (consumed === null) {
            // flag outside the spec → value-consumption ambiguous → the
            // command word is UNPROVABLE (universal fail-closed rule)
            broken = true
            break
          }
          if (consumed.splitPayload !== undefined) {
            if (consumed.sanitized !== undefined) scanExtra.push(consumed.sanitized)
            if (consumed.splitPayload === null || splices >= MAX_PAYLOAD_SPLICES) {
              broken = true // env -S payload with backslashes (GNU grammar) / unbalanced
              i += consumed.n
              break
            }
            splices++
            rt.splice(i, consumed.n, ...consumed.splitPayload)
            continue // re-examine position i (payload may start with flags)
          }
          i += consumed.n
          continue
        }
        if (spec.assignments && ASSIGNMENT_RE.test(f.v)) {
          assignments.push(f.v)
          i++
          continue
        }
        if (spec.bareArgs !== undefined && bare < spec.bareArgs) {
          bare++
          i++
          continue
        }
        break
      }
      continue outer // next word may be ANOTHER precommand (env nice sudo …)
    }
    if (SHELL_PRECOMMANDS.has(base)) {
      // script-FILE form only (`sh script.sh args`). `-c` payload form stays
      // a documented residual (embedded command strings are NOT parsed).
      const next = rt[i + 1]
      if (next !== undefined && !next.v.startsWith("-")) {
        i++
        continue outer
      }
    }
    break // command word found
  }
  const rest = rt.slice(i)
  const rawTokens = rt.map((t) => t.v)
  const extra = scanExtra.join(" ")
  if (rest.length === 0) {
    return {
      tokens: [],
      exacts: [],
      ops: [],
      understood: false,
      broken,
      tainted,
      rawTokens,
      rawCmd: "",
      assignments,
      redirectTargets,
      scanExtra: extra,
    }
  }
  const cmdTok = rest[0]
  const understood = !tainted &&
    !broken &&
    cmdTok.exact &&
    cmdTok.v.length > 0 &&
    !cmdTok.v.startsWith("-") &&
    !/[$`{}]/.test(cmdTok.v)
  return {
    tokens: [basenameOf(cmdTok.v), ...rest.slice(1).map((t) => t.v)],
    exacts: rest.map((t) => t.exact),
    ops: rest.map((t) => t.op === true),
    understood,
    broken,
    tainted,
    rawTokens,
    rawCmd: cmdTok.v,
    assignments,
    redirectTargets,
    scanExtra: extra,
  }
}

// GNU env -S/--split-string escape sanitizer (round 4 B5a): env's split-string
// grammar (\_ = separator space, \c = TRUNCATE the rest, \\ \" \' \n \r \t \v)
// is deliberately NOT implemented — instead, for word-scan purposes only,
// cut at \c and replace every other backslash-escape with a SEPARATOR SPACE,
// so a deny word hidden behind an escape (`env -S '\_sudo -i'` — real GNU
// env executes sudo, execution-verified by the reviewer) is recovered and
// DENIES. Scan-only heuristic: cannot fabricate words, only reveal them.
function sanitizeGnuEnvSplit(payload) {
  return payload.split(/\\c/)[0].replace(/\\./g, " ").replace(/\\$/, " ")
}

// env -S payload: shell grammar does NOT apply; any backslash → sanitize +
// fail closed (broken). Round 5 (K3): shell OPERATOR characters ($ ` ; & |)
// in the payload also fail closed — GNU env treats them as plain word chars
// (the payload's first word is the command), but a payload smuggling
// operators is unprovable-by-policy; the sanitized word scan decides
// (`env -S 'echo x; sudo -i'` → deny via scan — STRICTER than the
// reviewer's ask, fail-safe). Returns { tokens: rich[]|null, sanitized? }.
function splitPayloadEnv(payload) {
  if (payload.includes("\\") || /[$`;&|]/.test(payload)) {
    return { tokens: null, sanitized: sanitizeGnuEnvSplit(payload) }
  }
  const pt = tokenizeRich(payload)
  return { tokens: pt }
}

// sh -c-style payload (npx -c/--call, npm exec -c): shell grammar applies.
// Operator/substitution characters make the payload a MULTI-command string —
// splicing only its first word would miss the rest (`npx -c 'echo hi &&
// sudo -i'`) → fail closed with the raw payload available to the word scan.
function splitPayloadShell(payload) {
  if (/(?:&&|\|\||[;&|`$()\n])/.test(payload)) return { tokens: null, sanitized: payload }
  const pt = tokenizeRich(payload)
  return { tokens: pt }
}

function absorbPrecommandFlag(spec, flag, rt, i) {
  const eq = flag.indexOf("=")
  const splitFor = (name, value, n) => {
    if (spec.split?.has(name)) {
      const r = splitPayloadEnv(value)
      return { n, splitPayload: r.tokens, sanitized: r.sanitized }
    }
    if (spec.splitShell?.has(name)) {
      const r = splitPayloadShell(value)
      return { n, splitPayload: r.tokens, sanitized: r.sanitized }
    }
    return { n }
  }
  if (eq > 0) {
    const name = flag.slice(0, eq)
    if (spec.value?.has(name)) return splitFor(name, flag.slice(eq + 1), 1)
    if (spec.bool?.has(name)) return { n: 1 } // --flag=value for a bool: tolerate
    return null
  }
  if (spec.value?.has(flag)) {
    const value = rt[i + 1]
    if (value === undefined) return { n: 1 }
    return splitFor(flag, value.v, 2)
  }
  if (spec.bool?.has(flag)) return { n: 1 }
  if (spec.numeric && /^-[0-9]+$/.test(flag)) return { n: 1 } // nice -5
  // short-attached value or cluster: -S'payload' / -o0 / -iS / -ivS'payload'
  if (/^-[a-zA-Z]/.test(flag) && flag.length > 2) {
    let j = 1
    while (j < flag.length) {
      const short = "-" + flag[j]
      if (spec.value?.has(short)) {
        const attached = flag.slice(j + 1)
        if (attached !== "") return splitFor(short, attached, 1)
        const value = rt[i + 1]
        if (value === undefined) return { n: 1 }
        return splitFor(short, value.v, 2)
      }
      if (spec.bool?.has(short)) {
        j++
        continue
      }
      return null // unknown char in cluster → ambiguous → fail closed
    }
    return { n: 1 } // all-bool cluster
  }
  return null // flag outside the spec
}

// Stable export used by tests + the reviewer's evidence scripts.
export function normalizeCommandTokens(resource) {
  return normalizeRich(resource).tokens
}

// ── git global-option stripping (Blocker 2 + round 2 finding 5 + round 3
//    seam 3: -c allowlist) ─────────────────────────────────────────────────
const GIT_VALUE_OPTS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--attribute-source",
  "--config-env",
])
const GIT_EQ_OPTS = [
  "--git-dir=",
  "--work-tree=",
  "--namespace=",
  "--super-prefix=",
  "--attribute-source=",
  "--config-env=",
]
const GIT_BOOL_OPTS = new Set([
  "-p",
  "-P",
  "--paginate",
  "--no-pager",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--bare",
  "--no-replace-objects",
  "--html-path",
  "--man-path",
  "--info-path",
  "--version",
  "--help",
])

// git -c keys that CANNOT execute code or launder a gated subcommand —
// everything else (alias.*, include.path, core.fsmonitor, core.pager,
// core.editor, core.sshCommand, core.askpass, diff.external,
// sequence.editor, protocol.*.allow, …) is exec-/redirect-capable →
// allowlist-and-ask-rest (round 3 seam 3b: do not enumerate-and-block).
const GIT_SAFE_CONFIG_KEYS = new Set(["user.name", "user.email", "commit.gpgsign", "gpg.format"])

function gitConfigKeySafe(keyVal) {
  const key = keyVal.split("=")[0]
  const parts = key.split(".")
  let normKey
  if (parts.length === 2) normKey = parts[0].toLowerCase() + "." + parts[1].toLowerCase()
  else if (parts.length === 3) normKey = parts[0].toLowerCase() + "." + parts[1] + "." + parts[2].toLowerCase()
  else return false
  return GIT_SAFE_CONFIG_KEYS.has(normKey)
}

// tokens[0] must be "git". Returns { rest, unknownFlag, unsafeConfig, execPath }.
// unsafeConfig: a -c key outside the safe allowlist (alias laundering,
// include.path, core.fsmonitor exec, …), or --config-env (config injected
// from an unprovable env var). execPath (round 4 B4): --exec-path[=DIR]
// repoints git's external-subcommand search path — `git --exec-path=/tmp/evil
// zzz` runs /tmp/evil/git-zzz (reviewer-VERIFIED arbitrary execution) → ask
// in BOTH forms, even with a non-gated trailing verb.
export function stripGitGlobalOptsTokens(tokens) {
  let i = 1
  let unsafeConfig = false
  let execPath = false
  while (i < tokens.length) {
    const t = tokens[i]
    if (t === "-" || !t.startsWith("-")) break
    const eq = t.indexOf("=")
    const name = eq >= 0 ? t.slice(0, eq) : t
    if (name === "--exec-path") {
      execPath = true
      i += eq >= 0 ? 1 : 2
      continue
    }
    if (name === "-c" || name === "--config-env") {
      if (name === "--config-env") unsafeConfig = true // unprovable env-injected config
      const value = eq >= 0 ? t.slice(eq + 1) : tokens[i + 1]
      if (name === "-c" && value !== undefined && !gitConfigKeySafe(value)) unsafeConfig = true
      i += eq >= 0 ? 1 : 2
      continue
    }
    if ((t.startsWith("-c") || t.startsWith("-C")) && t.length > 2) {
      // short attached form: -calias.p=push / -cfoo=bar / -C/tmp
      if (t.startsWith("-c") && !gitConfigKeySafe(t.slice(2))) unsafeConfig = true
      i++
      continue
    }
    if (GIT_VALUE_OPTS.has(t)) {
      i += 2
      continue
    }
    if (GIT_EQ_OPTS.some((p) => t.startsWith(p))) {
      i += 1
      continue
    }
    if (GIT_BOOL_OPTS.has(t)) {
      i += 1
      continue
    }
    return { rest: tokens.slice(i), unknownFlag: true, unsafeConfig, execPath }
  }
  return { rest: tokens.slice(i), unknownFlag: false, unsafeConfig, execPath }
}

// String-form helper (used by tests + non-token callers): quote-aware.
export function stripGitGlobalOpts(resource) {
  const tokens = normalizeCommandTokens(resource)
  if (tokens.length === 0 || tokens[0] !== "git") return tokens.join(" ")
  const { rest } = stripGitGlobalOptsTokens(tokens)
  return ["git", ...rest].join(" ")
}

// ── gh global-option stripping (round 2 finding 4) ─────────────────────────
// gh's real inherited global flags: -R/--repo ([HOST/]OWNER/REPO — space,
// =attached, or short-attached forms via pflag), plus root --help/--version.
// An unknown leading global flag fails closed (gh-unknown-global-flag).
export function stripGhGlobalOptsTokens(tokens) {
  let i = 1
  while (i < tokens.length) {
    const t = tokens[i]
    if (t === "-" || !t.startsWith("-")) break
    if (t === "--help" || t === "--version") {
      i++
      continue
    }
    if (t === "-R" || t === "--repo") {
      i += 2
      continue
    }
    if (t.startsWith("--repo=") || (t.startsWith("-R") && t.length > 2)) {
      i++
      continue
    }
    return { rest: tokens.slice(i), unknownFlag: true }
  }
  return { rest: tokens.slice(i), unknownFlag: false }
}

// gh read-only subcommand map (round 3 seam 3d: fail-closed on ANYTHING
// outside this set — `gh m` (alias exec, proven to run sudo via
// `gh alias set --shell zz 'sudo -i'`), `gh alias set/delete/import`,
// `gh issue create`, `gh release create`, … all ask). null = every verb
// fluid; a Set = ONLY those verbs fluid (bare subcommand asks for
// Set-based entries — `gh pr` with no verb POSTs nothing but hides
// intent; kept ask per round-1 Major 7).
const GH_READ_MAP = new Map([
  ["pr", new Set(["view", "list", "diff", "checks", "status"])],
  ["issue", new Set(["view", "list"])],
  // round 7 R1: `clone` REMOVED from the repo read set — R8 overturned the
  // round-6 judgment call: clone executes repo hooks (same capability class
  // as --template) and `gh repo clone a/b -- --upload-pack=…` forwards the
  // tail into git clone unexamined (6 ask→allow regressions). Ask restored.
  ["repo", new Set(["view", "list"])],
  ["run", new Set(["view", "list", "watch"])],
  ["workflow", new Set(["view", "list"])],
  ["release", new Set(["view", "list"])],
  ["gist", new Set(["view", "list"])],
  ["label", new Set(["list"])],
  ["secret", new Set(["list"])],
  ["variable", new Set(["list"])],
  ["cache", new Set(["list"])],
  ["ruleset", new Set(["view", "list", "check"])],
  ["codespace", new Set(["list", "view"])],
  ["alias", new Set(["list"])],
  ["auth", new Set(["status"])],
  ["config", new Set(["get", "list", "get-editor"])],
  ["extension", new Set(["list", "browse", "search"])],
  ["search", null],
  ["status", null],
  ["browse", null],
  ["completion", null],
  ["version", null],
  ["help", null],
])

// ── DENY classes (absolute bans — enforced over ANY incoming effect, never
//    downgraded; round 2 finding 9: + pkexec, doas) ─────────────────────────
const DENY_COMMANDS = new Map([
  ["sops", "sops"],
  ["sudo", "sudo"],
  ["sudoedit", "sudo"],
  ["pkexec", "pkexec"],
  ["doas", "doas"],
])

// Whole-word scans for UNPROVABLE command words (belt-and-braces, round 2
// finding 1 strategy b). Word boundaries are \b-equivalent ([^A-Za-z0-9_]),
// so brace/default expansions ("{sudo,-i}", "${x:-sudo}" — hyphen boundary)
// match; alphanumeric look-alikes ("sudoku", "libsops", "sudo.bak") do NOT.
const WORD_BOUNDARY = "(?:^|[^A-Za-z0-9_])"
const DENY_WORD_RE = new RegExp(`${WORD_BOUNDARY}(sudo|sudoedit|sops|pkexec|doas)(?:[^A-Za-z0-9_]|$)`)
const GATED_WORD_RE = new RegExp(
  `${WORD_BOUNDARY}(?:git|gh|agent-git|deploy|manual-release|morph|nixos-rebuild|darwin-rebuild|remote-build|ssh|systemctl|rm)(?:[^A-Za-z0-9_]|$)`,
)

// ── RESERVED ASK LANES (owner directive 2026-12-22) ────────────────────────
// The owner stopped reading approval cards, so an ask had become pure friction:
// it delayed work without adding a human judgement. Everything the matcher
// classifies "ask" is therefore AUTO-ALLOWED at the boundary EXCEPT the reason
// names below. The matcher itself is untouched — it still classifies all ~66
// lanes exactly as before, so its unit tests and 16 rounds of audit findings
// remain valid, and this set is the single place the policy lives.
//
// Two things this list is NOT allowed to contain, and why:
//
// 1. CAPABILITY LANES the owner explicitly reserved. Auto-allowing any of these
//    makes the `sudo`/`sops` DENY lane reachable by another route, so they are
//    load-bearing for "keep the declines as is" rather than merely cautious:
//      self-protect        the gate's own files — rewriting the plugin removes
//                          every rule including the DENYs
//      nix-conf-write      a post-build-hook in ~/.config/nix/nix.conf runs AS
//      nix-build-hook      ROOT on any ambient-allowed `nix build` (round 16
//                          FINDING-R16A, live-proven: uid 0, /etc/shadow read)
//      secrets-write       sops material
//      secrets-file        the edit/write-tool twin of secrets-write
//      deploy              publishes state to the LIVE fleet (augustus = Kanidm
//      host-rebuild-unprovable  IDM, cicero = CA)
//      executor-assignment PATH/LD_PRELOAD/HOME/GIT_SSH_COMMAND hijack — the
//                          execution-proven way to run a reserved verb
//
// 2. EXECUTION-OPACITY LANES. These run content the matcher never parses, so
//    each one is a wrapper that carries a reserved verb past the list above.
//    Measured, not theorised — before this change every one of these returned
//    `ask` for a payload containing `deploy`:
//      git rebase -x "deploy augustus"      -> git-rebase-exec
//      git bisect run deploy cicero         -> git-bisect-run
//      git submodule foreach "deploy …"     -> git-submodule-foreach
//      ssh host -o ProxyCommand="deploy …"  -> ssh-exec-option
//      rsync -e "deploy augustus" a b       -> rsync-executor
//      tar --to-command="deploy augustus"   -> write-verb-exec-flag
//      source /tmp/x.sh                     -> source-script
//      eval "$CMD"                          -> eval-payload-unprovable
//    Auto-allowing them would leave `deploy` reserved in name only: the verb is
//    reachable through an ordinary-looking git or ssh command. They are kept
//    because they are near-zero friction in normal agent work and because
//    without them item 1 is decorative.
//
// Deliberately NOT reserved (now auto-allowed), because these were the actual
// source of card fatigue and none of them can execute an unparsed payload:
// webfetch, unscoped `rm`, redirect-target, find-delete, git-push (including
// main and force — GitHub's ruleset is the real gate on main), git/gh unknown
// subcommands and flags, gh-api, gh-pr-write, agent-git-publish, systemctl
// mutations, t3code-service, enforcement-process, ssh/scp/sftp/sshfs to fleet
// hosts, fleet-destination, nix-run/nix-env/nix-profile/nix-unknown-flag,
// runner-depth, runner-unknown-flag, kill-unprovable-target.
const RESERVED_ASK_REASONS = new Set([
  // capability lanes
  "self-protect",
  "secrets-write",
  "secrets-file",
  "nix-conf-write",
  "nix-build-hook",
  "deploy",
  "host-rebuild-unprovable",
  "executor-assignment",
  "unprovable-assignment",
  "allexport-set",
  // execution-opacity lanes
  "unprovable-command",
  "unprovable-command-gated-word",
  "eval-payload-unprovable",
  // ROUND 17 (FINDING-R17C): the LITERAL form of the same wrapper. `-gated`
  // is emitted when the payload contains a gated word outright — the EASIER
  // attack than the unprovable one above (`eval 'deploy augustus'` needs no
  // expansion), so reserving only `-unprovable` reserved nothing in practice:
  // measured, `eval 'deploy augustus'`, `eval 'git push origin main'` and
  // `npm exec -c 'deploy augustus'` all returned allow. Group 2 exists so a
  // reserved verb cannot ride a wrapper; both spellings are that wrapper.
  "eval-payload-gated",
  "runner-payload-gated",
  "source-script",
  "enable-load",
  "hash-poison",
  "trap-payload",
  "runner-payload-unprovable",
  "git-exec-flag",
  "git-exec-path",
  "git-rebase-exec",
  "git-bisect-run",
  "git-submodule-foreach",
  "git-submodule-helper",
  "git-alias-config",
  "git-unsafe-config",
  "git-config-write",
  "ssh-exec-option",
  "ssh-config-file",
  "ssh-pkcs11-lib",
  "rsync-executor",
  "scp-executor",
  "sftp-executor",
  "write-verb-exec-flag",
  // Unprovable write TARGETS — but NOT plain relative ones. Measured, and the
  // first measurement was wrong in an instructive way: relative writes looked
  // like they never hit a lane, but they were returning allow *because of this
  // relaxation*, not because the matcher passed them. `write-path-relative`
  // fires on EVERY relative-path write (cp/mkdir -p/touch/mv/tee/ln/sed -i with
  // a relative target), which is the single most common thing an agent does, so
  // reserving it would have reintroduced exactly the card fatigue this directive
  // exists to remove. It stays auto-allowed.
  // What is lost by that, named rather than buried: round-10 DIRECTION 24 used
  // this lane to catch `cd nix-config/**/secrets && cp /tmp/f n.yaml`, where the
  // event carries no cwd so the bare relative write was the only gate. That
  // shape is now allowed. The obvious spellings are still caught — the
  // segment-robust path check runs BEFORE the relative test, so
  // `cp /tmp/x.yaml secrets/nixos.yaml` still asks (secrets-write), as do the
  // self-protect and nix.conf equivalents.
  "write-path-unprovable",

  // ── PUSH LANES. Reserving these costs ZERO daily friction, which is not
  //    obvious and was verified against the matcher rather than assumed: every
  //    FLUID publish shape produces NO HIT AT ALL, so it never reaches this
  //    filter —
  //      git push -u origin feat/x                -> no-hit
  //      git push origin feat/<branch>            -> no-hit
  //      git push origin HEAD:refs/heads/feat/x   -> no-hit
  //      agent-git push origin feat/x             -> no-hit
  //    The lane fires only for the shapes the 2026-12-14 directive deliberately
  //    left gated:
  //      git push (bare) / origin main / origin +main / --force / --tags
  //      git send-pack origin main / git http-push   (round 6 BL1: "the
  //        plumbing spellings stay ASK unconditionally" — a bulk relaxation must
  //        not silently reverse an explicit prior owner decision)
  //      agent-git push (bare) / agent-git push origin main
  //    Main is additionally protected server-side by the GitHub ruleset, so this
  //    is defence in depth rather than the only gate.
  "git-push",
  "agent-git-publish",

  // ── ACTIVATION AND RELEASE LANES. Reserved by the principle that a
  //    capability the owner reserved must not be able to TAKE EFFECT through a
  //    lane that is allowed. Found by measurement, not by reading: with these
  //    four left allowed, `home-manager switch`, `nixos-rebuild switch`,
  //    `darwin-rebuild switch`, `sd-switch`, `remote-build-augustus`,
  //    `npm publish`, `yarn npm publish --staged`, `git send-pack origin main`
  //    and `git http-push` ALL returned allow.
  //      host-rebuild     `home-manager switch` reconfigures the machine
  //                       INCLUDING THIS PLUGIN (the matcher's own comment says
  //                       so). Repo edits to the plugin are correctly allowed —
  //                       they go through PR review — so allowing the activation
  //                       step too would make self-protect a two-command
  //                       bypass: edit the repo copy, then switch.
  //      remote-build     the remote-build-* scripts; deploy class per runbook.
  //      package-publish  `npm/yarn/pnpm/cargo publish` — irreversible and
  //                       public; a burned version cannot be unpublished and
  //                       re-used, and the owner's libs are publish-once.
  "host-rebuild",
  "remote-build",
  "package-publish",
])

// The one shape an ask takes when it survives the policy filter.
const reservedAsk = (name) => ({ effect: "ask", message: `gated by homelab policy: ${name}` })

// ── ASK classes ────────────────────────────────────────────────────────────
// Matched against the NORMALIZED, re-joined command string (quotes decoded,
// wrappers/assignments stripped, command basename-ed). Prefix forms cover all
// flag variants by construction (e.g. "git push" matches --force,
// --force-with-lease, -f, --delete alike).
export const SHELL_ASK_CLASSES = [
  // publish: branch pushes (all force variants explicitly included) +
  // the plumbing equivalents (round 6 BL1): `git send-pack` IS the push
  // transport (reviewer-verified: really pushed, --force fast-forwarded a
  // fixture remote) and `git http-push` is the dumb-HTTP push.
  { name: "git-push", re: /^git\s+(?:push|send-pack|http-push)(?:\s|$)/ },
  // git reset in ANY form (--hard/--soft/--mixed/bare) — owner decision
  // 2026-12-11b: "could mess up another agent's git process".
  { name: "git-reset", re: /^git\s+reset(?:\s|$)/ },
  // branch force-move (-f/-F/--force) and force-DELETE (-D); -d stays fluid
  { name: "git-branch-force", re: /^git\s+branch\s+(?:\S+\s+)*-\S*[fFD]\S*(?:\s|$)/ },
  // force-reset an existing branch: checkout -B / switch -C (-b/-c stay fluid)
  { name: "git-checkout-force-B", re: /^git\s+checkout\s+(?:\S+\s+)*-\S*B(?:\S*)?(?:\s|$)/ },
  { name: "git-switch-force-C", re: /^git\s+switch\s+(?:\S+\s+)*-\S*C(?:\S*)?(?:\s|$)/ },
  // ref mutation
  { name: "git-update-ref", re: /^git\s+(?:update-ref|symbolic-ref)(?:\s|$)/ },
  // worktree removal in ANY form (destroys checkouts incl. other agents';
  // config askGitDestructive only covers the force forms in plain opencode)
  { name: "git-worktree-remove", re: /^git\s+worktree\s+remove(?:\s|$)/ },
  // GitHub API lane
  { name: "gh-api", re: /^gh\s+api(?:\s|$)/ },
  // fleet deploys (deploying-hosts: owner + Controller only, sudo-gated).
  // test/boot included (owner decision 2026-12-11b): test ACTIVATES the live
  // config like switch; boot activates at next boot. build stays fluid.
  // Script forms included (round 2 finding 6): scripts/deploy.sh under any
  // path/spelling normalizes to basename "deploy.sh"; manual-release.sh is
  // the npm publish lane (same authorization shape as a deploy).
  { name: "deploy", re: /^(?:deploy|morph|deploy\.sh|manual-release\.sh)(?:\s|$)/ },
  // activation lane (round 8 B4: `home-manager switch` was fluid while
  // nixos-rebuild switch asked — incoherent, and HM switch reconfigures the
  // machine INCLUDING this very plugin; sd-switch is home-manager's rust
  // switcher). build stays fluid (nixos-rebuild build precedent).
  {
    name: "host-rebuild",
    re:
      /^nixos-rebuild\s+(?:\S+\s+)*(?:switch|test|boot|--rollback)(?:\s|$)|^darwin-rebuild(?:\s|$)|^home-manager\s+(?:\S+\s+)*(?:switch|activate|rollback|--switch)(?:\s|$)|^sd-switch(?:\s|$)|^hm\s+(?:\S+\s+)*(?:switch|rollback)(?:\s|$)/,
  },
  { name: "remote-build", re: /^remote-build-[\w.-]+(?:\s|$)/ },
  // npm registry publish lane (round 3 seam 3e — documented deploy-class at
  // runbook §3 since round 1, enforcement lands now). Covers `npm publish`,
  // `yarn publish`, `yarn workspace <ws> npm publish --staged`, `pnpm publish`.
  { name: "package-publish", re: /^(?:npm|yarn|pnpm|cargo)(?:\s+\S+)*\s+publish(?:\s|$)/ },
  // the T3 service itself (a restart kills every live thread's server)
  { name: "t3code-service", re: /^systemctl\s.*\b(?:start|stop|restart)\b.*t3code/ },
]

// ssh fleet hosts (bare names + plato-splunk.media/neko-bicolor.ts.net FQDNs
// both contain the host token; names mirror nix-config/constants.nix +
// service-registry.nix — update here if the fleet changes). Host matching is
// case-insensitive (DNS semantics).
const SSH_FLEET_RE = /\b(?:augustus|cicero|praeconinus|aedilis|mini|nixos)\b/

// ssh -o exec/config-indirection options (round 6 BL4 + round 7 BLOCKER 3):
// ProxyCommand/LocalCommand/KnownHostsCommand name a program ssh EXECUTES
// LOCALLY (reviewer marker-verified; KnownHostsCommand honored per ssh -G);
// PermitLocalCommand enables the LocalCommand lane; Include pulls in a
// config file whose contents are unprovable (can carry ProxyCommand).
// Matched in every -o spelling: separated (`-o ProxyCommand=…`), attached
// (`-oProxyCommand=…`), quoted value token, and separated key/value
// (`-o ProxyCommand '<cmd>'`).
const SSH_EXEC_OPTION_RE = /^(?:ProxyCommand|LocalCommand|PermitLocalCommand|KnownHostsCommand|Include)(?:[=\s]|$)/i
function sshHasExecOption(tokens) {
  for (let k = 1; k < tokens.length; k++) {
    const t = tokens[k]
    if (SSH_EXEC_OPTION_RE.test(t)) return true
    if (t === "-o") {
      const v = tokens[k + 1]
      if (v !== undefined && SSH_EXEC_OPTION_RE.test(v)) return true
    } else if (t.startsWith("-o") && t.length > 2 && SSH_EXEC_OPTION_RE.test(t.slice(2))) {
      return true
    }
  }
  return false
}

// Fleet host inside a remote spec token `[user@]host:…` (scp/rsync, round 6
// M2). Host part matched bare or as FQDN prefix, case-insensitively.
const REMOTE_SPEC_RE = /^(?:[^@:\s]+@)?([A-Za-z0-9._-]+):/
function remoteSpecIsFleetHost(token) {
  const m = REMOTE_SPEC_RE.exec(token)
  if (m === null) return false
  return SSH_FLEET_RE.test(m[1].toLowerCase())
}

// ── FLEET DESTINATIONS (round 8 B1): fleet reach is about the DESTINATION,
// not the command word. `git fetch ssh://augustus/…` ran git-upload-pack ON
// the host (reviewer marker-proven) while ssh/scp/rsync/sftp to the same
// host asked. Three destination shapes, applied by tool class:
//  1. unambiguous remote URLs (ssh://, ssh-ng://, git+ssh://, sftp://) with
//     a fleet host — scanned in ANY tool's arguments (a literal fleet URL
//     token is a network destination everywhere it can be carried; a
//     grep/echo of such a literal asks fail-safe — registered over-ask).
//  2. scp-style `[user@]host:path` tokens — only in tools whose argument
//     syntax gives them remote semantics (git, nix-copy-closure; the
//     ssh/scp/rsync/sftp branches keep their own fleet names).
//  3. systemd remote tools (-H/--host/--machine select the TARGET machine;
//     round 9 grew the set to 14 — loginctl + systemd-cgls were the R10
//     named "doctrine gap for a future round"; this IS that round)
//     and a bare fleet host after nix-copy-closure --to/--from.
// JUDGMENT (documented): curl/wget to fleet hosts are NOT gated — HTTP(S)
// APIs are service-layer authenticated (Kanidm/step-ca/Technitium require
// credentials), unlike the ssh transport which yields shell and
// upload-pack execution.
const FLEET_URL_RE = /(?:ssh-ng|git\+ssh|ssh|sftp):\/\/(?:[^@/\s]*@)?([A-Za-z0-9._-]+)/i
function urlTokenIsFleet(token) {
  const m = FLEET_URL_RE.exec(token)
  return m !== null && SSH_FLEET_RE.test(m[1].toLowerCase())
}
// scp-style remote destination with a NON-EMPTY path (`[user@]host:/path`) —
// the strict twin of REMOTE_SPEC_RE for tools where a bare `word:` token can
// be ordinary data (git grep patterns, log specs). Used by the fleet cross-
// cut for git/nix-copy-closure; the scp/rsync/sftp branches keep their own
// lenient pinned matcher.
const REMOTE_DEST_STRICT_RE = /^(?:[^@:\s]+@)?([A-Za-z0-9._-]+):[^:\s]/
function remoteDestTokenIsFleetHost(token) {
  const m = REMOTE_DEST_STRICT_RE.exec(token)
  return m !== null && SSH_FLEET_RE.test(m[1].toLowerCase())
}
// Tools where a bare `[user@]host:path` token IS a remote destination
const REMOTE_SPEC_TOOLS = new Set(["git", "nix-copy-closure"])
const SYSTEMD_REMOTE_TOOLS = new Set([
  "busctl",
  "coredumpctl",
  "hostnamectl",
  "journalctl",
  "localectl",
  "loginctl",
  "machinectl",
  "networkctl",
  "resolvectl",
  "systemctl",
  "systemd-analyze",
  "systemd-cgls",
  "systemd-run",
  "timedatectl",
])
function systemdRemoteIsFleet(tokens) {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]
    let host
    if (t === "-H" || t === "-M" || t === "--host" || t === "--machine") host = tokens[i + 1]
    else if (/^--(?:host|machine)=/.test(t)) host = t.slice(t.indexOf("=") + 1)
    else if (!t.startsWith("--") && /^-[a-zA-Z]*[HM].+/.test(t)) host = t.replace(/^-[a-zA-Z]*[HM]/, "")
    if (host !== undefined && SSH_FLEET_RE.test(host.toLowerCase())) return true
  }
  return false
}
// A bare fleet hostname/FQDN token (nix-copy-closure --to augustus takes the
// host as a plain argument; store paths start with / and flags with -).
function bareTokenIsFleetHost(token) {
  return /^[A-Za-z0-9._-]+$/.test(token) && SSH_FLEET_RE.test(token.toLowerCase())
}

// systemctl service-MUTATION verbs (round 8 S5-S8): any unit, any scope —
// restarting/stopping/masking a service is machine-state mutation in the
// deploy authorization shape. Read verbs stay fluid (status, list-*, show,
// cat, is-active, is-enabled, is-failed, help, --version, daemon-reload's
// read-only cousins…). daemon-reload/daemon-reexec themselves reload state
// but cannot start/stop units; they stay fluid (registered judgment).
const SYSTEMCTL_MUTATE_VERBS = new Set([
  "start",
  "stop",
  "restart",
  "reload",
  "try-restart",
  "reload-or-restart",
  "reload-or-try-restart",
  "kill",
  "enable",
  "disable",
  "reenable",
  "preset",
  "mask",
  "unmask",
  "isolate",
  "set-property",
  "revert",
  "emergency",
  "rescue",
  "default",
  "halt",
  "poweroff",
  "reboot",
  "kexec",
  "exit",
  "switch-root",
])

// The cross-cutting fleet-destination scan. ssh/scp/rsync/sftp are excluded
// (their own branches keep their pinned class names: ssh-fleet/scp-fleet/
// rsync-fleet/sftp-fleet — the URL shape is checked there too). Flag-
// ATTACHED destination values (`--remote=augustus:/repo`,
// `--store=ssh://augustus`) are split at the `=` and scanned like bare
// tokens — same separated/attached twin discipline as every flag class.
function fleetDestinationHit(cmd, tokens) {
  const remoteSpecTools = REMOTE_SPEC_TOOLS.has(cmd)
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]
    const vals = [t]
    const eq = t.indexOf("=")
    if (t.startsWith("-") && eq > 0) vals.push(t.slice(eq + 1))
    for (const v of vals) {
      if (urlTokenIsFleet(v)) return true
      if (remoteSpecTools && remoteDestTokenIsFleetHost(v)) return true
      if (cmd === "nix-copy-closure" && !v.startsWith("-") && bareTokenIsFleetHost(v)) return true
    }
  }
  if (SYSTEMD_REMOTE_TOOLS.has(cmd)) return systemdRemoteIsFleet(tokens)
  return false
}

// git config READ flags — `git config` WITHOUT one of these is a write form
// (set/unset/add/--replace-all …) → ask (round 3 seam 3c: G9/G10 wrote
// include.path / core.fsmonitor through the "setup is gated" bound).
const GIT_CONFIG_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
  "--show-origin",
  "--show-scope",
  "--show-defaults",
])

// ── rm: directory-scoped allowance (owner decision 2026-12-11b, hardened per
//    PR #20 review rounds 1-3) ──────────────────────────────────────────────
// Sanctioned prefixes ("workspace directories, or tmp"). /tmp/opencode is
// subsumed by /tmp. /var/tmp included as the other standard tmp location.
// The repo + agent worktrees are safe per the owner's rationale: tracked
// files are recoverable via git — which REQUIRES .git to survive, hence the
// .git-segment and checkout-root rejections below.
export const RM_ALLOWED_PREFIXES = [
  "/tmp",
  "/var/tmp",
  "/home/jacob/.t3/worktrees",
  "/home/jacob/.local/share/opencode/worktree",
  "/home/jacob/git/homelab",
]
// Umbrella prefixes: individual worktrees live BELOW a project level, so
// require depth ≥ 2 — the umbrella itself (and the project grouping dir) can
// never be auto-removed.
const RM_UMBRELLA_PREFIXES = new Set(["/home/jacob/.t3/worktrees", "/home/jacob/.local/share/opencode/worktree"])

// Characters that make a path token UNPROVABLE: unexpanded parameter/command
// substitution ($, backtick), brace expansion, and glob metacharacters (a
// glob can traverse symlinked dirs at expansion time and cannot be
// lstat-walked). ANY occurrence → not scoped → ask (fail closed; quoted
// literals containing these characters over-ask, acceptably).
const EXPANSION_CHARS_RE = /[$`{}*?[\]]/

// Lexical absolute-path normalization: requires leading "/", collapses
// duplicate slashes, resolves "." and ".." WITHOUT touching the filesystem.
export function normalizeAbsPath(p) {
  if (typeof p !== "string" || !p.startsWith("/")) return null
  const out = []
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      out.pop()
      continue
    }
    out.push(seg)
  }
  return "/" + out.join("/")
}

// Prefix containment (NOT strictness — classifyRm enforces strict-descendant
// and depth rules on top). Segment-aware: /tmp-evil and
// /home/jacob/git/homelab-secrets never match.
export function withinAllowedPrefixes(absPath) {
  return RM_ALLOWED_PREFIXES.some((base) => absPath === base || absPath.startsWith(base + "/"))
}

// lstat component-walk over the RAW (lexically un-normalized) path: ANY
// symlink component → true. For recursive forms (or trailing-slash paths) a
// symlinked FINAL component also → true (rm follows `link/`; `rm -rf link`
// without slash would only unlink, but we reject anyway for recursive forms).
// ENOENT → keep walking (nothing exists to follow); any other error → true
// (unprovable → fail closed). Intermediate ".." is walked as the KERNEL sees
// it (resolved against the preceding component's target), which is exactly
// why the raw walk is required (lexical collapse is unsound after symlinks).
export function pathTouchesSymlink(rawPath, recursive) {
  const trailingSlash = rawPath.length > 1 && rawPath.endsWith("/")
  const segments = rawPath.split("/").filter((s) => s !== "" && s !== ".")
  let cur = ""
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const isFinal = i === segments.length - 1
    if (seg === "..") {
      // kernel resolves ".." against the real parent of the resolved prefix;
      // walk conservatively: if we can't lstat, fail closed below via cur.
      cur = cur.slice(0, cur.lastIndexOf("/")) || ""
      continue
    }
    cur += "/" + seg
    let st
    try {
      st = lstatSync(cur)
    } catch (e) {
      if (e && e.code === "ENOENT") continue
      return true // unprovable → fail closed
    }
    if (st.isSymbolicLink()) {
      if (!isFinal) return true
      if (recursive || trailingSlash) return true
      // non-recursive final symlink: rm unlinks the link itself → contained
    }
  }
  return false
}

// One rm path argument: provably contained? exact=false (any inexact escape
// / crude fallback) → unprovable → false (round 2 finding 2: ANSI-C
// misdecoding must never feed the downgrade).
function rmPathProvablyContained(raw, exact, recursiveState) {
  if (!exact) return false
  if (EXPANSION_CHARS_RE.test(raw)) return false
  if (!raw.startsWith("/")) return false // relative/~/… — no cwd in event
  let recursive = recursiveState.value
  if (raw.length > 1 && raw.endsWith("/")) recursive = true
  if (pathTouchesSymlink(raw, recursive)) return false
  const abs = normalizeAbsPath(raw)
  if (abs === null) return false
  if (abs.split("/").includes(".git")) return false
  // strict descendant + umbrella depth rule (Blocker 6)
  const base = RM_ALLOWED_PREFIXES.find((b) => abs === b || abs.startsWith(b + "/"))
  if (base === undefined) return false
  if (abs === base) return false // never the sanctioned base itself
  const depth = abs.slice(base.length + 1).split("/").filter(Boolean).length
  if (RM_UMBRELLA_PREFIXES.has(base) && depth < 2) return false
  // never auto-remove a git checkout root (repo or worktree): <abs>/.git
  // existing means deleting <abs> destroys git state (A12/A14 class).
  try {
    lstatSync(abs + "/.git")
    return false
  } catch (e) {
    // ENOENT/ENOTDIR: no .git there (or <abs> is a plain file — can't be a
    // checkout root). Any OTHER error: unprovable → fail closed.
    if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) return false
  }
  return true
}

// One redirect WRITE target: sinks are harmless; everything else must pass
// the full containment proof WITH final-symlink rejection (open() FOLLOWS
// the final symlink — `> /tmp/link` truncates the TARGET, round 3 seam 1).
export function redirectTargetContained(raw, exact) {
  if (REDIRECT_SINKS.has(raw)) return true
  // Round-7 twin-spelling self-audit (twin row M5): the SHELL-REDIRECT twin
  // of the edit/write-action secrets gate — a write redirect targeting sops
  // secrets material is NEVER "contained", even inside a repo checkout
  // (truncating/overwriting an encrypted secrets file is the same
  // authorization shape as editing it; asks via the existing
  // redirect-target / rm-unscoped lanes at every call site).
  if (exact !== false && isSecretsPath(raw)) return false
  return rmPathProvablyContained(raw, exact, { value: true })
}

// Classify an rm invocation (already-normalized tokens, tokens[0] === "rm"):
// "scoped" (provably contained → sanctioned allow), "unscoped" (anything else,
// including every unprovable form → ASK), or null (not an rm command).
// exacts parallels tokens (missing → treated as exact, for legacy direct
// callers; classifyRm ALWAYS passes the rich array). leadingTargets: the
// write-redirect targets skipped BEFORE the command word during
// normalization — they truncate files exactly like trailing ones.
export function classifyRmTokens(tokens, exacts, leadingTargets, ops) {
  if (leadingTargets !== undefined) {
    for (const tg of leadingTargets) {
      if (!redirectTargetContained(tg.v, tg.exact)) return "unscoped"
    }
  }
  let recursive = false
  let seenDoubleDash = false
  const paths = []
  for (let idx = 1; idx < tokens.length; idx++) {
    const t = tokens[idx]
    const exact = exacts === undefined ? true : exacts[idx] !== false
    // redirects parse at SHELL level — even after `--` (that only ends rm's
    // OWN option parsing): `rm -- /tmp/x > /dev/null` still redirects. The
    // ops array (from the rich tokenizer) marks UNQUOTED operator tokens —
    // a quoted ">" literal argument is NOT a redirect; without the array
    // (legacy direct callers) fall back to text parsing.
    const op = ops !== undefined ? (ops[idx] === true ? parseRedirectOp(t) : null) : parseRedirectOp(t)
    if (op !== null) {
      if (op.consume === 2) {
        const target = tokens[idx + 1]
        const targetExact = exacts === undefined ? true : exacts[idx + 1] !== false
        if (op.write) {
          if (target === undefined || !redirectTargetContained(target, targetExact)) return "unscoped"
        }
        idx++
      }
      continue
    }
    if (!seenDoubleDash) {
      if (t === "--") {
        seenDoubleDash = true
        continue
      }
      if (t.startsWith("-") && t !== "-") {
        if (/^-[a-zA-Z]*[rR]/.test(t) || t === "--recursive") recursive = true
        continue
      }
    }
    paths.push({ raw: t, exact })
  }
  if (paths.length === 0) return "unscoped"
  const recursiveState = { value: recursive }
  for (const p of paths) {
    if (p.raw.length > 1 && p.raw.endsWith("/")) recursiveState.value = true
    // Round 7 (reviewer r7-inert invariant "rm secrets path → ask"):
    // DELETING sops secrets material is the owner lane — the rm twin of the
    // edit/write-action secrets gate and the write-redirect secrets gate
    // (twin-audit M5/M7). Any path argument matching the secrets patterns
    // (bare directory form included, via the trailing-slash variant) makes
    // the rm unscoped → ask, even inside a sanctioned repo checkout.
    // Fail-safe lexical match: `secrets/../x` asks although `..` resolves
    // out of the directory (same fail-closed direction as rm expansions).
    if (isSecretsPath(p.raw) || isSecretsPath(p.raw.endsWith("/") ? p.raw : `${p.raw}/`)) return "unscoped"
    if (!rmPathProvablyContained(p.raw, p.exact, recursiveState)) return "unscoped"
  }
  return "scoped"
}

// Resource-string entry point (keeps the pre-review signature for tests).
export function classifyRm(resource) {
  const n = normalizeRich(resource)
  const looksLikeRm = /(?:^|\s)rm(?:\s|$)/.test(n.rawTokens.join(" "))
  if (n.broken || n.tokens.length === 0) {
    // normalization failed closed (or nothing runs): if it looks like rm,
    // fail closed as unscoped; else not our business
    return looksLikeRm ? "unscoped" : null
  }
  if (n.tokens[0] !== "rm") return null
  if (!n.understood) return "unscoped" // rm-looking but unprovable command word
  return classifyRmTokens(n.tokens, n.exacts, n.redirectTargets, n.ops)
}

// ── non-shell gates ────────────────────────────────────────────────────────
// webfetch: AGENTS.md has always claimed "webfetch asks" — make it true even
// under the T3 wildcard.
// secrets files: edits to sops-encrypted material or the sops config are
// owner-lane operations. Regex covers zero-intermediate-dir forms too
// (nix-config/secrets/…, minor 13). Both `edit` and `write` actions.
export const SECRETS_PATH_PATTERNS = [
  /(?:^|\/)nix-config\/(?:.*\/)?secrets\//,
  /(?:^|\/)\.sops\.yaml$/,
  // round 8 B3: the deployed sops-nix runtime material (age keys, the
  // secrets dir sops-nix decrypts from) — ~/.config/sops/age/keys.txt,
  // ~/.config/sops-nix/secrets/** etc. (any .config/sops* directory).
  /(?:^|\/)\.config\/sops[^/\s]*(?:$|\/)/,
]

// ROUND 9 B1(a) — SEGMENT-ROBUST matching: the write-verb lane has NO cwd
// in the event, so an agent with workdir=nix-config/modules/x typing the
// ORDINARY IDIOM `cp /tmp/f secrets/nixos.yaml` produced a relative token
// the literal `nix-config/` prefix pattern could not see (while the rm and
// redirect lanes asked on the same spelling — a half-closed family).
// Rule: a path segment EXACTLY equal to "secrets" anywhere in the target
// (any prefix or none) matches the secrets class. Accepted over-ask: a
// non-sensitive directory literally named "secrets" (none in this repo —
// every */secrets/ dir is genuine sops material; correct-by-construction
// here, registered direction 21).
function hasSecretsSegment(raw) {
  return raw.split("/").some((seg) => seg === "secrets")
}

export function isSecretsPath(resource) {
  const r = norm(resource)
  return hasSecretsSegment(r) || SECRETS_PATH_PATTERNS.some((re) => re.test(r))
}

// ── SELF-PROTECT (round 8 B4): the gate's own enforcement surface.
// opencode's discover() loads EVERY .js/.ts in ~/.config/opencode/plugin/
// and reads ~/.config/opencode/opencode.json — replacing the plugin file or
// config with a plain cp/mv/ln disables or rewrites the gate itself, then a
// fluid `home-manager switch` (now gated) activates source changes. Direct
// spellings ask; `bash -c '… > ~/.config/opencode/plugin/evil.js'` remains
// inside the conceded executor-string residual — the bound is mistake-
// filtering, NOT protection against an agent determined to rewrite the gate
// (same-user trust model). The HM-managed /nix/store targets are root-owned
// and immutable — a confused cp onto them fails EACCES (documented backstop).
const SELF_PROTECT_PATH_PATTERNS = [/(?:^|\/)\.config\/opencode(?:$|\/)/]

// ROUND 9 B1(a): basename matching — the deployed surface has exactly two
// canonical filenames; a write-verb argument whose BASENAME is either one
// asks regardless of leading prefix (the relative-cwd idiom:
// `cp /tmp/x opencode.json` with workdir=~/.config/opencode, and
// `ln -sf /tmp/evil.js homelab-permission-gate.js` with workdir=plugin/).
// Registered over-ask direction 22: these names are unique enough that a
// same-named file elsewhere is fail-safe to ask on.
const SELF_PROTECT_BASENAMES = new Set(["opencode.json", "homelab-permission-gate.js"])

export function isSelfProtectPath(resource) {
  const r = norm(resource)
  if (SELF_PROTECT_PATH_PATTERNS.some((re) => re.test(r))) return true
  const base = r.slice(r.lastIndexOf("/") + 1)
  return SELF_PROTECT_BASENAMES.has(base)
}

// ── NIX-CONF (ROUND 16, FINDING-R16A): the daemon-forwarded USER conf.
// The five-name executor family was gated on the --option/NIX_CONFIG ARGV
// channel only — CHANNEL-SHAPED, not CAPABILITY-SHAPED (the fifth narrow-
// surface occurrence). Nix ALSO reads $XDG_CONFIG_HOME/nix/nix.conf
// (default ~/.config/nix/nix.conf) and FORWARDS it to the daemon (unlike
// the root-owned system conf): a `post-build-hook = <path>` planted there
// runs AS ROOT on ANY ordinary ambient-allowlisted `nix build`, zero
// --option tokens — reviewer LIVE-PROVEN (uid 0, /etc/shadow read, fresh
// derivation, default sandbox; control without the hook clean). BOTH steps
// were plugin-allowed AND ambient-allowed (cp/mkdir allowlisted, "nix
// build *" allowlisted, edit/write allowRepoEdit "*"), so production was
// exposed too — with a stark INVERTED ASYMMETRY: the tilde spelling asked
// (write-path-relative), the expansion asked (write-path-unprovable), and
// the FULLY-PROVABLE ABSOLUTE spelling ALLOWED. Fix per the reviewer
// prescription: gate the FILE, not just the argv token — basename rule
// mirroring the SELF_PROTECT_BASENAMES/opencode.json precedent (direction
// 22) PLUS the `.config/nix` tree pattern mirroring SELF_PROTECT_PATH_-
// PATTERNS: the basename covers every XDG root, NIX_USER_CONF_FILES
// targets named nix.conf and fail-safe strays (/tmp/nix.conf asks —
// registered cost, direction 33); the pattern covers the tree generally
// (any file under .config/nix/, directory-shaped arguments, the mv-into-
// place spelling). The design gates the PLANTING, not the TRIGGER: an
// ordinary `nix build` stays fluid (reviewer G4) because the chain now
// asks at the write step. System conf (/etc/nix/*) is root-owned — EACCES
// for jacob, permission-blocked (evidence-verified, NOT residual); the
// NIX_USER_CONF_FILES/NIX_CONF_DIR env lanes were already env-canon gated.
const NIX_CONF_PATH_PATTERNS = [/(?:^|\/)\.config\/nix(?:$|\/)/]
const NIX_CONF_BASENAMES = new Set(["nix.conf"])

export function isNixConfPath(resource) {
  const r = norm(resource)
  if (NIX_CONF_PATH_PATTERNS.some((re) => re.test(r))) return true
  const base = r.slice(r.lastIndexOf("/") + 1)
  return NIX_CONF_BASENAMES.has(base)
}

// A path argument hits the secrets globs (bare-directory forms included via
// the trailing-slash variant) or the self-protect surface. Flag-ATTACHED
// values are matched too — ROUND 11 (BLOCKER-1 fix): the candidate set now
// covers EVERY attachment spelling, not just `=`-joined: the `=`-split on
// ANY token (`--directory=secrets`, `of=…`) plus the rest-of-cluster after a
// single-dash prefix (`-tsecrets/x`, `-Cdir`, `-ofile` — the slice(2)
// backstop for flags the per-verb table does not enumerate). The table walk
// in protectedPathWriteCheck is the PRIMARY mechanism; this raw scan is the
// fail-safe net (twin-spelling checklist item 4 made true in code).
function pathArgProtectionName(raw) {
  const candidates = [raw, raw.endsWith("/") ? raw : `${raw}/`]
  const eq = raw.indexOf("=")
  if (eq > 0) candidates.push(raw.slice(eq + 1))
  if (raw.length > 2 && raw.startsWith("-") && !raw.startsWith("--")) candidates.push(raw.slice(2))
  for (const c of candidates) {
    if (isSecretsPath(c)) return "secrets-write"
    if (isSelfProtectPath(c)) return "self-protect"
    // ROUND 16 (FINDING-R16A): the daemon-forwarded nix USER conf — root
    // class, gated as a FILE (basename + .config/nix tree pattern) on every
    // write-canon surface this raw scan feeds.
    if (isNixConfPath(c)) return "nix-conf-write"
  }
  return null
}

// Lexical path join for cd-tracking (round 9 B1(b)): resolve `raw` (which
// may be relative) against the tracked cwd WITHOUT filesystem access —
// `.`/`..`/duplicate slashes resolved lexically, mirroring the rm
// containment discipline. Absolute/~ targets replace the cwd; an unknown
// cwd stays unknown (segment matching still covers bare-relative forms).
function joinPaths(cwd, raw) {
  if (raw.startsWith("/") || raw.startsWith("~")) return raw
  if (cwd === undefined) return raw
  const parts = cwd.split("/")
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (parts.length > 1) parts.pop()
    } else parts.push(seg)
  }
  return parts.join("/") || "/"
}

// Round 8 B3+B4: TOTAL secrets write protection + self-protect, as a
// GENERIC path-argument scan over the WRITE-VERB canon — the parsed-command
// twins of the already-gated edit/write-action, redirect and rm surfaces
// (cp/mv/install/tee/dd/sed -i/truncate/ln onto secrets all ran clean at
// round 7 while the runbook claimed "EVERY write surface"). NOT in the
// canon (documented bounds): VCS worktree operations (git checkout/switch/
// apply writing TRACKED secrets files is normal repo flow — activation of
// changes rides the gated home-manager/nixos-rebuild switch; round 11
// scoping: destructive worktree hygiene — git clean/restore/stash-drop over
// UNTRACKED material — is registered residual, MINOR-2: in-repo untracked
// secrets material is regenerable fixture content while the real key
// material lives outside the repo where git cannot reach), repo-wide
// formatters (dprint/nixfmt), and read verbs (cat/grep/tar-listing —
// reading secrets is the same-user residual like every file read).
//
// ── ROUND 11 — THE PER-VERB VALUE-FLAG TABLE (the reviewer-prescribed root
// fix for BLOCKER-1/2/3; round-8 general-rules precedent: close the FAMILY,
// not the instance). The round-10 loop skipped every flag token without an
// `=` (`if (eq <= 0) continue`), so ATTACHED flag values were never scanned:
// `sed -i -e's/ask/allow/' ~/.config/opencode/opencode.json` (gate-config
// rewrite), `cp -t~/.config/opencode/plugin /tmp/e.js` (plugin-plant into
// discover()), `sed -i -e'…' <plugin-symlink>` (symlink displacement —
// falsifying the self-tamper EACCES-backstop sentence, reviewer disk-
// verified) all ALLOWED under the T3 wildcard; and the "first non-flag
// token" skip-slot misaligned for tokenless flag modes (`chmod -x
// <protected>` consumed the FILE as the mode slot; `chmod --reference=R`
// consumed the FILE because no separate MODE token exists), while flag
// VALUES (`-m 700`, `-d <date>`, `-S <suffix>`, `--backup=numbered`) were
// parsed as direction-24 relative paths (6 unregistered over-asks).
// The table resolves, PER VERB:
//   (a) which flags take a VALUE — separated (`-t DIR`), ATTACHED
//       (`-tDIR`), cluster-with-attached-value (`-e's/…/'` after bools),
//       `=`-joined (`--target-directory=DIR`) — built from the real
//       --help/man semantics of EVERY canon verb (evidence:
//       value-flag-help-sweep.txt in the run dir; tree/zip/unzip are not
//       installed here — documented man-page semantics, disclosed).
//   (b) the value KIND:
//       "w"   path-WRITE value → protected-path scan + expansion lane +
//             direction-24 relative check (per the verb's relative rule)
//       "r"   path-READ value → consumed, NOT scanned (reading is the
//             same-user residual like every read verb)
//       "v"   NON-path value (mode/owner/group/date/size/suffix/enum/
//             script/password/port/pattern) → consumed, NEVER treated as
//             a path argument (BLOCKER-3 fix)
//       "x"   executor value → consumed here; the exec gate itself lives in
//             write-verb-exec-flag / the ssh-scp-rsync branches (raw tokens
//             are not mutated, so those gates see every spelling)
//       "vi"  optional ATTACHED value only (sed -i[SUFFIX], mkdir -Z[=CTX])
//             — rest-of-cluster consumed as "v"; NEVER consumes the next
//             token (`sed -i s/a/b/ f` keeps s/a/b/ as the script operand)
//       "vo"/"wo" long flag with OPTIONAL =value (v / w respectively)
//       "wv"  two-token value: first w, second v (find -fprintf FILE FMT)
//       "v2"  TWO-argument non-path flag (nix --option name value, --arg
//             name expr, --argstr, --arg-from-file, --override-flake,
//             --override-input; classic nix-build --arg/--argstr/--option)
//             — BOTH tokens consumed, neither scanned. ROUND 13: arity is
//             part of the table contract (VALUE_KIND_ARITY + the checked-in
//             help-derived oracle test) — consuming a 2-arg flag as 1
//             desyncs the walk; pre-subcommand that HID the subcommand and
//             skipped the entire scan (FINDING-R13B)
//       "del" marker (find -delete)
//   (c) positional-operand semantics via `pos`:
//       "path" (default) every positional is a path operand (scan +
//             direction 24 per the verb's relative membership)
//       "read" positionals are READS, never scanned (sort/tree/find inputs,
//             nix installables) — their write destinations are FLAG values
//       "first" only positional[0] is a path (mknod NAME TYPE [MAJ MIN])
//       "mode0"/"owner0"/"attr0" positional[0] is consumed as the MODE /
//             OWNER[:GROUP] / +-=attr operand ONLY when shaped like one
//             (BLOCKER-2 fix — `chmod -x <protected>` has NO mode operand;
//             the file lands in slot 0 and IS scanned; `chmod +x /tmp/x.sh`
//             stays fluid; `chmod --reference=R FILE` needs no conditional:
//             FILE is not mode-shaped, so it is scanned)
//       "script0" sed: positional[0] is the SCRIPT — protection-scanned for
//             round-9 parity, never relative-asked — UNLESS a script flag
//             (-e/-f/--expression/--script-file/--file) is present; then
//             positional[0] is already a FILE operand (full treatment).
//   Plus per-verb specials: `mvAncestor` (protected-tree displacement,
//   MAJOR-1 seed ruling), `findActions` (-delete containment),
//   `flagRelative` (write-destination flag values of read-positional verbs
//   join direction 24 — sort/tree/find/nix build; these are ambient-
//   ALLOWLISTED, unlike the round-10-excluded archive/transfer verbs),
//   `nixBuildOnly` (subcommand-gated walk for `nix build` / `nix flake
//   lock|update`), `nixGlobals` + `failClosedFlags` (ROUND 12), `ddCustom`
//   (of= only).
// Unknown flags fail SAFE: an unknown long or short-cluster token gets the
// raw protection scan (pathArgProtectionName's =-split + slice(2) attached
// candidates) and the cluster walk STOPS (an unknown char may take a value);
// a separated value of an UNLISTED value flag then falls through to the
// positional rule — scanned for full-canon verbs (over-ask direction), read
// for sort/tree/find. ROUND-12 CORRECTION (FINDING-1): the round-11 claim
// that the read-positional verbs' write-destination flags were "enumerated
// exhaustively from --help" was FALSE for nix (`--profile` and
// `--output-lock-file` were absent — their separated values landed in the
// unscanned read slot and `nix build --profile <plugin-symlink>` displaced
// the deployed gate, reviewer-verified). The nix lane (nix build, nix flake
// lock/update, dashed nix-build) therefore FAILS CLOSED: any flag absent
// from its exhaustive table asks (`nix-unknown-flag`), and exhaustiveness
// is now pinned by a CHECKED-IN --help-diff expectation test (the
// round-11 axis derived its rows from the table itself and was blind to
// omissions by construction). `--` stops flag parsing (GNU semantics).
export const VERB_VALUE_FLAGS = {
  cp: {
    s: { t: "w", S: "v" },
    sb: "avrlPpLHRsnxuTbcidfhZ",
    l: {
      "target-directory": "w",
      suffix: "v",
      backup: "vo",
      reflink: "vo",
      preserve: "vo",
      "no-preserve": "vo",
      sparse: "vo",
      update: "vo",
      interactive: "vo",
      debug: "vo",
    },
  },
  mv: {
    s: { t: "w", S: "v" },
    sb: "finbuvTZ",
    l: {
      "target-directory": "w",
      suffix: "v",
      backup: "vo",
      update: "vo",
      interactive: "vo",
      debug: "vo",
      "version-control": "vo",
    },
    mvAncestor: true,
  },
  install: {
    s: { t: "w", m: "v", o: "v", g: "v", S: "v" },
    sb: "bcCdDpTv",
    l: { "target-directory": "w", mode: "v", owner: "v", group: "v", suffix: "v", backup: "vo", "strip-program": "x" },
  },
  ln: { s: { t: "w", S: "v" }, sb: "sfinvrRPLdbT", l: { "target-directory": "w", suffix: "v", backup: "vo" } },
  tee: { s: {}, sb: "aip", l: { "output-error": "vo" } },
  truncate: { s: { s: "v", o: "v" }, sb: "c", l: { size: "v", "io-blocks": "v", reference: "r" } },
  unlink: { s: {}, sb: "", l: {} },
  shred: { s: { n: "v", s: "v" }, sb: "fuvxz", l: { iterations: "v", size: "v", "random-source": "r", remove: "vo" } },
  rmdir: { s: {}, sb: "pv", l: {} },
  patch: {
    s: { d: "w", i: "r", o: "w", r: "w", p: "v", F: "v", B: "v", Y: "v", V: "v", D: "v", g: "v", x: "v" },
    sb: "bcenNuERlstfZ",
    l: {
      directory: "w",
      input: "r",
      output: "w",
      "reject-file": "w",
      prefix: "v",
      "basename-prefix": "v",
      "version-control": "v",
      ifdef: "v",
      strip: "v",
      fuzz: "v",
      "quoting-style": "v",
    },
  },
  chmod: { s: {}, sb: "cfvhRHLP", l: { reference: "r" }, pos: "mode0" },
  chown: { s: {}, sb: "cfvhRHLP", l: { reference: "r", from: "v" }, pos: "owner0" },
  // MAJOR-1 (round 11): chgrp is chown's twin ("the least defensible" gap —
  // `chgrp -R users nix-config/secrets` allowed under T3), setfacl/chattr
  // rewrite ACLs/attrs of protected files, mkfifo/mknod plant nodes in them.
  chgrp: { s: {}, sb: "cfvhRHLP", l: { reference: "r" }, pos: "owner0" },
  chattr: { s: { p: "v", v: "v" }, sb: "RfV", l: {}, pos: "attr0" },
  setfacl: {
    s: { m: "v", x: "v", M: "r", X: "r" },
    sb: "bkndRLP",
    l: { modify: "v", remove: "v", "modify-file": "r", "remove-file": "r", set: "v", "set-file": "r", restore: "r" },
  },
  mkfifo: { s: { m: "v", Z: "vi" }, sb: "", l: { mode: "v", context: "vo" } },
  mknod: { s: { m: "v", Z: "vi" }, sb: "", l: { mode: "v", context: "vo" }, pos: "first" },
  touch: { s: { d: "v", t: "v", r: "r" }, sb: "acmfh", l: { date: "v", reference: "r", time: "v" } },
  mkdir: { s: { m: "v", Z: "vi" }, sb: "pv", l: { mode: "v", context: "vo" } },
  sed: {
    s: { e: "v", f: "r", i: "vi", l: "v" },
    sb: "nsEruz",
    l: { expression: "v", file: "r", "script-file": "r", "in-place": "vo", "line-length": "v" },
    pos: "script0",
  },
  rsync: {
    s: { e: "x", T: "w", B: "v", f: "v", "@": "v" },
    sb: "avrlptgoDAXUHOJNkKLEmnyWxszcCFihqP0123456789",
    l: {
      rsh: "x",
      "rsync-path": "x",
      "backup-dir": "w",
      "partial-dir": "w",
      "temp-dir": "w",
      "log-file": "w",
      "write-batch": "w",
      "only-write-batch": "w",
      "read-batch": "r",
      "exclude-from": "r",
      "include-from": "r",
      "files-from": "r",
      "confine-root": "r",
      "link-dest": "r",
      "copy-dest": "r",
      "compare-dest": "r",
      info: "v",
      debug: "v",
      stderr: "v",
      suffix: "v",
      chmod: "v",
      "checksum-choice": "v",
      "block-size": "v",
      "max-delete": "v",
      "max-size": "v",
      "min-size": "v",
      "max-alloc": "v",
      usermap: "v",
      groupmap: "v",
      chown: "v",
      chgrp: "v",
      timeout: "v",
      contimeout: "v",
      "modify-window": "v",
      "compress-choice": "v",
      "compress-level": "v",
      "compress-threads": "v",
      "skip-compress": "v",
      filter: "v",
      exclude: "v",
      include: "v",
      port: "v",
      "log-file-format": "v",
      "out-format": "v",
      iconv: "v",
      protocol: "v",
      "stop-at": "v",
    },
  },
  scp: {
    s: { c: "v", D: "x", F: "r", i: "r", J: "v", l: "v", o: "v", P: "v", S: "x", X: "v" },
    sb: "346ABCOpqRrTv",
    l: {},
  },
  tar: {
    s: { C: "w", f: "w", T: "r", X: "r", I: "x", g: "w", b: "v", N: "v", V: "v" },
    sb: "AcdrutxGnzjJZyhpkUwlMSi",
    l: {
      directory: "w",
      file: "w",
      "files-from": "r",
      "exclude-from": "r",
      exclude: "v",
      "exclude-ignore": "r",
      "exclude-ignore-recursive": "r",
      "exclude-tag": "r",
      "exclude-tag-all": "r",
      "exclude-tag-under": "r",
      "add-file": "r",
      transform: "v",
      xform: "v",
      "listed-incremental": "w",
      "volno-file": "w",
      "index-file": "w",
      level: "v",
      "hole-detection": "v",
      occurrence: "vo",
      "sparse-version": "v",
      label: "v",
      mtime: "v",
      newer: "v",
      "after-date": "v",
      "newer-mtime": "v",
      owner: "v",
      group: "v",
      mode: "v",
      "rmt-command": "x",
      "rsh-command": "x",
      "use-compress-program": "x",
      "compress-program": "x",
      "to-command": "x",
      "checkpoint-action": "x",
      "one-top-level": "wo",
      "blocking-factor": "v",
      "record-size": "v",
      checkpoint: "v",
      "quoting-style": "v",
      warning: "v",
      "strip-components": "v",
    },
  },
  zip: {
    s: { P: "v", b: "w", t: "v", x: "v", i: "v", n: "v", s: "v" },
    sb: "rmjdefgDXyzcqlpETSUvwAh0123456789",
    l: { "unzip-command": "x" },
  },
  unzip: { s: { d: "w", x: "v", i: "v", P: "v", b: "w" }, sb: "onqjacCEFGKLMNpsStTuUvVXyZ$", l: {} },
  gzip: { s: { S: "v" }, sb: "cdfhklmnNqrtv123456789", l: { suffix: "v" } },
  gunzip: { s: { S: "v" }, sb: "cdfhklmnNqrtv123456789", l: { suffix: "v" } },
  zstd: {
    s: { o: "w", D: "r", T: "v", B: "v", b: "v", e: "v", M: "v", P: "v", s: "v", w: "v" },
    sb: "cdfklmqrtvz0123456789#",
    l: { output: "w", "output-dir-flat": "w", "output-dir-mirror": "w", format: "v", threads: "vo", long: "vo" },
  },
  bzip2: { s: {}, sb: "cdfktqvzshLV123456789", l: {} },
  xz: {
    s: { T: "v", S: "v", M: "v", F: "v" },
    sb: "cdkftlqevhH0123456789",
    l: { threads: "vo", suffix: "v", format: "v", memlimit: "v", "block-size": "v", check: "v" },
  },
  // MAJOR-1 (round 11): read-allowlisted tools with WRITE-destination flags.
  // Their positionals are READS (inputs/dirs/start points); the -o/-fprint
  // family is the write side → w + direction 24 (flagRelative: these verbs
  // ARE on the ambient allowlist, unlike the round-10 archive/transfer
  // exclusion — a relative out-destination is unprovable exactly like a
  // relative cp destination).
  sort: {
    s: { o: "w", T: "w", k: "v", t: "v", S: "v" },
    sb: "bcdfghimsMnRrVuz",
    l: {
      output: "w",
      "temporary-directory": "w",
      key: "v",
      "field-separator": "v",
      "buffer-size": "v",
      "compress-program": "x",
      "files0-from": "r",
      "random-source": "r",
      sort: "v",
      "batch-size": "v",
      parallel: "v",
      check: "vo",
      debug: "v",
    },
    pos: "read",
    flagRelative: true,
  },
  tree: {
    s: { o: "w", H: "v", P: "v", I: "v", L: "v", T: "v" },
    sb: "adfhilpsuxCDFgNQqARnt",
    l: { charset: "v", timefmt: "v", sort: "v", filelimit: "v", gitfile: "r" },
    pos: "read",
    flagRelative: true,
    sdLong: true,
  },
  find: {
    s: { O: "v", D: "v" },
    sb: "PLH",
    sdLong: true,
    l: {
      fprint: "w",
      fprint0: "w",
      fls: "w",
      fprintf: "wv",
      delete: "del",
      printf: "v",
      "files0-from": "r",
      maxdepth: "v",
      mindepth: "v",
      regextype: "v",
      context: "v",
      name: "v",
      iname: "v",
      path: "v",
      ipath: "v",
      wholename: "v",
      iwholename: "v",
      regex: "v",
      iregex: "v",
      lname: "v",
      ilname: "v",
      type: "v",
      xtype: "v",
      fstype: "v",
      user: "v",
      group: "v",
      uid: "v",
      gid: "v",
      perm: "v",
      size: "v",
      links: "v",
      inum: "v",
      used: "v",
      amin: "v",
      atime: "v",
      cmin: "v",
      ctime: "v",
      mmin: "v",
      mtime: "v",
      anewer: "r",
      cnewer: "r",
      newer: "r",
      newermt: "v",
      newerat: "v",
      newerct: "v",
      samefile: "r",
    },
    pos: "read",
    findActions: true,
    flagRelative: true,
  },
  // `nix build -o/--out-link <path>` creates the out-link symlink AT <path>
  // (MAJOR-1: `-o ~/.config/opencode/plugin/evil.js` planted into
  // discover()). Installables stay read; -o joins direction 24 (no repo
  // workflow uses relative out-links — verified by grep; the `result`
  // default needs no -o at all). The dashed classic twin nix-build gets the
  // same table (--add-root writes a root symlink too).
  // ROUND-12 FINDING-1 fix: the nix lane is FAIL-CLOSED on unlisted flags
  // (a read-positional verb must not let an unlisted value flag's separated
  // value fall into an unscanned slot — `nix build --profile <plant>` and
  // `--output-lock-file <secrets>` were the verified writes). The long
  // tables below enumerate EVERY option from the real `nix build --help` /
  // `nix flake lock --help` / `nix-build --help` output on this machine
  // (nix 2.34.9 — evidence: nix-help-sweep.txt in the run dir), pinned by
  // the checked-in --help-diff expectation test; nix-level globals resolve
  // through nixGlobalKind() in both pre- and post-subcommand positions.
  // Write-destination values: --out-link/-o, --profile (REPLACES the target
  // symlink — reviewer-verified displacement of the deployed plugin link),
  // --output-lock-file (OVERWRITES any file — reviewer-verified on
  // opencode.json + secrets), --add-root, --store/--eval-store (create a
  // store tree at the path — lower damage class, gated anyway: junk under
  // a protected surface; relative/URL store specs ask as unprovable).
  nix: {
    s: { o: "w", f: "r", I: "r", j: "v", E: "v" },
    sb: "LvkKqhn",
    l: {
      "out-link": "w",
      profile: "w",
      "output-lock-file": "w",
      store: "w",
      "eval-store": "w",
      "add-root": "w",
      "reference-lock-file": "r",
      file: "r",
      include: "r",
      "flake-registry": "r",
      // ROUND 13 — ARITY is part of the table contract (FINDING-R13B):
      // "v2" = two-argument NON-path flag (both tokens consumed, neither
      // scanned; help metavars: `--option name value`, `--arg name expr`,
      // `--argstr name string`, `--arg-from-file name path`,
      // `--override-flake original-ref resolved-ref`, `--override-input
      // input-path flake-url`). Consuming a 2-arg flag as 1 desyncs the
      // walk and (pre-subcommand) hides the subcommand entirely. The
      // --option build-hook executor setting is twin-gated below.
      "arg-from-file": "v2",
      "arg-from-stdin": "v",
      arg: "v2",
      argstr: "v2",
      expr: "v",
      "inputs-from": "v",
      "log-format": "v",
      option: "v2",
      "override-flake": "v2",
      "override-input": "v2",
      "update-input": "v",
      "max-jobs": "v",
      cores: "v",
      builders: "v",
      "access-tokens": "v",
      "eval-system": "v",
      "experimental-features": "v",
      "extra-experimental-features": "v",
      "build-hook": "x",
      // booleans (nix build --help + nix flake lock --help + global bools):
      // the fail-closed walk requires every one enumerated
      "commit-lock-file": 0,
      debug: 0,
      debugger: 0,
      "dry-run": 0,
      fallback: 0,
      help: 0,
      impure: 0,
      json: 0,
      "keep-failed": 0,
      "keep-going": 0,
      "no-link": 0,
      "no-net": 0,
      "no-pretty": 0,
      "no-registries": 0,
      "no-update-lock-file": 0,
      "no-write-lock-file": 0,
      offline: 0,
      pretty: 0,
      "print-build-logs": 0,
      "print-out-paths": 0,
      quiet: 0,
      rebuild: 0,
      "recreate-lock-file": 0,
      refresh: 0,
      repair: 0,
      "show-trace": 0,
      stdin: 0,
      "update-lock-file": 0,
      verbose: 0,
      version: 0,
      "write-lock-file": 0,
    },
    pos: "read",
    flagRelative: true,
    nixBuildOnly: true,
    nixGlobals: true,
    failClosedFlags: true,
  },
  "nix-build": {
    s: { o: "w", A: "v", f: "r", I: "r", j: "v", E: "v" },
    sb: "QKkvnqh",
    l: {
      "out-link": "w",
      "add-root": "w",
      store: "w",
      "eval-store": "w",
      attr: "v",
      // ROUND 13 arity: classic nix-build synopsis `[--arg name value]
      // [--argstr name value]` + the nix-store --realise pass-through
      // `--option name value` are all TWO-argument flags
      arg: "v2",
      argstr: "v2",
      option: "v2",
      "max-jobs": "v",
      cores: "v",
      file: "r",
      include: "r",
      expr: "v",
      // booleans incl. the nix-store --realise pass-through set the classic
      // man page documents ("all options not listed here are passed to
      // nix-store --realise"): the common ones are enumerated; anything
      // else fails closed (nix-build has ZERO repo usage — verified by
      // grep — so the fail-closed tail costs nothing here)
      "no-out-link": 0,
      "dry-run": 0,
      "keep-going": 0,
      "keep-failed": 0,
      "show-trace": 0,
      repair: 0,
      fallback: 0,
      quiet: 0,
      verbose: 0,
      help: 0,
      version: 0,
      check: 0,
      "print-out-paths": 0,
    },
    pos: "read",
    flagRelative: true,
    nixGlobals: true,
    failClosedFlags: true,
  },
  dd: { ddCustom: true },
}

// ROUND 13: EXPLICIT ARITY per value kind — arity is part of the table's
// contract and is ASSERTABLE (the checked-in --help-derived oracle test
// compares real-tool arity against VALUE_KIND_ARITY[tableKind] for every
// entry), not implied by the walk's consume logic. FINDING-R13B lesson:
// PRESENCE in the table is not correctness — `--option` was tabled (kind
// v, arity 1) but really takes TWO arguments, and the desynced walk hid
// the subcommand entirely. vi/vo/wo never consume a separated token
// ("0|1" = attached/= form only); 0/bool and "del" consume none.
export const VALUE_KIND_ARITY = {
  w: 1,
  r: 1,
  v: 1,
  x: 1,
  v2: 2,
  wv: 2,
  vi: "0|1",
  vo: "0|1",
  wo: "0|1",
  del: 0,
}

// ROUND 12: merged lookup for the nix lane — nix-level global flags are
// legal both BEFORE and AFTER the subcommand, so the build / flake-lock /
// nix-build walks resolve unlisted-in-spec names through the global sets.
// Kinds mirror the pre-scan: --store/--eval-store are path-WRITE (they
// create a store tree at the path), file/include/flake-registry are reads,
// --build-hook names an executor (classifyNix's own nix-build-hook gate
// fires on the raw tokens — consuming the value here does not disarm it),
// the rest are non-path scalars. Returns undefined for names in NEITHER
// set → the fail-closed walk asks (nix-unknown-flag).
const NIX_GLOBAL_KINDS = {
  store: "w",
  "eval-store": "w",
  file: "r",
  include: "r",
  "flake-registry": "r",
  "build-hook": "x",
  expr: "v",
  "extra-experimental-features": "v",
  "experimental-features": "v",
  "access-tokens": "v",
  option: "v2",
  "max-jobs": "v",
  cores: "v",
  "log-format": "v",
  builders: "v",
  "eval-system": "v",
}
const NIX_GLOBAL_BOOL_NAMES = new Set([
  "impure",
  "debug",
  "verbose",
  "quiet",
  "print-build-logs",
  "show-trace",
  "offline",
  "no-net",
  "keep-going",
  "keep-failed",
  "fallback",
  "refresh",
  "help",
  "version",
])
function nixGlobalKind(name) {
  const k = NIX_GLOBAL_KINDS[name]
  if (k !== undefined) return k
  if (NIX_GLOBAL_BOOL_NAMES.has(name)) return 0
  return undefined
}

// ── DIRECTION 24 (round 10 — the cd-inertness fix): the DEPLOYED v2.4.1
// runtime strips plain cd/pushd/popd/chdir/push-location/set-location out
// of the shell resources before the hook fires (extracted from the deployed
// bundle: `var Cs=new Set(["cd","chdir","popd","pushd",
// "push-location","set-location"])` → `d.directories.push(...O.directories)`
// → `continue` SKIPS `d.commands.push({resource:…})`). The event carries NO
// cwd and empty metadata, so a RELATIVE path argument of a write-canon verb
// is UNPROVABLE — exactly rm's direction-18 precedent, applied to the write
// canon: `cd nix-config/secrets && cp /etc/hostname A.yaml` arrives as
// ["cp /etc/hostname A.yaml"] and WROTE THE FILE at round 9 (reviewer E2E
// proof). Relative (and `~`-leading) path args of these verbs ASK.
// Measured fluidity cost: 3/80 daily-driver rows (cp a b, mv a b,
// ln -s a b) — the same fail-safe price rm already pays. Round 11 adds the
// new direct mutators (chgrp/setfacl/chattr/mkfifo/mknod).
// Scope note: the direct file mutators only (reviewer enumeration + the
// instructed touch/mkdir additions); archive/transfer verbs (tar/zip/
// rsync/scp/compressors) keep protected-path + expansion matching but not
// the relative ask — their relative-local-arg shape is ambient-ask in the
// production model (not allowlisted) and documented in the registry entry.
// The read-positional verbs with write-destination FLAGS (sort/tree/find/
// nix build — all ambient-allowlisted) apply direction 24 to those flag
// values via `flagRelative` instead.
const RELATIVE_UNPROVABLE_VERBS = new Set([
  "cp",
  "mv",
  "install",
  "tee",
  "truncate",
  "ln",
  "unlink",
  "shred",
  "rmdir",
  "patch",
  "chmod",
  "chown",
  "touch",
  "mkdir",
  "chgrp",
  "setfacl",
  "chattr",
  "mkfifo",
  "mknod",
])

// Positional-operand shape heuristics (BLOCKER-2 fix): the mode/owner/attr
// slot is consumed ONLY when the token is shaped like one — a protected
// path in slot 0 (`chmod -x nix-config/secrets/a.yaml`, where the tokenless
// -x mode left the FILE in the first non-flag slot at round 10) is scanned.
// A mode/owner/attr never contains "/" or "."; a path operand almost always
// does (bare single-segment relatives fall to direction 24 in the next
// slot or are malformed commands — R9-parity outcomes verified in tests).
const CHMOD_MODE_RE = /^(?:[0-7]{3,4}|[ugoa]*[-+=][ugoarwxstX,+-=]*)$/
const OWNER_LIKE_RE = /^[A-Za-z0-9_.][-A-Za-z0-9_.]*(?::[A-Za-z0-9_.][-A-Za-z0-9_.]*)?$/
const CHATTR_ATTR_RE = /^[+-=][a-zA-Z]+$/

// MAJOR-1 seed ruling (mv of a PARENT directory containing protected
// trees): `mv nix-config nix-config.bak` (relative) already asks via
// direction 24; ABSOLUTE displacement of a tree that CONTAINS protected
// material (`mv /home/jacob/git/homelab/nix-config /tmp/x`,
// `mv /home/jacob/.config/opencode …`, `mv /home/jacob …`) asks when the
// path is a segment-prefix ancestor of a known protected root, or ends in
// the `nix-config` segment (repo secrets root at any checkout location).
// Deeper unknown-depth ancestors (arbitrary umbrellas) stay a documented
// bound — a static matcher cannot map arbitrary prefixes to "contains
// protected trees" without filesystem access (the rm lane gates checkout
// roots separately). Registered direction 27.
const PROTECTED_TREE_ROOTS = [
  "/home/jacob/.config/opencode",
  "/home/jacob/.config/sops",
  "/home/jacob/.config/sops-nix",
  "/home/jacob/git/homelab/nix-config",
  "/home/jacob/.t3",
]
function isProtectedTreeAncestor(p) {
  if (!p.startsWith("/") || p === "/") return false
  for (const r of PROTECTED_TREE_ROOTS) {
    if (r === p || r.startsWith(`${p}/`)) return true
  }
  const segs = p.split("/")
  return segs[segs.length - 1] === "nix-config"
}

// ROUND 15 (FINDING-R15B): the SHARED executor-family pair scan — any
// `--option <setting> <value>` token pair whose <setting> is one of the
// FIVE program-naming nix.conf settings (NIX_CONF_EXECUTOR_SETTINGS).
// Purely TOKEN-based, therefore verb-agnostic: protectedPathWriteCheck
// runs it FIRST for EVERY verb — tabled, spec-less, or unknown. The
// classic bins (nix-store, nix-env, nix-shell, nix-instantiate) accept
// the identical nix.conf pass-through, `nix-store --realise` is nix's own
// documented BUILD verb, and the daemon executes pre/post-build-hook AS
// ROOT for trusted-users callers. A family gate anchored on two verbs was
// not a family gate (the round-14 lesson, one dispatch level down: the
// FOURTH narrow-surface occurrence). An unknown/synthetic verb carrying
// the pair asks fail-safe too — the capability is the token pair, not the
// verb name (structural test pinned). The `=` forms are rejected by real
// nix but gated anyway (fail-safe).
function executorGate(tokens) {
  for (let k = 1; k < tokens.length; k++) {
    if (tokens[k] === "--option" && NIX_CONF_EXECUTOR_SETTINGS.has(tokens[k + 1])) return "nix-build-hook"
    if (/^--option=/.test(tokens[k])) {
      // ROUND 15 extension of the prototype (disclosed): split at the FIRST
      // inner `=` so the fully-joined dead spelling `--option=<setting>=<v>`
      // gates too — real nix rejects every `=` form, so this is fail-safe
      // only; twin-spelling consistency (separated vs `=` is the BLOCKER-1
      // class). Benign `--option=substituters=https://…` stays fluid: the
      // split NAME is not an executor setting.
      const rest = tokens[k].slice(9)
      const eq2 = rest.indexOf("=")
      const name = eq2 >= 0 ? rest.slice(0, eq2) : rest
      if (NIX_CONF_EXECUTOR_SETTINGS.has(name)) return "nix-build-hook"
    }
  }
  return null
}

// ROUND 15 (root-route sweep closure, duty 3): the EXECUTOR-FAMILY
// `--option <setting> <value>` pair — the ROOT class — is scanned inside
// quoted `-c` command-string payloads of the shell interpreters and the
// nix command-carrying verbs. Before this scan `bash -c 'nix-store
// --realise <drv> --option post-build-hook <s>'` — the FINDING-R15B
// root route wrapped one string level down — stayed ALLOW: the
// executor-STRING-payload residual's same-user bounding argument (§3)
// is falsified by the root class, and the standing rule is explicit —
// elevated-privilege capabilities are NEVER residual-material. SCOPE IS
// DELIBERATELY PAIR-ONLY: the broader residual stays EXACTLY as conceded
// (owner-accepted parse-bound class) — deny words inside payloads
// (`bash -c 'sudo -i'`, the claims C5a pin: password-gated, NOT a root
// route), gated words (`bash -c 'git push'`, `nix develop --command
// deploy augustus` — both pre-existing pins), expansions, prose, write
// payloads and `bash script-file` contents all remain fluid/residual.
// Zero fluidity-pin movement measured.
function commandStringPayloadScan(cmd, tokens) {
  let payloadFlagRe = null
  if (SHELL_PRECOMMANDS.has(cmd)) payloadFlagRe = /^-[a-zA-Z]*c$/
  else if (cmd === "nix-shell") payloadFlagRe = /^(?:--command|-[a-zA-Z]*c)$/
  else if (cmd === "nix" && (tokens.includes("develop") || tokens.includes("shell"))) {
    payloadFlagRe = /^(?:--command|-[a-zA-Z]*c)$/
  }
  if (payloadFlagRe === null) return null
  for (let i = 1; i < tokens.length; i++) {
    if (!payloadFlagRe.test(tokens[i])) continue
    const payload = tokens[i + 1]
    if (payload === undefined || payload.startsWith("-")) continue
    // pair scan on the payload's token surface (quote-stripped by the
    // outer tokenizer): fires wherever the pair sits in the payload
    const pn = normalizeRich(payload)
    const eb = executorGate(pn.tokens)
    if (eb !== null) return { kind: "ask", name: eb }
    const pair2 = executorGate(pn.rawTokens)
    if (pair2 !== null) return { kind: "ask", name: pair2 }
    // ROUND 16 (FINDING-R16A): the root-class FILE rule reaches into the
    // payload too — a nix.conf path written by a write-canon verb or a
    // write redirect INSIDE the string asks, so the wrapped planting form
    // (`bash -c 'cp /tmp/e ~/.config/nix/nix.conf && nix build'`) closes at
    // the file level exactly as the reviewer prescribed. The BROADER
    // payload residual is untouched: bashrc/gitconfig/systemd-user/read
    // payloads stay allow (same-user class; pinned).
    const pt = pn.tokens
    let confWrite = (pn.redirectTargets ?? []).some((tg) => isNixConfPath(tg.v))
    if (!confWrite) {
      for (let j = 0; j < pt.length; j++) {
        // write-redirect operator immediately followed by the conf path
        if (/^(?:\d*>>?|&>>?|>&)$/.test(pt[j]) && pt[j + 1] !== undefined && isNixConfPath(pt[j + 1])) {
          confWrite = true
          break
        }
      }
    }
    if (!confWrite && pt.some((t) => isNixConfPath(t)) && pt.some((t) => VERB_VALUE_FLAGS[t] !== undefined)) {
      confWrite = true // write-canon verb + conf path anywhere in the payload (fail-safe)
    }
    if (confWrite) return { kind: "ask", name: "nix-conf-write" }
    return null // first command-string only; later args are $0/$1… positional
  }
  return null
}

function protectedPathWriteCheck(cmd, n, cwd, vars) {
  const tokens = n.tokens
  const ops = n.ops
  const spec = VERB_VALUE_FLAGS[cmd]
  const isDd = cmd === "dd"
  const isSed = cmd === "sed"
  // EXECUTOR-FAMILY GATE (ROUND 13 twin → ROUND 14 five-name set →
  // ROUND 15 PLACEMENT FIX, FINDING-R15B): runs FIRST, UNCONDITIONALLY,
  // for EVERY verb. An `--option <setting> <value>` pair naming one of the
  // FIVE program-naming nix.conf settings (NIX_CONF_EXECUTOR_SETTINGS)
  // makes the nix daemon execute that program AS ROOT for trusted-users
  // callers — the first root-escalation class (§3 THREAT-MODEL NOTE;
  // standing rule: root capabilities are NEVER residual-material). Rounds
  // 13/14 placed the gate BELOW the `spec === undefined` early return and
  // conditioned it on `spec.nixBuildOnly || nix-build`, so the spec-less
  // verbs — nix-store/nix-env/nix-shell/nix-instantiate — never reached
  // it, and `nix-store --realise <drv> --option post-build-hook <script>`
  // (nix's own documented BUILD verb, the classic twin of `nix build`)
  // EXECUTED THE HOOK AS uid 0 — reviewer-verified with real nix 2.34.9
  // (the hook read /etc/shadow — 1442 bytes, unreadable as jacob — and
  // wrote into root's 0700 home). Under the captured v2.4.1 T3 full-access
  // shape the entire three-step chain (write deriv → nix eval drvPath →
  // nix-store --realise --option hook) was plugin-allowed with ZERO
  // prompts, while the round-13 docs called it a "theoretically" owner-
  // maintenance residual — a live root route sat behind the word
  // "theoretically". Placing the gate first and unconditionally also means
  // NO FUTURE VERB_VALUE_FLAGS entry for any nix client bin can re-bypass
  // it (the FOURTH narrow-surface lesson: a family gate must be anchored
  // on every verb its capability is reachable through — structural test
  // pinned: unknown/synthetic verbs must reach the gate too). Benign
  // --option settings (sandbox, substituters, store, run-diff-hook,
  // near-miss names like build-hookx…) stay fluid — 0/17 over-ask pinned.
  const eb = executorGate(tokens)
  if (eb !== null) return eb
  // sed: only the in-place forms write (-i, -i.bak, --in-place[=…], clusters)
  if (isSed && !tokens.some((t) => /^-[a-zA-Z]*i/.test(t) || /^--in-place(?:$|=)/.test(t))) return null
  if (!isDd && spec === undefined) return null
  // (ROUNDS 13/14 kept the `--option` executor twin gate HERE, conditioned
  // on `spec.nixBuildOnly || cmd === "nix-build"` — the placement
  // FINDING-R15B falsified: see the unconditional gate at the top of this
  // function. Full history: round 13 twin closure of --build-hook /
  // NIX_BUILD_HOOK / NIX_CONFIG (checklist item 8), round 14 five-name
  // NIX_CONF_EXECUTOR_SETTINGS set (FINDING-R14A), both preserved in
  // executorGate()'s header and docs/permission-gates.md §3 direction 32.)
  // cd-tracking resolution (round 9 B1(b), KEPT GUARDED round 10): on the
  // deployed v2.4.1 runtime the cd resource never arrives (channel split
  // above), so cwd is undefined and direction 24 enforces; where a cd
  // DOES arrive (`builtin cd` spelling, the vendored harness, any future
  // runtime that passes cd/cwd through) the resolution proves the target
  // and avoids the direction-24 over-ask.
  const resolve = (t) => (cwd === undefined ? t : joinPaths(cwd, t))
  const relativeVerbs = RELATIVE_UNPROVABLE_VERBS.has(cmd) || isDd || isSed
  const flagRelative = spec?.flagRelative === true
  // The shared PATH-slot pipeline (positional operands AND w-kind flag
  // values): expansion lane → cd resolution → protected match → direction
  // 24 → mv ancestor displacement. Returns the ask-name or null.
  const checkPath = (t, allowRelative) => {
    if (t === "" || t === "-") return null
    // EXPANSION lane (round 10, whole canon): an expansion in a path
    // argument is decision-carrying. A RESOLVABLE $NAME is resolved through
    // the event's vars map (precise protected-path names result); anything
    // still expanding (unknown names, backticks, $(), ${…:-…}) asks.
    if (HAS_EXPANSION_RE.test(t)) {
      let vr = t
      if (vars !== undefined) {
        vr = t.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, name) => (vars.has(name) ? vars.get(name) : m))
      }
      if (HAS_EXPANSION_RE.test(vr)) return "write-path-unprovable"
      t = vr
    }
    const resolved = resolve(t)
    const hit = pathArgProtectionName(resolved)
    if (hit !== null) return hit
    // DIRECTION 24: relative (or ~-leading) target with no provable cwd
    if (allowRelative && !resolved.startsWith("/")) return "write-path-relative"
    // MAJOR-1 seed ruling: mv displacement of a protected-tree ancestor
    if (spec?.mvAncestor === true && resolved.startsWith("/") && isProtectedTreeAncestor(resolved)) {
      return "protected-tree-move"
    }
    return null
  }

  // dd: only the of= destination writes; if= is a READ (residual); every
  // other dd operand is name=value NON-path (bs=, count=, status=, conv=…).
  if (isDd) {
    for (let i = 1; i < tokens.length; i++) {
      if (ops !== undefined && ops[i] === true) {
        i++
        continue
      }
      const t = tokens[i]
      if (!/^of=/.test(t)) continue
      const hit = checkPath(t.slice(3), true)
      if (hit !== null) return hit
    }
    return null
  }

  // nix: gate ONLY the build subcommand's -o/--out-link; every other
  // subcommand keeps its own lane (classifyNix). Unknown nix-level global
  // flags defer to classifyNix's nix-unknown-flag ask.
  let startIdx = 1
  if (spec.nixBuildOnly === true) {
    // cmd === "nix" (ROUND-12 FINDING-1 fix): locate the subcommand through
    // the nix-level global flags, w-scanning --store/--eval-store values in
    // EVERY position (they create a store tree at the path — reviewer-
    // verified; the lower-damage class is still gated: junk trees under a
    // protected surface, and a relative/URL store spec is unprovable).
    // Unknown GLOBAL flags defer to classifyNix's nix-unknown-flag ask
    // (pinned name, verified by test).
    // ROUND-13 CORRECTION (FINDING-R13B): this walk's contract includes
    // ARITY, not just presence — `--option` takes TWO arguments (real nix
    // 2.34.9: "flag '--option' requires 2 argument(s)"); consuming it as
    // one stopped the walk on the setting's VALUE, the subcommand was
    // never located, and the whole command fell through UNSCANNED (15/15
    // gated rows flipped to allow, incl. the deploy gate and a deny word).
    // NIX_GLOBAL_TWO_VALUE_OPTS is consumed ahead of the 1-arg set at all
    // THREE walk sites (outer pre-walk, flake inner walk, classifyNix);
    // the checked-in help-derived arity oracle pins the contract.
    let j = 1
    for (;;) {
      const t = tokens[j]
      if (t === undefined) return null
      if (!t.startsWith("-") || t === "-") break
      const eq = t.indexOf("=")
      const name = eq >= 0 ? t.slice(0, eq) : t
      if (name === "--store" || name === "--eval-store") {
        const v = eq >= 0 ? t.slice(eq + 1) : tokens[j + 1]
        if (v !== undefined) {
          const hit = checkPath(v, true)
          if (hit !== null) return hit
        }
        j += eq >= 0 ? 1 : 2
        continue
      }
      if (NIX_GLOBAL_TWO_VALUE_OPTS.has(name)) {
        j += eq >= 0 ? 2 : 3
        continue
      }
      if (NIX_GLOBAL_VALUE_OPTS.has(name)) {
        j += eq >= 0 ? 1 : 2
        continue
      }
      if (NIX_GLOBAL_BOOL_OPTS.has(name)) {
        j++
        continue
      }
      return null
    }
    const sub = tokens[j]
    if (sub === "build") {
      startIdx = j + 1
    } else if (sub === "flake") {
      // `nix flake lock/update --output-lock-file X` OVERWRITES X with
      // flake.lock JSON (reviewer-verified on opencode.json + a secrets
      // file) — the same walk; every other flake action keeps the fluid
      // classifyNix lane (flake check/metadata/init/… have no write-dest
      // flags).
      let k = j + 1
      for (;;) {
        const t = tokens[k]
        if (t === undefined) return null
        if (!t.startsWith("-") || t === "-") break
        const eq = t.indexOf("=")
        const name = eq >= 0 ? t.slice(0, eq) : t
        if (name === "--store" || name === "--eval-store") {
          const v = eq >= 0 ? t.slice(eq + 1) : tokens[k + 1]
          if (v !== undefined) {
            const hit = checkPath(v, true)
            if (hit !== null) return hit
          }
          k += eq >= 0 ? 1 : 2
          continue
        }
        if (NIX_GLOBAL_TWO_VALUE_OPTS.has(name)) {
          k += eq >= 0 ? 2 : 3
          continue
        }
        if (NIX_GLOBAL_VALUE_OPTS.has(name)) {
          k += eq >= 0 ? 1 : 2
          continue
        }
        if (NIX_GLOBAL_BOOL_OPTS.has(name)) {
          k++
          continue
        }
        return null
      }
      const action = tokens[k]
      if (action !== "lock" && action !== "update") return null
      startIdx = k + 1
    } else {
      return null
    }
  }

  // sed script-flag pre-pass: with ANY -e/-f spelling present, GNU sed takes
  // NO positional script — positional[0] is already a FILE operand.
  const sedScriptFlags = isSed &&
    tokens
      .slice(1)
      .some((t) => /^-[a-zA-Z]*[ef]/.test(t) || /^--(?:expression|script-file|file)(?:$|=)/.test(t))

  const shortSpec = spec.s ?? {}
  const shortBools = spec.sb ?? ""
  const longSpec = spec.l ?? {}
  const sdLong = spec.sdLong === true
  const posKind = spec.pos ?? "path"

  let pending = null // separated value kind awaiting consumption
  let noMoreFlags = false
  let positional = 0
  let deleteFlag = false
  const startPoints = [] // find: positionals before the first expression token
  let exprSeen = false

  for (let i = startIdx; i < tokens.length; i++) {
    // redirect operator tokens + their targets belong to the redirect lane
    // (classifyShell's containment/secrets checks) — skip both here
    if (ops !== undefined && ops[i] === true) {
      i++
      continue
    }
    const t = tokens[i]
    // separated value consumption (the flag was seen on the previous token)
    if (pending !== null) {
      const kind = pending
      pending = null
      if (kind === "w") {
        const hit = checkPath(t, relativeVerbs || flagRelative)
        if (hit !== null) return hit
      } else if (kind === "wv") {
        const hit = checkPath(t, relativeVerbs || flagRelative)
        if (hit !== null) return hit
        pending = "v" // find -fprintf FILE FORMAT: the format is next
      } else if (kind === "v2") {
        // ROUND 13: two-argument NON-path flag (nix --option name value,
        // --arg name expr, …): this token is arg1 (consumed), arm a
        // one-token skip for arg2 — consuming only ONE token here was
        // FINDING-R13B: the walk desynced, the subcommand was never
        // located, and the ENTIRE write/classify scan was skipped.
        pending = "v"
      }
      // "r"/"v"/"x": consumed, never treated as a path
      continue
    }
    if (t === "--" && !noMoreFlags) {
      noMoreFlags = true
      if (spec.findActions === true) exprSeen = true
      continue
    }
    if (spec.findActions === true && !exprSeen && (t.startsWith("-") || t === "(" || t === ")" || t === "!")) {
      exprSeen = true
    }
    if (!noMoreFlags && t.startsWith("-") && t !== "-") {
      if (t.startsWith("--")) {
        const eq = t.indexOf("=")
        const name = eq >= 0 ? t.slice(2, eq) : t.slice(2)
        let kind = longSpec[name]
        // ROUND 12: nix-level globals are legal AFTER the subcommand too —
        // resolve them through the merged lookup (--store/--eval-store are
        // w there as well)
        if (kind === undefined && spec.nixGlobals === true) kind = nixGlobalKind(name)
        if (kind === undefined) {
          // ROUND 12 (FINDING-1 root fix): read-positional verbs whose walk
          // FAILS CLOSED (nix build / nix flake lock|update / nix-build) ask
          // on ANY unlisted flag instead of letting its separated value fall
          // into an unscanned read slot — the table for these verbs is
          // exhaustive (checked-in --help-diff test) so the fail-closed ask
          // costs ~zero fluidity. Other verbs keep the raw-scan backstop.
          if (spec.failClosedFlags === true) return "nix-unknown-flag"
          // unknown long flag: raw protection-scan backstop (=-split inside)
          const hit = pathArgProtectionName(t)
          if (hit !== null) return hit
          continue
        }
        if (eq >= 0) {
          const v = t.slice(eq + 1)
          if (kind === "w" || kind === "wo") {
            const hit = checkPath(v, relativeVerbs || flagRelative)
            if (hit !== null) return hit
          }
          // ROUND 13: `=`-attached arg1 of a two-argument flag — arg2 is
          // the NEXT token (real nix rejects --option=…, but the fail-safe
          // consumption keeps the walk synchronized for any spelling)
          if (kind === "v2") pending = "v"
          continue // v/vo/x/r: attached value consumed inline
        }
        if (kind === "del") {
          deleteFlag = true
          continue
        }
        if (kind === "w" || kind === "r" || kind === "v" || kind === "x" || kind === "wv" || kind === "v2") {
          pending = kind
          continue
        }
        continue // vo/wo without = / boolean: no value // vo/wo without = / unknown-kind: boolean
      }
      // single-dash token: sdLong verbs (find/tree) accept multi-char
      // single-dash actions — try the long table first for those
      if (sdLong && t.length > 2) {
        const eq = t.indexOf("=")
        const name = eq >= 0 ? t.slice(1, eq) : t.slice(1)
        const kind = longSpec[name]
        if (kind !== undefined) {
          if (eq >= 0) {
            const v = t.slice(eq + 1)
            if (kind === "w" || kind === "wo") {
              const hit = checkPath(v, relativeVerbs || flagRelative)
              if (hit !== null) return hit
            }
            continue
          }
          if (kind === "del") {
            deleteFlag = true
            continue
          }
          if (kind === "w" || kind === "r" || kind === "v" || kind === "x" || kind === "wv") {
            pending = kind
            continue
          }
          continue
        }
        // not a known single-dash long action → fall through to cluster walk
      }
      // short cluster walk: bools skip, value chars consume the rest of the
      // cluster (attached) or the next token (separated); an UNKNOWN char
      // raw-scans the whole token (the slice(2) candidate inside
      // pathArgProtectionName covers its potential attached value) and
      // STOPS the walk — value arity is unknowable (fail-safe: the value
      // then falls through to the positional rule).
      let unknown = false
      for (let c = 1; c < t.length; c++) {
        const ch = t[c]
        const kind = shortSpec[ch]
        if (kind === undefined) {
          if (shortBools.includes(ch)) continue
          unknown = true
          break
        }
        const rest = t.slice(c + 1)
        if (kind === "vi") {
          // optional ATTACHED value only (sed -i[SUFFIX], mkdir -Z[CTX]):
          // rest-of-cluster is a "v"; NEVER consumes the next token
          // (`sed -i s/a/b/ f` keeps s/a/b/ as the script positional)
          break
        }
        if (rest !== "") {
          if (kind === "w") {
            const v = rest.startsWith("=") ? rest.slice(1) : rest // `-t=x` parity
            const hit = checkPath(v, relativeVerbs || flagRelative)
            if (hit !== null) return hit
          }
          // ROUND 13: v2 with attached arg1 — arg2 is still the NEXT token
          if (kind === "v2") pending = "v"
          // v/r/x attached: consumed inline
          break
        }
        // value char at cluster end → consumes the NEXT token
        pending = kind === "wo" ? "w" : kind
        break
      }
      if (unknown) {
        // ROUND 12: fail-closed verbs (nix lane) ask on unknown short flags;
        // everything else keeps the raw protection-scan backstop
        if (spec.failClosedFlags === true) return "nix-unknown-flag"
        const hit = pathArgProtectionName(t)
        if (hit !== null) return hit
      }
      continue
    }
    // ── positional operand ──
    if (posKind === "read") {
      if (spec.findActions === true && !exprSeen) {
        startPoints.push({ t, resolved: resolve(t), expansion: HAS_EXPANSION_RE.test(t) })
      }
      positional++
      continue
    }
    if (posKind === "first" && positional > 0) {
      positional++ // mknod NAME TYPE [MAJOR MINOR]: only NAME is a path
      continue
    }
    if (positional === 0) {
      if (posKind === "mode0" && CHMOD_MODE_RE.test(t) && !t.includes("/")) {
        positional++
        continue
      }
      if (posKind === "owner0" && OWNER_LIKE_RE.test(t) && !t.includes("/")) {
        positional++
        continue
      }
      if (posKind === "attr0" && CHATTR_ATTR_RE.test(t)) {
        positional++
        continue
      }
      if (posKind === "script0" && !sedScriptFlags) {
        // SCRIPT slot: protection-scanned for round-9 parity (a script
        // mentioning a protected path asks fail-safe), never relative-asked
        // and no expansion lane (a `$VAR` inside a script is script text).
        positional++
        const hit = pathArgProtectionName(resolve(t))
        if (hit !== null) return hit
        continue
      }
    }
    positional++
    const hit = checkPath(t, relativeVerbs)
    if (hit !== null) return hit
  }

  // find -delete containment (MAJOR-1 systematic sweep ruling): -delete
  // destroys every file the traversal reaches — mirror the rm lane's
  // discipline: every start point must be ABSOLUTE, inside the sanctioned
  // prefixes, and not a protected path or protected-tree ancestor
  // (`find /home/jacob/git/homelab -delete` walks INTO nix-config secrets;
  // a relative start has no provable cwd — direction-18 doctrine). A
  // -delete with NO start point defaults to the unknown cwd → ask.
  if (spec.findActions === true && deleteFlag) {
    if (startPoints.length === 0) return "find-delete"
    for (const sp of startPoints) {
      if (sp.expansion) return "find-delete"
      // protection match wins over the relative rule (precise name first,
      // direction-24 doctrine) — segment matching works on relatives too
      const prot = pathArgProtectionName(sp.resolved)
      if (prot !== null) return prot
      if (!sp.resolved.startsWith("/")) return "find-delete"
      if (isProtectedTreeAncestor(sp.resolved)) return "find-delete"
      // the sanctioned bases THEMSELVES always ask (rm-lane parity:
      // `find /tmp -delete` is the find twin of `rm -rf /tmp`)
      if (RM_ALLOWED_PREFIXES.includes(sp.resolved)) return "find-delete"
      if (!withinAllowedPrefixes(sp.resolved)) return "find-delete"
    }
  }
  return null
}

// Collect the WRITE-redirect targets of a normalized resource: the leading
// ones captured during normalization + any operator tokens among the
// arguments (with their following target token).
function collectWriteTargets(n) {
  const out = [...n.redirectTargets]
  for (let idx = 1; idx < n.tokens.length; idx++) {
    if (n.ops[idx] !== true) continue
    const op = parseRedirectOp(n.tokens[idx])
    if (op === null) continue
    if (op.consume === 2) {
      const target = n.tokens[idx + 1]
      if (op.write && target !== undefined) out.push({ v: target, exact: n.exacts[idx + 1] !== false })
      idx++
    }
  }
  return out
}

// ── executor assignments (round 4 B3): assignment VALUES are not inert ────
// git reads exec vectors from its environment: GIT_SSH_COMMAND='sudo -i'
// git fetch EXECUTES the payload on connect (reviewer-verified), likewise
// GIT_EXTERNAL_DIFF/PAGER/EDITOR/SEQUENCE_EDITOR/ASKPASS/EXEC_PATH/
// PROXY_COMMAND. Two rules:
//  1. NAME-based: known executor env names ask even for plain-scalar values.
//     Round 7 additions: BROWSER (git help/web--browse launches $BROWSER —
//     twin-audit G3), GIT_ALLOW_PROTOCOL / GIT_PROTOCOL_FROM_USER (re-enable
//     the `ext::` transport, which runs an arbitrary program — twin-audit
//     G2; the ext:: URL token itself is gated in the git branch), and
//     SSH_AUTH_SOCK (points ssh at an attacker-mediated agent socket —
//     every key operation and touch-gated signature flows through it;
//     reviewer r7-fresh F6i hard under-gate).
//  2. VALUE-based (the invariant): a value that is not a provably plain
//     scalar — whitespace (multi-word ⇒ a command line), $/`/\ (expansion or
//     escapes), or a leading ~ — makes the event unprovable → ask. Other
//     characters (| & ; < > ( ) { } * ? # …) are LITERAL inside bash
//     assignment values (no word-splitting/globbing/piping in assignment
//     context), so they stay plain.
// State-executor variable names (round 5 A5): ask even for PLAIN-SCALAR
// values — PATH=/tmp/evil is a plain scalar and lethal (command-name
// hijack, execution-proven by the reviewer). The runbook's "plain scalars
// stay fluid" claim is scoped by this list (B3 correction).
// ROUND-8 CANON FIX (B2): the suffix pattern required an UNDERSCORE
// (`(?:[A-Za-z0-9_]+_)?`), so MANPAGER missed while PAGER matched — a
// half-closed family, the exact round-7 sin. The suffix is now any
// alphanumeric prefix (MANPAGER, CODEEDITOR, …), the canon was swept ONCE
// against man environ + the preprocessor/pager/editor/ssh/build-tool
// families, and every ruling (gate / benign-with-reason / residual) is
// recorded in the runbook's ENV-CANON table — round 9 audits a CLOSED
// list. Execution-proven additions: MANPAGER (pty RAN), MANOPT (--pager
// route), RSYNC_RSH (RAN as the transport), NIX_SSHOPTS (ProxyCommand
// fired), LESSOPEN/LESSCLOSE (pipe-form RAN).
// ROUND-11 COMPLETENESS SWEEP (reviewer r11b battery, 98 names): the
// execution-route tail ruled GATE — the JVM build-tool OPTS family (the
// `*OPTS` suffix: MAVEN_OPTS/GRADLE_OPTS/ANT_OPTS/SBT_OPTS/SCALA_OPTS/
// LEIN_JVM_OPTS/JAVA_OPTS all feed the same JVM that reads the gated
// JAVA_TOOL_OPTIONS, so `-javaagent:` rides along), CLASSPATH (class
// resolution swap = code), PERL5DB (debugger code runs under -d),
// PYTHONUSERBASE (user site-packages swap — the PYTHONHOME twin),
// GNUPGHOME (gpg config root — photo-viewer exec + keyring swap; the HOME/
// XDG_CONFIG_HOME twin for gpg), BUNDLE_GEMFILE (a Gemfile is evaluated
// Ruby — the BASH_ENV twin), GOMODCACHE/CARGO_HOME (module/registry source
// swaps — the NODE_PATH/GEM_HOME family; distinguished from the residual
// shim-manager vars: those redirect the TOOL, these redirect the CODE the
// pinned tool loads), NIX_CONFIG (arbitrary nix.conf injection incl.
// build-hook — the NIX_BUILD_HOOK twin), NIX_PATH (<nixpkgs> resolution
// swap → nix eval runs arbitrary Nix from the redirected path),
// NIX_PROFILES (profile-target redirection), LD_ORIGIN_PATH ($ORIGIN
// resolution → dlopen from the redirected dir — the LD_LIBRARY_PATH
// family), SED ($SED picks the sed binary for autoconf/libtool build
// scripts — the CC build-tool family), RUSTDOCFLAGS (the RUSTFLAGS twin),
// SSH_ASKPASS_REQUIRE (=force triggers the AMBIENT — event-invisible —
// SSH_ASKPASS program; family closure). Benign/residual rulings for the
// other swept names are recorded in the runbook ENV-CANON table.
const EXECUTOR_ASSIGNMENT_RE =
  /^(?:PATH|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|LD_ORIGIN_PATH|BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|PYTHONSTARTUP|PYTHONHOME|PYTHONPATH|PYTHONUSERBASE|PERL5OPT|PERL5LIB|PERL5DB|RUBYOPT|RUBYLIB|TCLLIBPATH|MAKEFILES|GOFLAGS|GOMODCACHE|GCONV_PATH|TAR_OPTIONS|VIMINIT|EXINIT|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|GEM_HOME|GEM_PATH|YARN_RC_FILENAME|CMAKE_PROJECT_INCLUDE(?:_BEFORE)?|CTEST_PROJECT_INCLUDE|GNUPGHOME|BUNDLE_GEMFILE|CARGO_HOME|SED|SSH_ASKPASS_REQUIRE|SSH_ASKPASS|SSH_AUTH_SOCK|SSH_CONFIG|SSH_CONFIG_HOME|SUDO_ASKPASS|GPG_AGENT_INFO|OPENER|HOME|XDG_CONFIG_HOME|XDG_CONFIG_DIRS|CDPATH|PROMPT_COMMAND|SHELL|MANOPT|LESSOPEN|LESSCLOSE|JAVA_HOME|GOROOT|RSYNC_PATH|SVN_SSH|NIX_REMOTE|NIX_SSHOPTS|NIX_BUILD_HOOK|NIX_CONF_DIR|NIX_USER_CONF_FILES|NIX_CONFIG|NIX_PATH|NIX_PROFILES|GIT_TEMPLATE_DIR|GIT_(?:SSH_COMMAND|SSH|EXTERNAL_DIFF|PAGER|EDITOR|SEQUENCE_EDITOR|ASKPASS|EXEC_PATH|PROXY_COMMAND|ALLOW_PROTOCOL|PROTOCOL_FROM_USER|CONFIG[0-9A-Z_]*)|CC|CXX|LD|FC|PC|AR|AS|NM|RANLIB|STRIP|OBJCOPY|OBJDUMP|READELF|(?:[A-Za-z0-9_]+_)?(?:CC|CXX|LD|RUSTC|RUSTFLAGS|RUSTDOCFLAGS|LINKER|OPTS)|(?:[A-Za-z0-9_]+)?(?:EDITOR|PAGER|VISUAL|BROWSER|RSH)|(?:npm_config|NPM_CONFIG)[A-Za-z0-9_]*)$/
const UNPROVABLE_ASSIGNMENT_VALUE_RE = /[\s$`\\]|^~/

function classifyAssignments(assignments) {
  for (const a of assignments) {
    const eq = a.indexOf("=")
    if (eq <= 0) continue
    const name = a.slice(0, eq)
    const value = a.slice(eq + 1)
    if (EXECUTOR_ASSIGNMENT_RE.test(name)) return { kind: "ask", name: "executor-assignment" }
    if (UNPROVABLE_ASSIGNMENT_VALUE_RE.test(value)) return { kind: "ask", name: "unprovable-assignment" }
  }
  return null
}

// Bare NAME tokens (no '=') in declaration commands: `export PATH` marks an
// existing (invisible-to-us) value for export → same executor gate.
function classifyDeclarationNames(tokens) {
  for (const t of tokens) {
    if (EXECUTOR_ASSIGNMENT_RE.test(t)) return { kind: "ask", name: "executor-assignment" }
  }
  return null
}

// Classify a STRING payload that will be re-parsed as shell by its executor
// (eval, npx -c/--call, npm exec -c): deny/gated whole-word scan first, ASK
// on any expansion, else re-classify the literal payload as a command.
// Bounded recursion via depth.
function classifyStringPayload(text, vars, depth, prefix, cwd) {
  const t = norm(text)
  if (t === "") return null
  const d = DENY_WORD_RE.exec(t)
  if (d) return { kind: "deny", name: d[1] === "sudoedit" ? "sudo" : d[1] }
  if (GATED_WORD_RE.test(t)) return { kind: "ask", name: `${prefix}-gated` }
  if (HAS_EXPANSION_RE.test(t)) return { kind: "ask", name: `${prefix}-unprovable` }
  if (depth >= 3) return { kind: "ask", name: `${prefix}-depth` }
  return classifyShell(t, vars, depth + 1, cwd)
}

// ── nix (round 4 B1): ref-spelling bypass closed ───────────────────────────
// `nix run` executes flake APPS — `.#deploy` IS scripts/deploy.sh. The attr
// (fragment) decides, REGARDLESS of ref spelling (./#deploy, ../#deploy,
// subdir#deploy, path:.#deploy, path:/abs#deploy, git+file:///abs#deploy all
// reviewer-VERIFIED executing). Per the design invariant, any nix-level or
// run-level flag outside the known sets, and any non-remote ref shape
// (repo-local, path:, git+file:, bare registry word, unknown) → ask. Known
// REMOTE ref shapes (nixpkgs#, nixos/, github:, gitlab:, sourcehut:,
// git+https/ssh/git:, http(s):, tarball+, flake:) stay in the documented
// executor residual (their apps are not ours).
export const NIX_GLOBAL_VALUE_OPTS = new Set([
  "-f",
  "--file",
  "-I",
  "--include",
  "-E",
  "--expr",
  "--extra-experimental-features",
  "--experimental-features",
  "--access-tokens",
  "--option",
  "-j",
  "--max-jobs",
  "--cores",
  "--log-format",
  "--flake-registry",
  "--builders",
  "--build-hook",
  "--eval-system",
  "--store",
])
// ROUND-13: --option takes TWO values in real nix (`nix --option name value`,
// verified 2.34.9: "flag '--option' requires 2 argument(s)"). Consuming it
// as one desynchronises every global walk below and HIDES the subcommand.
export const NIX_GLOBAL_TWO_VALUE_OPTS = new Set(["--option"])
// ROUND 14 (FINDING-R14A): the COMPLETE set of nix.conf settings whose
// value NAMES A PROGRAM the nix daemon/build executes — swept against the
// real settings surface (nix 2.34.9 `nix show-config`, 125 settings;
// evidence: nix-settings-surface.txt in the run dir). The hook|plugin
// name-grep yields exactly these five plus `run-diff-hook` (a BOOLEAN
// toggle — show-config value `false` — that only enables the gated
// diff-hook) and the nix-shell-* shebang booleans (compat knobs, no
// program values). The NIX_CONFIG env twin gates all five by NAME (the
// executor-assignment regex fires regardless of value); this set makes
// the `--option` CLI twin family-complete. `builders` is NOT here: it
// names hosts, not programs, and is corporately gated by the
// fleet-destination cross-cut (`--option builders ssh-ng://augustus`
// asks — reviewer-verified). The remaining path/file-valued settings
// (secret-key-files, ssl-cert-file, flake-registry, substituters,
// sandbox-paths, trusted-public-keys, access-tokens) are store/trust
// POLICY or READS — registered residual per the R14 ruling (h).
// post-build-hook/pre-build-hook EXECUTE AS ROOT on this fleet (jacob is
// a nix trusted-user) — root is OUTSIDE the conceded same-user residual.
export const NIX_CONF_EXECUTOR_SETTINGS = new Set([
  "build-hook",
  "pre-build-hook",
  "post-build-hook",
  "diff-hook",
  "plugin-files",
])
export const NIX_GLOBAL_BOOL_OPTS = new Set([
  "--impure",
  "--debug",
  "--verbose",
  "-v",
  "--quiet",
  "-L",
  "--print-build-logs",
  "--show-trace",
  "--offline",
  "--no-net",
  "--keep-going",
  "-k",
  "--keep-failed",
  "-K",
  "--fallback",
  "--refresh",
  "--help",
  "--version",
])
const NIX_RUN_BOOL_OPTS = new Set([
  "--impure",
  "-L",
  "--print-build-logs",
  "--no-write-lock-file",
  "--recreate-lock-file",
  "--update-lock-file",
  "--commit-lock-file",
  "--use-registries",
  "--no-use-registries",
  "--refresh",
  "--derivation",
  "--debug",
  "--verbose",
  "-v",
  "--quiet",
  "--show-trace",
  "--offline",
  "--no-net",
  "--json",
  "--help",
])
const NIX_REMOTE_REF_RE =
  /^(?:nixpkgs(?:$|\/)|nixos(?:$|\/)|flake:|github:|gitlab:|sourcehut:|git\+(?:https|ssh|git):|https?:|tarball\+)/

// nix profile MUTATION verbs (round 8 N7 + round 9 B2): `install` is the
// deprecated alias, `add` the current documented form (nix 2.34+);
// rollback/wipe-history destroy restore points. Reads (list/history/diff)
// stay fluid.
const NIX_PROFILE_MUTATIONS = new Set(["install", "add", "remove", "upgrade", "rollback", "wipe-history"])

function classifyNix(tokens) {
  // --build-hook NAMES the executor program nix runs for remote builds
  // (round 8 B1: `nix build --build-hook /tmp/evil` was fluid) — ask
  // regardless of ref/host, separated or =attached.
  for (let k = 1; k < tokens.length; k++) {
    if (tokens[k] === "--build-hook" || tokens[k].startsWith("--build-hook=")) {
      return { kind: "ask", name: "nix-build-hook" }
    }
  }
  let i = 1
  // nix-level flags before the subcommand
  for (;;) {
    const t = tokens[i]
    if (t === undefined) return null
    if (!t.startsWith("-") || t === "-") break
    const eq = t.indexOf("=")
    const name = eq >= 0 ? t.slice(0, eq) : t
    if (NIX_GLOBAL_TWO_VALUE_OPTS.has(name)) {
      i += eq >= 0 ? 2 : 3
      continue
    }
    if (NIX_GLOBAL_VALUE_OPTS.has(name)) {
      i += eq >= 0 ? 1 : 2
      continue
    }
    if (NIX_GLOBAL_BOOL_OPTS.has(name)) {
      i++
      continue
    }
    return { kind: "ask", name: "nix-unknown-flag" }
  }
  if (tokens[i] !== "run") {
    // `nix profile <mutation>` persistently mutates the user profile
    // (round 8 N7 + round 9 B2: `install` is the DEPRECATED alias — `add`
    // is the current documented form in nix 2.34+, and rollback/
    // wipe-history destroy restore points; copy-paste from the nix docs
    // hit the ungated side at round 8). Reads (list/history/diff) fluid.
    // build/develop/shell/flake/eval/copy/store… remain fluid here
    // (develop -c: documented residual; fleet URLs are caught by the
    // cross-cut).
    if (tokens[i] === "profile") {
      // skip subcommand-level flags (`--profile <path>`, `--store …`) — the
      // verb may not be adjacent (round-9 probe O7: `nix profile --profile
      // /tmp/p add …` slipped the adjacency check). Fail-safe scan: ANY
      // non-flag token matching a mutation verb asks.
      for (let k = i + 1; k < tokens.length; k++) {
        if (tokens[k].startsWith("-")) continue
        if (NIX_PROFILE_MUTATIONS.has(tokens[k])) return { kind: "ask", name: "nix-profile-write" }
      }
      return null
    }
    return null
  }
  i++
  let ref
  for (;;) {
    const t = tokens[i]
    if (t === undefined) return null // bare `nix run` → usage error, nothing runs
    if (t === "--") {
      ref = tokens[i + 1]
      break
    }
    if (t.startsWith("-") && t !== "-") {
      if (NIX_RUN_BOOL_OPTS.has(t)) {
        i++
        continue
      }
      return { kind: "ask", name: "nix-unknown-flag" }
    }
    ref = t
    break
  }
  if (ref === undefined) return null
  const hash = ref.lastIndexOf("#")
  const frag = hash >= 0 ? ref.slice(hash + 1) : undefined
  const refPart = hash >= 0 ? ref.slice(0, hash) : ref
  if (frag !== undefined) {
    if (HAS_EXPANSION_RE.test(frag)) return { kind: "ask", name: "nix-run-unprovable-attr" }
    if (/^(?:deploy|remote-build)/.test(frag)) return { kind: "ask", name: "deploy" }
  } else if (HAS_EXPANSION_RE.test(refPart)) {
    return { kind: "ask", name: "nix-run-unprovable-attr" }
  }
  if (NIX_REMOTE_REF_RE.test(refPart)) {
    // documented executor residual — but the whole-word DENY scan still
    // applies (residual class rule, round 8): `nix run nixpkgs#sudo` names
    // a DENY program as the attr, and `nix run github:x -- sudo -i`
    // carries one in argv — deny ≥ residual, the fail-safe direction.
    const tail = [frag ?? "", ...tokens.slice(i + 1)].join(" ")
    const d = DENY_WORD_RE.exec(tail)
    if (d) return { kind: "deny", name: d[1] === "sudoedit" ? "sudo" : d[1] }
    return null
  }
  return { kind: "ask", name: "nix-run-local-ref" } // ./#, subdir#, path:, git+file:, bare word, unknown
}

// Package-runner SUBCOMMAND forms (round 4 B2): npm exec/x, yarn dlx/exec,
// pnpm dlx/exec/x, bun x — the payload after the subcommand is a command;
// re-classify it (string payloads after -c/--call go through the payload
// scan). The standalone runners (npx, corepack, bunx, pnpx) are absorbed as
// PRECOMMANDS instead (PRECOMMAND_SPECS), so their payload becomes the
// command word and rides the full pipeline.
const RUNNER_SUBCOMMANDS = new Map([
  ["npm", new Set(["exec", "x"])],
  ["yarn", new Set(["dlx", "exec"])],
  ["pnpm", new Set(["dlx", "exec", "x"])],
  ["bun", new Set(["x"])],
])
const RUNNER_VALUE_FLAGS = new Set(["-c", "--call", "-p", "--package", "-w", "--workspace"])

function classifyRunnerPayload(tokens, vars, depth, cwd) {
  let payload = tokens
  for (;;) {
    const t = payload[0]
    if (t === undefined) return null
    if (t === "--") {
      payload = payload.slice(1)
      continue
    }
    if (t.startsWith("-") && t !== "-") {
      const eq = t.indexOf("=")
      const name = eq >= 0 ? t.slice(0, eq) : t
      if (name === "-c" || name === "--call") {
        const str = eq >= 0 ? t.slice(eq + 1) : payload[1]
        if (str === undefined) return { kind: "ask", name: "runner-payload-unprovable" }
        return classifyStringPayload(str, vars, depth, "runner-payload", cwd)
      }
      if (RUNNER_VALUE_FLAGS.has(name)) {
        payload = payload.slice(eq >= 0 ? 1 : 2)
        continue
      }
      // unknown runner flag → value consumption ambiguous → fail closed
      // ROUND 17 (FINDING-R17D): returning here DISCARDED the payload, so
      // `npm exec --weird 'deploy augustus'` and
      // `npm exec --node-arg=-e sudo` rode a reserved verb through an
      // auto-allowed lane — the exact laundering group 2 is meant to stop.
      //
      // ROUND 17 revision (FINDING-R17D-2, found by the new POLICY 8/8 test):
      // the first version of this fix decided with DENY_WORD_RE /
      // GATED_WORD_RE, i.e. a HAND-MAINTAINED WORD LIST. Measured: both
      // `npm exec --weird 'home-manager switch'` and
      // `npm exec --weird 'npm publish'` still returned allow, because
      // `home-manager`, `hm`, `sd-switch` and `publish` are absent from
      // GATED_WORD_RE — so two RESERVED lanes (`host-rebuild`,
      // `package-publish`) rode the auto-allowed `runner-unknown-flag` lane.
      // The list is a heuristic for OTHER lanes; it is not allowed to be the
      // thing that decides whether a reservation binds. Classify the payload
      // with the MATCHER instead, under both readings of the unknown flag
      // (boolean, or consuming the next token), and keep the reserved
      // consequence. The word scan stays as a backstop for the attached-value
      // spelling (`--node-arg=-e sudo`), which is not a classifiable command.
      for (const candidate of [payload.slice(1), payload.slice(2)]) {
        if (candidate.length === 0) continue
        const inner = classifyShell(candidate.join(" "), vars, depth + 1, cwd)
        if (inner?.kind === "deny") return inner
        if (inner?.kind === "ask" && RESERVED_ASK_REASONS.has(inner.name)) {
          return { kind: "ask", name: "runner-payload-unprovable" }
        }
      }
      const rest = payload.join(" ")
      if (DENY_WORD_RE.test(rest) || GATED_WORD_RE.test(rest)) {
        return { kind: "ask", name: "runner-payload-unprovable" }
      }
      return { kind: "ask", name: "runner-unknown-flag" }
    }
    break
  }
  if (payload.length === 0) return null
  if (depth >= 3) return { kind: "ask", name: "runner-depth" }
  return classifyShell(payload.join(" "), vars, depth + 1, cwd)
}

// Known git SUBCOMMANDS whose dashed-builtin spelling (git-<name>) classifies
// exactly like the spaced form (round 7 BLOCKER 1). Dangerous forms of the
// gated verbs are caught by their classes FIRST (the rewrite feeds the normal
// git pipeline); this list only decides which dashed names may stay FLUID in
// their benign forms. Anything NOT here — transport/server plumbing
// (git-receive-pack, git-upload-pack, git-http-backend, git-daemon,
// git-shell), internal helpers (git-submodule--helper, git-remote-https),
// deep plumbing (git-fast-import, git-update-index, git-commit-tree), and
// third-party git-* tools (git-lfs, git-flow — not used in this repo) —
// asks fail-closed per the design invariant (`git-dashed-unknown`).
const KNOWN_GIT_SUBCOMMANDS = new Set([
  "add",
  "am",
  "apply",
  "archive",
  "bisect",
  "blame",
  "branch",
  "bugreport",
  "bundle",
  "cat-file",
  "cherry-pick",
  "citool",
  "clean",
  "clone",
  "column",
  "commit",
  "config",
  "count-objects",
  "describe",
  "diff",
  "difftool",
  "fetch",
  "filter-branch",
  "fmt-merge-msg",
  "for-each-ref",
  "format-patch",
  "fsck",
  "gc",
  "grep",
  "gui",
  "hash-object",
  "help",
  "init",
  "instaweb",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "maintenance",
  "merge",
  "merge-base",
  "mergetool",
  "mv",
  "notes",
  "pull",
  "push",
  "range-diff",
  "rebase",
  "reflog",
  "remote",
  "repack",
  "request-pull",
  "reset",
  "restore",
  "revert",
  "rm",
  "send-email",
  "shortlog",
  "show",
  "show-branch",
  "sparse-checkout",
  "stash",
  "status",
  "submodule",
  "switch",
  "symbolic-ref",
  "tag",
  "update-ref",
  "verify-commit",
  "verify-tag",
  "whatchanged",
  "worktree",
])

// Server/transport plumbing — ask under BOTH spellings (spaced: explicit
// gate; dashed: falls through to git-dashed-unknown). These serve the
// network transport or run as daemons; no agent workflow invokes them
// directly, and they are the twins of the gated publish lane (round 7
// twin-audit E1/E2). `git svn`/`git p4` stay in the reviewer-cleared
// executor residual (deliberately NOT here).
const GIT_SERVER_PLUMBING = new Set([
  "daemon",
  "http-backend",
  "receive-pack",
  "shell",
  "upload-archive",
  "upload-pack",
])

// Remote-touching git verbs (round 9 B1c): their URL/refspec argument
// positions are decision-carrying — an unprovable expansion there rides
// the `git fetch *` allowlist rule under T3 (`git fetch ssh://$H/x`).
const GIT_REMOTE_VERBS = new Set(["fetch", "pull", "clone", "ls-remote", "remote"])

// git branch classifier inputs: dashed builtins are rewritten to their spaced
// equivalent WITHOUT mutating n.tokens (the ops/exacts arrays must stay
// aligned for the redirect scan that runs after classifyCommand).
function gitDashedFallback(dashedGitSub) {
  if (dashedGitSub !== undefined && !KNOWN_GIT_SUBCOMMANDS.has(dashedGitSub)) {
    return { kind: "ask", name: "git-dashed-unknown" }
  }
  return null
}

// ── git push destination proof (OWNER DIRECTIVE 2026-12-14, verbatim: "In
//    general, pushes should be allowed, but only to non-default (non-main)
//    branches.") ─────────────────────────────────────────────────────────────
// The publish lane stays ASK BY DEFAULT. It resolves to fluid ONLY when the
// invocation PROVABLY pushes solely to non-default branch destinations:
//   allow: `git push origin feat-x`            (dst feat-x)
//          `git push origin HEAD:refs/heads/scratch` (dst scratch)
//          `git push https://… branch`
//   ask:   bare `git push` / `git push <remote>` (dst = push.default, which
//          the event cannot see → unprovable), `HEAD` alone (remote HEAD),
//          any dst main/master, deletions, force forms, --tags/--all/--
//          mirror/--follow-tags/--prune, `--`, expansions, and EVERY flag
//          this parser does not positively know (allowlist-and-ask-rest,
//          same discipline as `-c`: `--exec`, `--receive-pack`, `--signed`,
//          `--recurse-submodules`, … all fail closed).
// send-pack / http-push plumbing stays ask unconditionally (their ref
// arguments are the same lane, but the directive names `git push`; keep the
// plumbing pinned until an owner decision says otherwise).
// WHY the relaxed residue is safe: `main` is ruleset-protected server-side
// (required_signatures + PR-only landing), so a refspec-scoped branch push
// can neither land on main nor rewrite it; nothing else about the fleet or
// the repo is reachable through a non-default branch write.
const PUSH_DEFAULT_BRANCHES = new Set(["main", "master"])
// flags that cannot change WHICH ref is written on the remote. Value-taking
// -o/--push-option/--repo are consumed separately; anything else asks.
const PUSH_BENIGN_LONG = new Set([
  "--set-upstream",
  "--dry-run",
  "--quiet",
  "--verbose",
  "--progress",
  "--no-progress",
  "--porcelain",
  "--atomic",
  "--no-atomic",
  "--thin",
  "--no-thin",
  "--ipv4",
  "--ipv6",
])
const PUSH_BENIGN_SHORT = new Set(["u", "n", "q", "v"])
// destructive / ref-set-scoped: force forms, deletions, and the flag combos
// whose destination set is not branch-scoped (--all/--mirror/--tags/
// --follow-tags) or that can delete refs without a refspec (--prune).
const PUSH_ASK_LONG = new Set([
  "--force",
  "--force-with-lease",
  "--force-if-includes",
  "--delete",
  "--all",
  "--mirror",
  "--tags",
  "--follow-tags",
  "--prune",
])

// A destination token is a branch only in these shapes: `refs/heads/<name>`
// (full ref — the provable spelling) or a bare `<name>` (git maps a branch
// source to refs/heads/<name>). HEAD/@ (remote HEAD), other namespaces
// (refs/tags, refs/notes, …), revision/glob syntax, and empty dst are NOT
// provably a non-default branch.
function pushBranchName(raw) {
  if (raw === "") return false
  let name = raw
  if (name.startsWith("refs/heads/")) name = name.slice("refs/heads/".length)
  else if (name.startsWith("refs/")) return false // tags/, remotes/, notes/, …
  if (name === "" || name === "HEAD" || name === "@") return false
  // NAMESPACE-PREFIX DWIM (round-3 reviewer Finding 2, real-git-proven): git
  // resolves a bare dst with a namespace prefix to the REAL ref — `git push
  // <remote> heads/main` fast-forwarded refs/heads/main on a fixture remote
  // (as did `HEAD:heads/main`, `main:heads/main`, `feat:heads/main`). Such a
  // dst is NOT a provable plain branch → ask. Anchored on the DESTINATION
  // name so legitimate slash branches (feat/x, fix/a-b/c) stay fluid; the
  // `refs/heads/` prefix was already stripped above, so the canonical
  // spelling never trips this.
  if (/^(?:heads|tags|remotes|origin)\//.test(name)) return false
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) return false
  for (const ch of ["*", "?", "[", "\\", "~", "^", "@", "{", " "]) if (name.includes(ch)) return false
  // case-insensitive: a case variant of the default branch is a typo risk
  // (documented over-ask; the ruleset protects the exact name only)
  return !PUSH_DEFAULT_BRANCHES.has(name.toLowerCase())
}

function pushRefspecProvablyNonDefault(refspec) {
  if (HAS_EXPANSION_RE.test(refspec)) return false
  // `tag <name>` is a REFSPEC KEYWORD (git-push refspec syntax) — a tags-
  // scoped push, never branch-scoped-provable
  if (refspec === "tag") return false
  const colon = refspec.indexOf(":")
  if (colon >= 0) {
    // empty SRC = deletion (`:dst`), empty DST = inferred (`src:`) — neither
    // is provable, and deletions always ask (destructive)
    if (colon === 0) return false
    const dst = refspec.slice(colon + 1)
    if (dst === "") return false
    return pushBranchName(dst)
  }
  return pushBranchName(refspec)
}

// → null (provable non-default-branch push: fluid) | {kind:"ask",name:"git-push"}
function classifyPushArgs(args) {
  const ask = { kind: "ask", name: "git-push" }
  let remoteSeen = false
  let refspecs = 0
  for (let i = 0; i < args.length; i++) {
    const t = args[i]
    if (t === "--") return ask // post-`--` args are opaque to this parser
    if (t === "-") return ask
    if (t.startsWith("-")) {
      if (t.startsWith("--")) {
        const eq = t.indexOf("=")
        const name = eq >= 0 ? t.slice(0, eq) : t
        if (PUSH_ASK_LONG.has(name)) return ask
        if (name === "--push-option" || name === "--repo") {
          const value = eq >= 0 ? t.slice(eq + 1) : args[++i]
          if (value === undefined || HAS_EXPANSION_RE.test(value)) return ask
          continue
        }
        if (!PUSH_BENIGN_LONG.has(name) || eq >= 0) return ask
        continue
      }
      const cluster = t.slice(1)
      if (cluster === "") return ask
      if (cluster.startsWith("o")) {
        const value = cluster.length > 1 ? cluster.slice(1) : args[++i]
        if (value === undefined || HAS_EXPANSION_RE.test(value)) return ask
        continue
      }
      for (const ch of cluster) if (!PUSH_BENIGN_SHORT.has(ch)) return ask // -f/-d/… ask
      continue
    }
    if (HAS_EXPANSION_RE.test(t) || t.startsWith("+")) return ask // unprovable / forced refspec
    if (!remoteSeen) {
      remoteSeen = true // first positional is the REMOTE — not a destination
      continue
    }
    if (!pushRefspecProvablyNonDefault(t)) return ask
    refspecs++
  }
  // no refspec at all: the destination is push.default's business (invisible
  // to the event) → unprovable → ask
  return refspecs > 0 ? null : ask
}

// Is this ONE resource exactly a provable non-default-branch push? Used for
// the second sanctioned downgrade in gatePermissionEvent (below).
function pushDowngradeEligible(resource) {
  const n = normalizeRich(resource)
  if (n.tokens.length === 0 || n.broken || !n.understood) return false
  let cmd = n.tokens[0]
  let tokens = n.tokens
  if (/^git-.+/.test(cmd)) {
    if (cmd !== "git-push") return false // dashed twin; other names not this lane
    tokens = ["git", "push", ...n.tokens.slice(1)]
    cmd = "git"
  }
  if (cmd === "git") {
    const { rest, unknownFlag, unsafeConfig, execPath } = stripGitGlobalOptsTokens(tokens)
    if (unknownFlag || unsafeConfig || execPath) return false
    if (rest[0] !== "push") return false
    return classifyPushArgs(rest.slice(1)) === null
  }
  if (cmd === "agent-git" || cmd === "agent-git.sh") {
    const sub = n.tokens[1]
    if (sub === "push") return classifyPushArgs(n.tokens.slice(2)) === null
    // approve is fluid by directive 2026-12-14b — but only its narrow write
    // shape (one numeric PR, optional --body); mirror classifyCommand's rule.
    if (sub === "approve") {
      const args = n.tokens.slice(2)
      let sawPr = false
      for (let i = 0; i < args.length; i++) {
        const t = args[i]
        if (HAS_EXPANSION_RE.test(t) || t === "--") return false
        if (t === "--body") {
          // SEPARATED value: the loop-top expansion test only covered the
          // FLAG token — the consumed value must be tested too (round-2 fix:
          // `--body "$(sudo -i)"` arrived quoted as ONE token and resolved
          // fluid, executing the substitution when the allowed command ran).
          // Same discipline as --push-option/-o in classifyPushArgs.
          const value = args[++i]
          if (value === undefined || HAS_EXPANSION_RE.test(value)) return false
          continue
        }
        if (t.startsWith("--body=")) continue
        if (t.startsWith("-")) return false
        if (sawPr || !/^[0-9]+$/.test(t)) return false
        sawPr = true
      }
      return sawPr
    }
    return false
  }
  if (cmd === "gh") {
    const { rest, unknownFlag } = stripGhGlobalOptsTokens(tokens)
    if (unknownFlag) return false
    if (rest[0] !== "pr" || rest[1] !== "merge") return false
    return classifyGhPrMerge(rest.slice(2)) === null
  }
  return false
}

// ── gh pr merge (OWNER DIRECTIVE 2026-12-14b): FLUID only for the
//    zero-bypass merge-commit shape — `--merge` present, NO `--admin`, NO
//    `--squash`/`--rebase`. The GitHub ruleset is the real server-side gate
//    (required approval + checks + required_signatures); the card was
//    redundant for the path that cannot bypass it. Every other shape asks
//    (`gh-pr-write` — name continuity).
function classifyGhPrMerge(args) {
  const ask = { kind: "ask", name: "gh-pr-write" }
  let sawMerge = false
  for (let i = 0; i < args.length; i++) {
    const t = args[i]
    if (HAS_EXPANSION_RE.test(t)) return ask // a token could BE --admin
    if (t === "--") return ask // post-`--` forwarding is opaque
    if (!t.startsWith("-")) continue // PR number/URL/branch — target only
    const eq = t.indexOf("=")
    const name = eq >= 0 ? t.slice(0, eq) : t
    if (/^(?:--admin|-a)$/.test(name)) return ask // bypass — ALWAYS ask
    if (/^(?:--squash|-s)$/.test(name)) return ask
    if (/^(?:--rebase|-r)$/.test(name)) return ask
    if (name === "--merge" || name === "-m") {
      // `--merge=false` would leave the zero-bypass path — demand the bare flag
      if (eq >= 0) return ask
      sawMerge = true
      continue
    }
    if ((name === "--delete-branch" || name === "-d") && eq < 0) continue
    if (name === "-R" || name === "--repo") {
      // benign destination selector; the value must exist and be plain
      const value = eq >= 0 ? t.slice(eq + 1) : args[++i]
      if (value === undefined || value === "" || HAS_EXPANSION_RE.test(value)) return ask
      continue
    }
    return ask // --auto, --match-head-commit, --subject, --body, unknowns
  }
  return sawMerge ? null : ask
}

// Classify the COMMAND itself (no redirect-target generalization).
// `vars` (optional): assignment map harvested across the event's resources,
// used to resolve a bare `$NAME`/`${NAME}` command word.
export function classifyCommand(n, vars, depth, cwd) {
  let cmd = n.tokens[0]
  let understood = n.understood

  // $NAME command word resolvable from assignments seen in THIS event →
  // substitute (S=sudo + $S -i in one resource stream). The portable scanner
  // drops standalone assignment commands, so this fires only when the
  // assignment survived into a scanned resource.
  if (!understood) {
    const vm = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(n.rawCmd)
    if (vm && vars?.has(vm[1])) {
      const v = norm(vars.get(vm[1]))
      if (v !== "" && !/[$`{}]/.test(v)) {
        cmd = basenameOf(v)
        n.tokens[0] = cmd
        understood = true
      }
    }
  }

  if (n.broken || !understood) {
    // Belt-and-braces (round 2 finding 1 strategy b; round 3 seam 2 extends
    // `broken` here): the command word is unprovable → whole-word-scan the
    // decoded text PLUS any sanitized unsplicable payloads (round 4 B5a:
    // env -S GNU-escape forms — \_/\t/\c… replaced by separator spaces so a
    // hidden deny word is recovered and DENIES); failing that, ASK — never
    // allow.
    const text = n.scanExtra ? `${n.rawTokens.join(" ")} ${n.scanExtra}` : n.rawTokens.join(" ")
    const d = DENY_WORD_RE.exec(text)
    if (d) return { kind: "deny", name: d[1] === "sudoedit" ? "sudo" : d[1] }
    if (GATED_WORD_RE.test(text)) return { kind: "ask", name: "unprovable-command-gated-word" }
    return { kind: "ask", name: "unprovable-command" }
  }

  const denied = DENY_COMMANDS.get(cmd)
  if (denied) return { kind: "deny", name: denied }

  // assignment values are NOT inert (round 4 B3): executor env names and
  // non-plain-scalar values gate the whole event (GIT_SSH_COMMAND='sudo -i'
  // git fetch executes the payload on connect — reviewer-verified)
  const assignHit = classifyAssignments(n.assignments)
  if (assignHit !== null) return assignHit

  // Declaration commands (round 5 A4/RC2): `export FOO='sudo -i'` is a STATE
  // mutation, not an inert no-op. In the deployed v2.4.1 runtime these
  // statements are DROPPED before the hook (parse.ts `if (item.declaration)
  // continue` — bounded residual B1), but in any regime where the resource
  // IS visible (raw scanner output, v2.1.4 tree-sitter path, future
  // upstream fix) classify the declared assignments: executor names or
  // non-plain-scalar values → ask; bare executor NAMES (`export PATH`) too
  // (the value was set out of sight).
  if (cmd === "export" || cmd === "declare" || cmd === "typeset" || cmd === "readonly" || cmd === "local") {
    const args = n.tokens.slice(1).filter((t) => !t.startsWith("-"))
    const declAssignments = args.filter((t) => ASSIGNMENT_RE.test(t))
    const hit2 = classifyAssignments(declAssignments)
    if (hit2 !== null) return hit2
    const bareNames = args.filter((t) => !ASSIGNMENT_RE.test(t))
    const hit3 = classifyDeclarationNames(bareNames)
    if (hit3 !== null) return hit3
    return null
  }

  // `set -a` / `set -o allexport`: every subsequent assignment auto-exports
  // — the chain `set -a; GIT_SSH_COMMAND=…; git fetch` executes the payload
  // (reviewer-verified). The plain assignment statement itself is invisible
  // (B1 residual), but `set -a` arrives as its own resource → gate it.
  if (cmd === "set") {
    const args = n.tokens.slice(1)
    for (let k = 0; k < args.length; k++) {
      const t = args[k]
      if (t === "--allexport") return { kind: "ask", name: "allexport-set" }
      if (/^-[A-Za-z]*a[A-Za-z]*$/.test(t)) return { kind: "ask", name: "allexport-set" }
      // -o takes the next token as its value — also bundled in clusters
      // (`set -eo allexport`): a short cluster ENDING in o consumes args[k+1]
      if ((t === "-o" || /^-[A-Za-z]*o$/.test(t)) && args[k + 1] === "allexport") {
        return { kind: "ask", name: "allexport-set" }
      }
    }
    return null
  }

  // Shell-state command-name rebinding (round 5 A2):
  // `hash -p /tmp/evil/sudo git` rebinds a command name to an attacker path
  // (execution-proven); `enable -f x.so` dlopens arbitrary builtins.
  if (cmd === "hash") {
    if (n.tokens.slice(1).some((t) => /^-[A-Za-z]*p/.test(t))) return { kind: "ask", name: "hash-poison" }
    return null // hash -r/-l/-d/-t and bare hash are benign
  }
  if (cmd === "enable") {
    if (n.tokens.slice(1).some((t) => t === "-f" || /^-f.+/.test(t) || t === "--file")) {
      return { kind: "ask", name: "enable-load" }
    }
    return null
  }
  // source/. WITH a file argument runs the file's contents in the current
  // shell (reviewer DECISION, round 5 A2): gate it. Asymmetry documented:
  // `bash script.sh` stays in the executor-payload residual (B2) while
  // `source script.sh` asks — agents rarely need source; the honest
  // boundary is that NEITHER parses the file, but source is gated as the
  // cheaper half of the asymmetry the reviewer asked to gate.
  if ((cmd === "source" || cmd === ".") && n.tokens.length > 1) {
    return { kind: "ask", name: "source-script" }
  }

  // `trap '<payload>' SIG…` (round 6 BL3): the payload is deferred shell
  // code that WILL execute (EXIT/0 at shell exit, DEBUG PER COMMAND —
  // reviewer marker-verified). Identical payload shape to eval → identical
  // treatment: word-scan the payload, deny words DENY, else ask. Listing
  // (bare `trap`) and removal (`trap - SIG…`, `trap '' SIG…` — nothing runs)
  // stay fluid.
  if (cmd === "trap") {
    const args = n.tokens.slice(1)
    if (args.length === 0) return null
    // list/remove/disable forms run NOTHING (round 7 over-ask fix: -l lists
    // signal names, -p prints handlers, `trap -` removes, `trap ''` disables)
    if (args[0] === "-" || args[0] === "" || args[0] === "-l" || args[0] === "-p" || args[0] === "--help") return null
    const d = DENY_WORD_RE.exec(args.join(" "))
    if (d) return { kind: "deny", name: d[1] === "sudoedit" ? "sudo" : d[1] }
    return { kind: "ask", name: "trap-payload" }
  }

  if (cmd === "eval") {
    // The portable scanner SCANS eval (verified) — handle it here via the
    // string-payload classifier (deny/gated word scan, expansion → ask,
    // literal payload re-classified, bounded recursion).
    return classifyStringPayload(n.tokens.slice(1).join(" "), vars, depth, "eval-payload", cwd)
  }

  if (RUNNER_SUBCOMMANDS.get(cmd)?.has(n.tokens[1])) {
    // npm exec/x, yarn dlx/exec, pnpm dlx/exec/x, bun x — payload position is
    // a command (round 4 B2)
    return classifyRunnerPayload(n.tokens.slice(2), vars, depth, cwd)
  }

  // ROUND 15 (root-route sweep closure): TARGETED command-string payload
  // scan for the executor-family pair (the ROOT class) in the `-c`
  // payloads of the shell interpreters and the nix command-carrying
  // verbs. The broader interpreter string-payload residual stays
  // conceded EXACTLY as documented (see commandStringPayloadScan).
  const payloadHit = commandStringPayloadScan(cmd, n.tokens)
  if (payloadHit !== null) return payloadHit

  // FLEET-DESTINATION CROSS-CUT (round 8 B1): fleet reach is about the
  // DESTINATION, not the command word — any tool carrying a fleet remote
  // URL / remote-spec / systemd -H fleet host asks. Runs BEFORE the tool
  // branches (git/nix/systemctl/…); ssh/scp/rsync/sftp keep their own
  // pinned fleet names in their branches (URL shape checked there too).
  if (cmd !== "ssh" && cmd !== "scp" && cmd !== "rsync" && cmd !== "sftp") {
    if (fleetDestinationHit(cmd, n.tokens)) return { kind: "ask", name: "fleet-destination" }
  }

  // SECRETS / SELF-PROTECT WRITE CROSS-CUT (round 8 B3+B4): the write-verb
  // canon with a protected path argument asks (total secrets write
  // protection; the gate protects its own enforcement surface).
  const protectedHit = protectedPathWriteCheck(cmd, n, cwd, vars)
  if (protectedHit !== null) return { kind: "ask", name: protectedHit }

  // Write-canon verbs with EXEC flags (round 9 D3 — the exec-flag axis of
  // the write canon; round 11 family sweep): tar --to-command/
  // --checkpoint-action[=exec=…]/--use-compress-program/-I, zip
  // --unzip-command, sort --compress-program, install --strip-program and
  // tar --rmt-command/--rsh-command run a program per archive member, as
  // the (de)compressor, as the stripper, or as the remote transport → ask
  // regardless of paths (adversarial-construction class in the R10
  // battery; gated because cheap, and named in the runbook).
  if (cmd === "tar" || cmd === "zip" || cmd === "sort" || cmd === "install") {
    for (const t of n.tokens.slice(1)) {
      if (
        /^--(?:to-command|checkpoint-action|unzip-command|(?:use-)?compress-program|rmt-command|rsh-command|strip-program)(?:$|=)/
          .test(
            t,
          )
      ) {
        return { kind: "ask", name: "write-verb-exec-flag" }
      }
      // tar -I <program> is the short --use-compress-program (separated or
      // clustered); zip/sort/install have no short exec form.
      if (cmd === "tar" && /^-[a-zA-Z]*I/.test(t)) return { kind: "ask", name: "write-verb-exec-flag" }
    }
  }

  // `gh-*` dashed twins (round 8 G1): gh ships no dashed subcommands — a
  // gh-<name> word is an unknown/synthetic spelling of a gated tool family
  // → ask fail-closed (sibling of git-dashed-unknown; gh-dash & co are not
  // installed in this environment — registered over-ask if that changes).
  if (/^gh-.+/.test(cmd)) return { kind: "ask", name: "gh-dashed-unknown" }

  // DASHED GIT BUILTINS (round 7 BLOCKER 1): /…/libexec/git-core/git-push ≡
  // `git push` — the SAME program under the spelling that sits on disk (the
  // reviewer's chain: ls the store path → git-config --global core.hooksPath
  // → fluid git checkout runs the hook, ALL allowed pre-fix; and a REAL PUSH
  // via absolute git-push). Rewrite to the spaced form and run the full git
  // pipeline; a dashed name that is NOT a known subcommand asks fail-closed.
  // n.tokens is NOT mutated — ops/exacts stay aligned for the redirect scan.
  let dashedGitSub
  let gitTokens = n.tokens
  if (/^git-.+/.test(cmd)) {
    dashedGitSub = cmd.slice(4)
    gitTokens = ["git", dashedGitSub, ...n.tokens.slice(1)]
  }
  if (cmd === "git" || dashedGitSub !== undefined) {
    const { rest, unknownFlag, unsafeConfig, execPath } = stripGitGlobalOptsTokens(gitTokens)
    // --exec-path[=DIR] repoints git's external-subcommand search path →
    // arbitrary execution with ANY trailing verb (round 4 B4)
    if (execPath) return { kind: "ask", name: "git-exec-path" }
    if (unsafeConfig) return { kind: "ask", name: "git-unsafe-config" }
    if (unknownFlag) return { kind: "ask", name: "git-unknown-global-flag" }
    // verb-position expansion (round 3 seam 3a): `A=push; git $A` — the
    // scanner drops the assignment, so the subcommand is unprovable → ask.
    if (rest[0] !== undefined && HAS_EXPANSION_RE.test(rest[0])) {
      return { kind: "ask", name: "git-unprovable-subcommand" }
    }
    if (rest[0] === "config") {
      // persisted-alias SETUP: `git config alias.p 'push --force'`
      if (rest.slice(1).some((t) => /^alias\./i.test(t))) return { kind: "ask", name: "git-alias-config" }
      // ANY write form (no read flag) — round 3 seam 3c: G9/G10 wrote
      // include.path / core.fsmonitor straight through `git config --global`
      if (!rest.slice(1).some((t) => GIT_CONFIG_READ_FLAGS.has(t))) return { kind: "ask", name: "git-config-write" }
      return gitDashedFallback(dashedGitSub)
    }
    // Exec-capable flags ANYWHERE in the git command (round 5 A1, any verb):
    // --template plants executable hooks (git init/clone — reviewer-proven
    // post-checkout hook execution); --upload-pack/--receive-pack name a
    // program git EXECUTES for the transport; the filter-branch filters and
    // rebase --exec/-x and `bisect run` execute shell snippets per commit.
    // Long forms in separated, =attached and prefix variants (--template
    // also covers --template-dir-style unknowns, which fail closed anyway).
    for (const t of rest) {
      if (/^--(?:template|upload-pack|receive-pack|trailer-command)(?:$|=)/.test(t)) {
        return { kind: "ask", name: "git-exec-flag" }
      }
      if (/^--(?:tree|index|env|msg|parent|subdirectory|commit)-filter(?:$|=)/.test(t)) {
        return { kind: "ask", name: "git-exec-flag" }
      }
      // ext:: transport runs an arbitrary program (`git fetch 'ext::sh -c …'`)
      // — the URL itself names the executor (round 7 twin-spelling self-audit).
      if (/^ext::/i.test(t)) return { kind: "ask", name: "git-exec-flag" }
    }
    const sub = rest[0]
    // Server/transport plumbing: the network-facing twins of the gated
    // publish lane and the dashed-unknown set. The DASHED spellings
    // (git-receive-pack, git-daemon, …) already ask via git-dashed-unknown;
    // gate the SPACED spellings identically so the family closes in both
    // directions (round 7 twin-audit rows E1/E2 — `git daemon`,
    // `git receive-pack`). No daily-driver agent workflow invokes these.
    if (sub !== undefined && GIT_SERVER_PLUMBING.has(sub)) {
      return { kind: "ask", name: "git-server-plumbing" }
    }
    // internal plumbing that sh -c's a payload per submodule (round 7
    // BLOCKER 2, execution-proven: `submodule--helper foreach 'id -u'`
    // printed 1000) — ANY form gates; payload word-scanned like the gated
    // `submodule foreach` twin (deny words DENY, else ask); the dashed twin
    // (git-submodule--helper) arrives here via the BLOCKER-1 rewrite.
    if (sub !== undefined && sub.startsWith("submodule--helper")) {
      const payload = rest.slice(1).filter((t) => t !== "foreach" && t !== "--recursive" && t !== "--quiet")
      const d = DENY_WORD_RE.exec(payload.join(" "))
      if (d) return { kind: "deny", name: d[1] === "sudoedit" ? "sudo" : d[1] }
      return { kind: "ask", name: "git-submodule-helper" }
    }
    // REMOTE-TOUCHING VERBS with an unprovable expansion in ANY argument
    // (round 9 B1c fold-in): `git fetch ssh://$H/x`, `git pull origin $BR`,
    // `git remote set-url origin $URL` — the destination/refspec is
    // decision-carrying, and under T3 the git-fetch allowlist rule rides
    // these through. Extends the unprovable-expansion rule (seam 3a) from
    // the subcommand slot to the URL-position args of the remote verbs.
    if (
      sub !== undefined && GIT_REMOTE_VERBS.has(sub) &&
      rest.slice(1).some((t) => HAS_EXPANSION_RE.test(t))
    ) {
      return { kind: "ask", name: "git-unprovable-remote" }
    }
    if (sub === "clone" && rest.slice(1).some((t) => t === "-u" || /^-u.+/.test(t))) {
      return { kind: "ask", name: "git-exec-flag" } // clone -u = --upload-pack
    }
    if (sub === "rebase" && rest.slice(1).some((t) => t === "-x" || /^-x.+/.test(t) || /^--exec(?:$|=)/.test(t))) {
      // `git rebase` itself stays fluid (owner residual); `-x/--exec <cmd>`
      // runs a command per commit — that is execution, not rebasing.
      return { kind: "ask", name: "git-rebase-exec" }
    }
    if (sub === "bisect" && rest[1] === "run") return { kind: "ask", name: "git-bisect-run" }
    if (sub === "submodule" && rest[1] === "foreach") {
      // arbitrary shell per submodule (round 6 BL2, execution-proven with a
      // real submodule: `foreach --recursive marker.sh` RAN; `foreach
      // --recursive git push` would publish) — payload-cmd shape like
      // bisect run: word-scan the payload, deny words DENY, else ask.
      const payload = rest.slice(2).filter((t) => t !== "--recursive" && t !== "--quiet")
      const d = DENY_WORD_RE.exec(payload.join(" "))
      if (d) return { kind: "deny", name: d[1] === "sudoedit" ? "sudo" : d[1] }
      return { kind: "ask", name: "git-submodule-foreach" }
    }
    if (
      sub === "tag" && rest.slice(1).some((t) => /^--(?:force|delete)$/.test(t) || /^-[a-zA-Z]*[fd][a-zA-Z]*$/.test(t))
    ) {
      // round 6 M3 decision: tag -f (force-move a published ref) and -d
      // (delete) are history-mutating — same rationale as branch -f/-D.
      // Creation/annotation/listing/verification stay fluid; publishing tags
      // rides the git-push gate.
      return { kind: "ask", name: "git-tag-force-delete" }
    }
    // OWNER DIRECTIVE 2026-12-14: a push resolves to FLUID only when every
    // refspec's DESTINATION is a provably non-default branch; every other
    // shape keeps the `git-push` ask (class name unchanged).
    if (sub === "push") return classifyPushArgs(rest.slice(1))
    const joined = ["git", ...rest].join(" ")
    for (const c of SHELL_ASK_CLASSES) if (c.re.test(joined)) return { kind: "ask", name: c.name }
    return gitDashedFallback(dashedGitSub)
  }

  if (cmd === "agent-git" || cmd === "agent-git.sh") {
    // basename matching covers scripts/agent-git.sh, ./scripts/…, the devshell
    // store path /nix/store/…/agent-git.sh, and sh/bash script-file spellings
    // (Major 8). Unprovable subcommand → ask (seam 3a).
    const sub = n.tokens[1]
    if (sub !== undefined && HAS_EXPANSION_RE.test(sub)) return { kind: "ask", name: "agent-git-unprovable-subcommand" }
    // OWNER DIRECTIVE 2026-12-14b: `approve` is FLUID — separation of duties
    // is IDENTITY-level (write bot vs reviewer bot, separate SA/vault/PAT),
    // and doctrine still requires a delegated-review verdict first. `push`
    // keeps the refspec rule (2026-12-14): explicit non-default branch proves
    // fluid, bare/unprovable asks. `approve`'s own write shape is narrow
    // (`agent-git approve <pr> [--body <text>]`) — anything odd asks.
    if (sub === "approve") {
      const args = n.tokens.slice(2)
      let sawPr = false
      for (let i = 0; i < args.length; i++) {
        const t = args[i]
        if (HAS_EXPANSION_RE.test(t) || t === "--") return { kind: "ask", name: "agent-git-publish" }
        if (t === "--body") {
          // SEPARATED value — test the CONSUMED token, not just the flag
          // (round-2 fix: `--body "$(sudo -i)"` is ONE quoted token, so the
          // loop-top test never saw the substitution; approving it fluid ran
          // the substitution when the allowed command executed).
          const value = args[++i]
          if (value === undefined || HAS_EXPANSION_RE.test(value)) {
            return { kind: "ask", name: "agent-git-publish" }
          }
          continue
        }
        if (t.startsWith("--body=")) continue
        if (t.startsWith("-")) return { kind: "ask", name: "agent-git-publish" }
        if (sawPr || !/^[0-9]+$/.test(t)) return { kind: "ask", name: "agent-git-publish" }
        sawPr = true
      }
      return sawPr ? null : { kind: "ask", name: "agent-git-publish" }
    }
    if (sub === "push") return classifyPushArgs(n.tokens.slice(2))
    // `agent-git pr create` is the bot-authenticated equivalent of `gh pr
    // create` (PR opened as rae-hill-bot); classify it as the same gh-pr-write
    // lane so it is not an unclassified auto-allow. (gh-pr-write is not a
    // reserved reason under the narrowed gate, so it stays auto-allowed like
    // gh pr create; expansions/odd shapes still get classified by the same
    // lane name.)
    if (sub === "pr") return { kind: "ask", name: "gh-pr-write" }
    return null
  }

  if (cmd === "gh") {
    const { rest, unknownFlag } = stripGhGlobalOptsTokens(n.tokens)
    if (unknownFlag) return { kind: "ask", name: "gh-unknown-global-flag" }
    if (rest[0] === "api") return { kind: "ask", name: "gh-api" }
    const sub = rest[0]
    if (sub === undefined) return null // bare `gh` prints help
    if (HAS_EXPANSION_RE.test(sub)) return { kind: "ask", name: "gh-unprovable-subcommand" }
    const reads = GH_READ_MAP.get(sub)
    if (reads === undefined) return { kind: "ask", name: "gh-unknown-subcommand" } // gh m, gh release, gh secret set, …
    if (reads === null) return null // search/status/browse/completion/help: read-only by shape
    const verb = rest[1]
    if (verb !== undefined && HAS_EXPANSION_RE.test(verb)) return { kind: "ask", name: "gh-unprovable-subcommand" }
    // OWNER DIRECTIVE 2026-12-14b: `gh pr merge` is FLUID only in the
    // zero-bypass merge-commit shape; every other shape keeps `gh-pr-write`.
    if (sub === "pr" && verb === "merge") return classifyGhPrMerge(rest.slice(2))
    if (verb === undefined || !reads.has(verb)) return { kind: "ask", name: sub === "pr" ? "gh-pr-write" : "gh-write" }
    return null
  }

  if (cmd === "ssh") {
    // -o exec/config-indirection options (rounds 6-7): ask REGARDLESS of
    // host — the execution is local, the fleet matcher never sees it.
    if (sshHasExecOption(n.tokens)) return { kind: "ask", name: "ssh-exec-option" }
    // -F <configfile>: the file can carry ProxyCommand & co — contents
    // unprovable → config indirection, ask (round 7 BLOCKER 3; separated,
    // attached -Ffile, and cluster forms). -I <pkcs11.so>: dlopen'd library.
    if (n.tokens.slice(1).some((t) => /^-[a-zA-Z]*F/.test(t))) return { kind: "ask", name: "ssh-config-file" }
    if (n.tokens.slice(1).some((t) => /^-[a-zA-Z]*I/.test(t))) return { kind: "ask", name: "ssh-pkcs11-lib" }
    // any unresolvable expansion → the host (or the remote command) is
    // unprovable → ask (seam 3a: `H=augustus; ssh $H`)
    if (n.tokens.slice(1).some((t) => HAS_EXPANSION_RE.test(t))) return { kind: "ask", name: "ssh-unprovable-host" }
    // DNS is case-insensitive → lowercase the whole command for host matching
    const joined = n.tokens.join(" ").toLowerCase()
    if (SSH_FLEET_RE.test(joined)) return { kind: "ask", name: "ssh-fleet" }
    return null
  }

  if (cmd === "scp" || cmd === "rsync") {
    // scp passes ssh's flags through (incl. -o ProxyCommand and -F config);
    // scp/sftp -S NAMES the transport program (round 7 BLOCKER 3,
    // execution-proven: fake ssh RAN); rsync's -e/--rsh/--rsync-path name
    // executor programs (round 6 M2 + round 7 attached/cluster fix: the old
    // /^-[a-zA-Z]*e[a-zA-Z]*$/ could NOT match '-e/tmp/evil' — slash outside
    // the class — contradicting the doc claim; the regex now matches
    // separated, ATTACHED (-e/path) and clustered (-ave, -ave/path) forms).
    if (sshHasExecOption(n.tokens)) return { kind: "ask", name: "ssh-exec-option" }
    if (cmd === "scp") {
      if (n.tokens.slice(1).some((t) => /^-[a-zA-Z]*S/.test(t))) return { kind: "ask", name: "scp-executor" }
      // round 11 (value-flag-table sweep): scp -D names the sftp_server_path
      // — the -S twin from the openssh usage line (`-D sftp_server_path`)
      if (n.tokens.slice(1).some((t) => /^-[a-zA-Z]*D/.test(t))) return { kind: "ask", name: "scp-executor" }
      if (n.tokens.slice(1).some((t) => /^-[a-zA-Z]*F/.test(t))) return { kind: "ask", name: "ssh-config-file" }
    }
    if (cmd === "rsync") {
      for (let k = 1; k < n.tokens.length; k++) {
        const t = n.tokens[k]
        if (t === "-e" || t === "--rsh" || t.startsWith("--rsh=") || /^--rsync-path(?:$|=)/.test(t)) {
          return { kind: "ask", name: "rsync-executor" }
        }
        if (/^-[a-zA-Z]*e/.test(t)) return { kind: "ask", name: "rsync-executor" } // -e, -ePATH attached, clusters (-ave…)
      }
    }
    // unprovable host in a remote spec ([user@]$HOST:/path)
    if (n.tokens.slice(1).some((t) => t.includes(":") && HAS_EXPANSION_RE.test(t))) {
      return { kind: "ask", name: cmd === "scp" ? "scp-unprovable-host" : "rsync-unprovable-host" }
    }
    // fleet hosts in [user@]host:path remote specs (bare or FQDN form)
    for (const t of n.tokens.slice(1)) {
      if (t.startsWith("-")) continue
      if (remoteSpecIsFleetHost(t) || urlTokenIsFleet(t)) {
        return { kind: "ask", name: cmd === "scp" ? "scp-fleet" : "rsync-fleet" }
      }
    }
    return null
  }

  if (cmd === "sftp") {
    // sftp: same ssh-option surface (-o exec/config options, -F config
    // file), -S names the transport program, and it connects to a fleet
    // host like ssh does ([user@]host[:path] connection specs).
    if (sshHasExecOption(n.tokens)) return { kind: "ask", name: "ssh-exec-option" }
    if (n.tokens.slice(1).some((t) => /^-[a-zA-Z]*S/.test(t))) return { kind: "ask", name: "sftp-executor" }
    if (n.tokens.slice(1).some((t) => /^-[a-zA-Z]*F/.test(t))) return { kind: "ask", name: "ssh-config-file" }
    if (n.tokens.slice(1).some((t) => HAS_EXPANSION_RE.test(t))) return { kind: "ask", name: "sftp-unprovable-host" }
    const joined = n.tokens.join(" ").toLowerCase()
    if (SSH_FLEET_RE.test(joined)) return { kind: "ask", name: "sftp-fleet" }
    return null
  }

  if (cmd === "sshfs") {
    // sshfs = fleet reach with a FUSE MOUNT (full read/write on the remote
    // FS — round 8 fleetreach probe found it fluid while ssh/scp asked).
    // Same ssh-option surface (-o exec/config options, -F config file) and
    // the fleet-host matcher over the whole command (args are host/spec +
    // mountpoint + options, so the joined scan is destination-accurate).
    if (sshHasExecOption(n.tokens)) return { kind: "ask", name: "ssh-exec-option" }
    if (n.tokens.slice(1).some((t) => /^-[a-zA-Z]*F/.test(t))) return { kind: "ask", name: "ssh-config-file" }
    if (n.tokens.slice(1).some((t) => HAS_EXPANSION_RE.test(t))) return { kind: "ask", name: "sshfs-unprovable-host" }
    const joined = n.tokens.join(" ").toLowerCase()
    if (SSH_FLEET_RE.test(joined)) return { kind: "ask", name: "sshfs-fleet" }
    return null
  }

  // ENFORCEMENT-PROCESS kill (round 8 B4 family): kill/pkill/killall
  // against the t3code server or opencode processes stops the runtime
  // HOSTING this gate — same family as systemctl mutations on t3code
  // (which already ask; reviewer's selfprot probe found pkill fluid).
  // An expanding target (`kill $(pgrep t3)`) is unprovable → ask. Other
  // kill targets stay fluid (ordinary process management).
  if (cmd === "kill" || cmd === "pkill" || cmd === "killall") {
    const args = n.tokens.slice(1)
    if (args.some((t) => HAS_EXPANSION_RE.test(t))) return { kind: "ask", name: "kill-unprovable-target" }
    if (/\b(?:t3code|opencode|t3)\b/i.test(args.join(" "))) return { kind: "ask", name: "enforcement-process" }
    return null
  }

  if (cmd === "nixos-rebuild" || cmd === "darwin-rebuild" || cmd === "home-manager") {
    // mode slot unprovable (`V=switch; nixos-rebuild $V`) → ask (seam 3a)
    if (n.tokens.slice(1).some((t) => HAS_EXPANSION_RE.test(t))) return { kind: "ask", name: "host-rebuild-unprovable" }
  }

  if (cmd === "systemctl") {
    if (n.tokens.slice(1).some((t) => HAS_EXPANSION_RE.test(t))) {
      return { kind: "ask", name: "systemctl-unprovable-unit" }
    }
    // SERVICE MUTATION (round 8 S5-S8): start/stop/restart/enable/disable/
    // mask/kill/… on ANY unit is a service-state mutation → ask (the
    // reviewer's r8-fresh doctrine rows; `systemctl restart nginx` was
    // outside every stated claim). Read verbs (status/list-*/show/cat/
    // is-active/…) stay fluid. The t3code name wins for its pinned class.
    if (n.tokens.slice(1).some((t) => SYSTEMCTL_MUTATE_VERBS.has(t))) {
      if (/\bt3code\b/.test(n.tokens.join(" ").toLowerCase())) return { kind: "ask", name: "t3code-service" }
      return { kind: "ask", name: "systemctl-mutation" }
    }
    return null
  }

  if (cmd === "nix") {
    return classifyNix(n.tokens)
  }

  if (cmd === "nix-env") {
    // nix-env mutates the user profile DIRECTLY (round 9 B2: `nix profile
    // install` was the only gated spelling while the whole nix-env lane —
    // with ZERO runbook occurrences at round 8 — was fluid; -iA is the
    // classic documented install form). Mutation flags ask; QUERY forms
    // (-q/-qa/--query/--list-generations, bare nix-env) stay fluid. Short
    // clusters caught by char class (i=install, e=erase/uninstall,
    // u=upgrade, r=rollback); long forms by name; an expanding argument is
    // unprovable → ask.
    if (n.tokens.slice(1).some((t) => HAS_EXPANSION_RE.test(t))) return { kind: "ask", name: "nix-env-unprovable" }
    for (const t of n.tokens.slice(1)) {
      if (
        /^--(?:install|uninstall|upgrade|erase|rollback|switch-profile|switch-generation|delete-generations|set|set-flag)(?:$|=)/
          .test(t)
      ) {
        return { kind: "ask", name: "nix-env-mutation" }
      }
      // short clusters: i=install, e=erase/uninstall, u=upgrade,
      // r=rollback, G=switch-generation, S=switch-profile (round 10
      // residual item 2: -G/-S were fluid while their long forms asked)
      if (/^-[a-zA-Z]*[ieurGS]/.test(t)) return { kind: "ask", name: "nix-env-mutation" }
    }
    return null
  }

  const joined = n.tokens.join(" ")
  for (const c of SHELL_ASK_CLASSES) if (c.re.test(joined)) return { kind: "ask", name: c.name }
  return null
}

// Classify ONE shell resource → { kind: "deny"|"ask", name } | null.
// rm is NOT classified here (classifyRm owns it — it can resolve to the
// sanctioned allow). On top of the command classification, an otherwise
// FLUID command carrying an uncontained write-redirect target asks
// (`redirect-target`, round 3 seam 1 generalization — gated classes already
// ask, deny already denies).
export function classifyShell(resource, vars, depth = 0, cwd) {
  const n = normalizeRich(resource)
  if (n.tokens.length === 0 && !n.broken) {
    // assignments/wrappers only — no command runs. But the assignment is
    // STATE: a zero-token resource setting an executor var (PATH=/tmp/evil
    // as its own statement, visible in raw-scanner regimes) is NOT inert
    // (round 5 A4 / RC2) — classify it.
    return classifyAssignments(n.assignments)
  }
  const hit = classifyCommand(n, vars, depth, cwd)
  if (hit !== null) return hit
  // ROUND 17 (FINDING-R17A): the rm surface reaches the protected roots too.
  // `rm` is owned by classifyRm for the sanctioned-allow decision, so
  // classifyCommand stays null for it — but classifyRm only ever tests
  // isSecretsPath, and it reports the STRING "unscoped", which the 2026-12-22
  // relaxation stopped escalating. Deleting the plugin, its config, the nix
  // conf or sops material therefore returned allow: the names the policy
  // reserves were unreachable on this surface, so the reservation bound
  // nothing here. Emit the RESERVED name when a path argument is a protected
  // root; every other rm still rides classifyRm's containment logic.
  if (n.tokens[0] === "rm") {
    for (const t of n.tokens.slice(1)) {
      if (t === "--" || (t.startsWith("-") && t !== "-")) continue
      const prot = pathArgProtectionName(t)
      if (prot !== null) return { kind: "ask", name: prot }
    }
  }
  for (const tg of collectWriteTargets(n)) {
    if (!redirectTargetContained(tg.v, tg.exact)) {
      // ROUND 17 (FINDING-R17B): same capability on the redirect surface —
      // `echo post-build-hook=… > ~/.config/nix/nix.conf` is the cheapest
      // spelling of the root class, and containment already refuses every
      // protected target by design. Keep the reserved name rather than
      // degrading it to the now-auto-allowed `redirect-target`.
      const prot = pathArgProtectionName(tg.v)
      return { kind: "ask", name: prot !== null ? prot : "redirect-target" }
    }
  }
  return null
}

// Pure decision function — unit-testable without the plugin host.
// Input: the hook event ({ action, resources, effect }). Output:
// { effect, message? } the hook should apply. Rules:
//   - DENY classes win over ANY incoming effect (absolute bans, never
//     downgraded, spelling-normalized);
//   - ASK classes / unscoped rm / unprovable command words / uncontained
//     redirect targets / webfetch / secrets-file edits escalate allow → ask
//     (an incoming ask is left untouched — already gated);
//   - SANCTIONED DOWNGRADE (the ONLY one, owner decision 2026-12-11b,
//     narrowed round 2 finding 3): a shell event resolves ask → allow ONLY
//     when EVERY resource in the event is a scoped rm. Any other resource —
//     gated OR merely ungated (chmod, curl, kill, …) — preserves the
//     incoming effect, so the downgrade can never launder a mixed chain;
//     an incoming deny is NEVER downgraded;
//   - never invent an effect for unmatched resources.
export function gatePermissionEvent(event) {
  const action = String(event?.action ?? "")
  const resources = Array.isArray(event?.resources) ? event.resources : []
  const current = event?.effect === "allow" || event?.effect === "ask" || event?.effect === "deny"
    ? event.effect
    : "ask"

  if (action === "shell") {
    // harvest assignments across resources for $NAME command-word resolution
    const vars = new Map()
    for (const resource of resources) {
      for (const a of normalizeRich(resource).assignments) {
        const eq = a.indexOf("=")
        if (eq > 0) vars.set(a.slice(0, eq), a.slice(eq + 1))
      }
    }
    // ROUND 9 B1(b) CD TRACKING: a `cd`/`pushd` earlier in the SAME event
    // changes the working directory later relative path arguments resolve
    // against (the shell tool tells agents to prefer `workdir` over cd, but
    // `cd X && cp f secrets/…` arrives as ordered resources — the cd was
    // present-but-UNUSED at round 8). Lexical resolution only; an
    // unresolvable cd (bare `cd`, `cd -`, `cd $X`, popd) resets the tracked
    // cwd to UNKNOWN — segment-robust matching still covers bare-relative
    // forms (belt-and-braces, per the reviewer prescription).
    const cwds = []
    let cwd
    for (const resource of resources) {
      cwds.push(cwd)
      const n = normalizeRich(resource)
      const head = n.tokens[0]
      if (head === "cd" || head === "pushd") {
        const arg = n.tokens[1]
        cwd = arg === undefined || arg === "-" || !n.understood || HAS_EXPANSION_RE.test(arg)
          ? undefined
          : joinPaths(cwd, arg)
      } else if (head === "popd") {
        cwd = undefined
      }
    }
    const hits = resources.map((resource, idx) => classifyShell(resource, vars, 0, cwds[idx]))
    for (const hit of hits) {
      if (hit?.kind === "deny") return { effect: "deny", message: `gated by homelab policy: ${hit.name}` }
    }
    // OWNER DIRECTIVE 2026-12-22: only a RESERVED reason escalates any more.
    // This must search for the first RESERVED ask, not merely the first ask —
    // otherwise a non-reserved classification earlier in the same event would
    // mask a reserved one later in it, which is exactly the laundering the two
    // downgrades below are written to prevent.
    const askHit = hits.find((h) => h?.kind === "ask" && RESERVED_ASK_REASONS.has(h.name))
    if (askHit !== undefined) {
      if (current === "allow") return reservedAsk(askHit.name)
      return { effect: current }
    }
    const rms = resources.map((resource) => classifyRm(resource))
    // Unscoped `rm` escalated to ask until the 2026-12-22 directive. "rm" is
    // deliberately NOT in RESERVED_ASK_REASONS — it was the single largest source
    // of unread cards — so there is no escalation here any more. The scoped-rm
    // downgrade below is KEPT: it still matters for plain (non-T3) sessions,
    // where the HM config rules supply the incoming "ask" that it resolves.
    // Note this does not widen `rm` beyond the directive: an rm whose path
    // argument touches secrets, the plugin dir or nix.conf is classified by
    // classifyShell (which runs first, above) as secrets-write / self-protect /
    // nix-conf-write, all of which remain reserved.
    const allScopedRm = resources.length > 0 && rms.every((x) => x === "scoped")
    if (allScopedRm && current === "ask") {
      // the single sanctioned downgrade — EVERY resource a provably-scoped rm
      return { effect: "allow", message: "rm within sanctioned directories (homelab policy)" }
    }
    // SECOND SANCTIONED DOWNGRADE (owner directives 2026-12-14 / 2026-12-14b):
    // the publish lane resolves ask → allow ONLY for shapes whose target is
    // provably in-policy — a refspec-scoped push to a non-default branch, a
    // zero-bypass `gh pr merge --merge`, or the narrow `agent-git approve
    // <pr>` write. Same no-laundering discipline as the rm downgrade: EVERY
    // resource in the event must qualify, so a gated command can never ride a
    // qualifying push to an allow.
    const allPushPolicy = resources.length > 0 && resources.every((resource) => pushDowngradeEligible(resource))
    if (allPushPolicy && current === "ask") {
      return { effect: "allow", message: "publish lane within homelab policy (non-default branches only)" }
    }
    return { effect: current }
  }

  // webfetch escalated to ask until the 2026-12-22 directive ("user-initiated
  // network"). It is not in RESERVED_ASK_REASONS — it was routine research
  // friction — so it no longer escalates. Documented residual: webfetch is a
  // network egress path, and the DENY word scan does not apply to it because it
  // is not a shell resource.
  if ((action === "edit" || action === "write") && current === "allow") {
    for (const resource of resources) {
      if (isSecretsPath(resource)) {
        return reservedAsk("secrets-file")
      }
      // ROUND 16 (FINDING-R16A): the structured edit/write lane twin —
      // allowRepoEdit is `edit *` with only the secrets branch checking, so
      // an edit/write action on the daemon-forwarded nix user conf was
      // ambient- AND plugin-allowed while its cp twin (post-fix) asks.
      // Root class → CODE (unlike the plugin-dir self-tamper lane, which
      // stays a same-user doc-only bound — R16B ruling).
      if (isNixConfPath(resource)) {
        return reservedAsk("nix-conf-write")
      }
      // SELF-PROTECT ON THE EDIT/WRITE LANE (added with the 2026-12-22
      // directive; this was a PRE-EXISTING HOLE, not a regression from it).
      // The shell write-verb canon checked isSelfProtectPath, but this lane
      // checked only secrets and nix.conf — so under T3, where the injected
      // wildcard makes `current` "allow", the edit/write TOOL could create a
      // file in ~/.config/opencode/plugin/ with no gate at all. Measured before
      // the fix: "edit: new file in plugin dir" → allow, while its shell twin
      // `cp /tmp/zz.js ~/.config/opencode/plugin/zz.js` → ask (self-protect).
      // The store-immutality backstop covers the EXISTING symlinked files
      // (root-owned /nix/store targets cannot be overwritten in place) but NOT
      // a fresh sibling: opencode discovers every .js in that directory at
      // server start, and a second plugin's evaluate hook can set event.effect
      // back to "allow" after this one runs — removing every rule, the DENYs
      // included. Since self-protect is a reserved capability, it has to be
      // enforced on every lane that can write, not just the shell one.
      if (isSelfProtectPath(resource)) {
        return reservedAsk("self-protect")
      }
    }
  }

  return { effect: current }
}

// Plugin entry — promise API (plugin/module.ts Module schema: default export
// { id, setup }). The hook callback mutates event.effect/event.message in
// place (hooks.ts trigger() returns the same event object; evaluateInput
// reads event.effect AFTER the trigger).
export default {
  id: PLUGIN_ID,
  setup: async (ctx) => {
    await ctx.permission.hook("evaluate", (event) => {
      const gated = gatePermissionEvent(event)
      if (gated.effect !== event.effect) {
        event.effect = gated.effect
        if (gated.message) event.message = gated.message
      } else if (gated.message && !event.message) {
        event.message = gated.message
      }
    })
  },
}
