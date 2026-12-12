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
// are stripped, escaped newlines stay INSIDE one resource, and a pure
// assignment command (`S=sudo;` before `$S -i`) is DROPPED from resources —
// so cross-command variable values are not always observable (an unprovable
// command word like `$S` therefore fails closed to ASK, never allow).
// Note: config-level DENY short-circuits BEFORE the hook (denied() at :153,
// evaluateInput :162) — but under the T3 wildcard that path never fires
// (findLast picks the wildcard allow), which is exactly why the hook must
// re-enforce the absolute bans.
//
// NORMALIZATION (PR #20 reviews round 1 Blocker 1 + round 2 finding 1):
// classification runs on NORMALIZED shell words, never on raw text:
// - quote decoding: single (literal), double (bash backslash set), and
//   ANSI-C $'…' with EXACT bash semantics — \a\b\e\E\f\n\r\t\v\\, octal
//   \NNN (≤3 digits), \xHH (≤2 hex), \uHHHH, \UHHHHHHHH, \cX control chars,
//   backslash-newline continuation. An escape we cannot decode PROVABLY
//   exactly (unknown escape, NUL, invalid codepoint) marks the token
//   INEXACT — inexact tokens can never feed the rm downgrade and make a
//   command word "unprovable" (below).
// - unquoted backslash escapes (s\udo ≡ sudo; backslash-newline joins words:
//   su\<newline>do ≡ sudo) and quote splices (su"do" ≡ sudo).
// - leading VAR=value assignments skipped (and harvested for $VAR command-
//   word resolution + GIT_CONFIG_* alias-injection detection).
// - the FULL transparent-precommand family absorbed INCLUDING ITS FLAGS:
//   env (with -S/--split-string payload SPLICED and recursively normalized),
//   command (-p/-v), builtin, exec (-a NAME), busybox, nice (-n/±ADJ),
//   nohup, time, setsid, stdbuf (-i/-o/-e), timeout (-s/-k + duration arg),
//   ionice (-c/-n/-p), chrt/taskset (+ one bare arg), watch (-n), coproc —
//   and sh/bash/dash/zsh in script-FILE form (their `-c` string payload is
//   NOT parsed — documented residual).
// - leading redirect groups skipped (`> /dev/null sudo -i`, `2>/dev/null
//   sops` — detached targets consume the next token, attached/dup forms one).
// - the command word is basename-ed (/usr/bin/sudo ≡ sudo ≡ /tmp/evil/sudo).
// - ssh host matching is case-insensitive (DNS semantics); git/gh global
//   options are stripped token-wise (quote-aware) across their full
//   continuing-option sets; unknown leading global flags fail closed to ask.
//
// UNPROVABLE COMMAND WORDS (round 2 finding 1, strategy b — belt AND
// braces): if the command word is not fully understood (contains $, backtick
// or brace expansion, is inexact, came from an unbalanced-quote fallback, or
// a payload splice failed), the decoded token text is whole-word-scanned:
// a DENY-class binary name anywhere → DENY; a gated-class name → ASK;
// nothing recognized → ASK (never allow — we cannot prove what executes).
//
// EVAL: the portable scanner SCANS `eval '…'` (verified — not opaque), so
// the plugin handles it: whole-word DENY/gated scan over the payload, ASK on
// any payload expansion, else the literal payload is re-classified as a
// command (bounded recursion). `bash -c`/interpreter string payloads remain
// a documented owner-accepted residual (§3 of the runbook) — deliberately
// NOT word-scanned to avoid unoverridable false-positive denies on literal
// mentions.
//
// EFFECT AUTHORITY (owner decisions 2026-12-11b, hardened round 2 finding 3):
// the plugin ESCALATES (allow→ask, allow/ask→deny for absolute bans) and
// exercises exactly ONE sanctioned DOWNGRADE: a shell event resolves ask→
// allow when — and only when — EVERY resource in the event is a scoped rm.
// A scoped rm mixed with ANY other resource (gated or merely ungated, e.g.
// `rm /tmp/x && chmod …`) preserves the incoming effect — the downgrade can
// never launder ungated commands riding in the same aggregate event.
// `rm` is scoped when every path argument is PROVABLY contained in the
// sanctioned prefixes. Provable means: EXACTLY decoded (any inexact escape →
// fail closed), literal absolute path (no $, backtick, brace, or glob
// characters — unexpanded expansions are unprovable and fail closed),
// lexically normalized (./..// collapsed), strict descendant of the prefix
// (NEVER the prefix base itself; worktree umbrella prefixes additionally
// require depth ≥ 2 so the umbrella dir can't be wiped), no `.git` path
// segment, NOT a git checkout root (<path>/.git must not exist), redirect
// targets provably contained too (or /dev/null|stdout|stderr), and an lstat
// component-walk over the RAW path finds NO symlink component (intermediate
// symlinks are followed by the kernel — `rm prefix/link/f` deletes victim/f —
// and `..` after a symlink resolves against the TARGET's parent, so lexical
// normalization alone is unsound; for recursive forms or trailing-slash
// paths a symlinked final component is rejected too). ENOENT during the walk
// is tolerated (path doesn't exist yet — nothing to follow); any OTHER lstat
// error fails closed. Residual (documented honestly, runbook §3): a
// same-user process can swap in a symlink AFTER the check (TOCTOU) — that is
// outside the confused-agent threat model this gate defends.
//
// DENY CONTRACT (round 2: made TRUE, not rewritten): once a DENY class is
// detected on ANY resource of an event, the event returns deny over ANY
// incoming effect and no downgrade path can reach it (the deny scan runs
// first; the downgrade requires every resource to be a scoped rm). Detection
// covers every single-command spelling — quotes/escapes/ANSI-C, the full
// precommand family with flags, env -S splices, redirects, assignments,
// absolute paths, brace/default-expansion command words (whole-word scan) —
// proven by the review batteries. The one detection boundary is the
// owner-accepted executor string-payload residual (`bash -c`, interpreters,
// `xargs` — runbook §3), which applies to ALL classes equally; for DENY
// classes it is belt-covered where the payload is re-parsed shell text
// (`eval`).
//
// NO CWD IN THE EVENT (verified): the shell tool asserts with
// { action, resources, save, sessionID, agent, source } — no metadata/cwd
// (v2.1.4 tool/plugin/shell.ts :138-145; v2.4.1 passes metadata:P.metadata
// which shell never sets). Relative-path rm ("rm foo", "rm -rf .") therefore
// CANNOT be proven contained and always stays ASK.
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

// ── shell-word tokenizer (quote + backslash aware, EXACTNESS-tracked) ──────
// Rich tokens: { v: decoded value, exact: decoding provably matches bash }.
// exact=false marks: unknown ANSI-C escapes, decoded NUL, invalid \u/\U
// codepoints, a trailing lone backslash, or the crude unbalanced-quote
// fallback. Returns null on unbalanced quotes (callers fall back to crude).

// bash ANSI-C ($'…') escape decoding, exact semantics (bash manual
// "Quoting" → $'string': \a \b \e \E \f \n \r \t \v \\ \' \" \nnn octal
// (≤3 digits) \xHH (≤2 hex) \uHHHH \UHHHHHHHH \cX). Anything else is NOT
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
    const code = parseInt(oct, 8)
    if (code === 0) return { chars: "", next: k, exact: false } // NUL unrepresentable
    return { chars: String.fromCharCode(code), next: k, exact: true }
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
      return { chars: String.fromCharCode(code), next: k, exact: true }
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
  // versions → inexact (fail closed wherever exactness matters).
  return { chars: "\\" + c, next: j + 2, exact: false }
}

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

// ── precommand family (round 2 finding 1: absorbed WITH their flags) ───────
// valueFlags: options whose NEXT token is a value (also honored in =attached
// and short-attached forms). splitFlags: env -S/--split-string — the value
// is a command string, tokenized and SPLICED into the stream. bareArgs: how
// many leading non-flag arguments the precommand itself consumes (timeout's
// DURATION, chrt's priority, taskset's mask).
const PRECOMMAND_SPECS = new Map([
  ["env", {
    valueFlags: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
    splitFlags: new Set(["-S", "--split-string"]),
    assignments: true,
  }],
  ["command", {}],
  ["builtin", {}],
  ["exec", { valueFlags: new Set(["-a"]) }],
  ["busybox", {}],
  ["nice", { valueFlags: new Set(["-n"]) }],
  ["nohup", {}],
  ["time", {}],
  ["setsid", {}],
  ["stdbuf", { valueFlags: new Set(["-i", "-o", "-e"]) }],
  ["timeout", { valueFlags: new Set(["-s", "-k", "--signal", "--kill-after"]), bareArgs: 1 }],
  ["ionice", { valueFlags: new Set(["-c", "-n", "-p"]) }],
  ["chrt", { bareArgs: 1 }],
  ["taskset", { bareArgs: 1 }],
  ["watch", { valueFlags: new Set(["-n", "--interval"]) }],
  ["coproc", {}],
])
const SHELL_PRECOMMANDS = new Set(["sh", "bash", "dash", "zsh", "ksh"])
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

// Leading redirect groups (skipped while looking for the command word):
// returns how many tokens the redirect consumes — 0 if not a redirect, 1 for
// attached-target/dup forms (2>/dev/null, >&2, 2>&1), 2 for a detached
// operator whose target is the NEXT token (> /dev/null sudo -i).
function redirectSkipCount(t) {
  const m = /^\d*(<<-|<<<|<<|>>|<>|>&|<&|<|>)/.exec(t)
  if (!m) return 0
  const rest = t.slice(m[0].length)
  if (rest === "") return 2 // detached operator: target is the NEXT token
  return 1 // dup form (>&2, 2>&1, >&-) or attached target (>/dev/null)
}

const MAX_PAYLOAD_SPLICES = 4

// Normalize one command resource to { tokens, exacts, understood, rawTokens,
// rawCmd, assignments, tainted }. tokens[0] is the basename-ed command word;
// exacts[i] parallels tokens[i]; understood=false means the command word is
// NOT fully provable (expansion chars, inexact decode, crude fallback,
// failed splice) → callers must fail closed. assignments lists the skipped
// leading VAR=value tokens (raw, decoded).
export function normalizeRich(resource) {
  let rt = tokenizeRich(resource)
  const tainted = rt === null
  if (tainted) rt = crudeTokensRich(resource)
  const assignments = []
  let i = 0
  let splices = 0
  let spliceFailed = false
  outer: for (;;) {
    const t = rt[i]
    if (t === undefined) break
    const rs = redirectSkipCount(t.v)
    if (rs > 0) {
      i += rs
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
          const eq = f.v.indexOf("=")
          const name = eq >= 0 ? f.v.slice(0, eq) : f.v
          const isValueFlag = spec.valueFlags?.has(name)
          // short attached value form: -S'payload' / -n5 / -o0
          let shortAttached = null
          if (!isValueFlag && eq < 0 && spec.valueFlags) {
            for (const vf of spec.valueFlags) {
              if (vf.length === 2 && vf.startsWith("-") && f.v.startsWith(vf) && f.v.length > 2) {
                shortAttached = vf
                break
              }
            }
          }
          if (spec.splitFlags && (spec.splitFlags.has(name) || shortAttached !== null)) {
            let payload
            let consumed
            if (eq >= 0) {
              payload = f.v.slice(eq + 1)
              consumed = 1
            } else if (shortAttached !== null) {
              payload = f.v.slice(shortAttached.length)
              consumed = 1
            } else {
              payload = rt[i + 1]?.v
              consumed = 2
            }
            if (payload === undefined) {
              i += consumed
              break
            }
            const pt = tokenizeRich(payload)
            if (pt === null || splices >= MAX_PAYLOAD_SPLICES) {
              spliceFailed = true
              i += consumed
              break
            }
            splices++
            rt.splice(i, consumed, ...pt)
            continue // re-examine position i (payload may start with flags)
          }
          if (isValueFlag && eq < 0 && shortAttached === null) {
            i += 2 // separated value form
            continue
          }
          i++ // bool flag, =attached value, or short-attached value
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
  if (rest.length === 0) {
    return { tokens: [], exacts: [], understood: false, rawTokens, rawCmd: "", assignments, tainted }
  }
  const cmdTok = rest[0]
  const understood = !tainted &&
    !spliceFailed &&
    cmdTok.exact &&
    cmdTok.v.length > 0 &&
    !cmdTok.v.startsWith("-") &&
    !/[$`{}]/.test(cmdTok.v)
  return {
    tokens: [basenameOf(cmdTok.v), ...rest.slice(1).map((t) => t.v)],
    exacts: rest.map((t) => t.exact),
    understood,
    rawTokens,
    rawCmd: cmdTok.v,
    assignments,
    tainted,
  }
}

// Stable export used by tests + the reviewer's evidence scripts.
export function normalizeCommandTokens(resource) {
  return normalizeRich(resource).tokens
}

// ── git global-option stripping (Blocker 2 + round 2 finding 5: alias.*) ───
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
  "--exec-path=",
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
  "--exec-path",
])

// tokens[0] must be "git". Returns { rest, unknownFlag, aliasConfig }.
// aliasConfig: a -c key starting with "alias." (git alias laundering —
// `git -c alias.p=push p` executes a push), or --config-env (config
// injection from an unprovable env var).
export function stripGitGlobalOptsTokens(tokens) {
  let i = 1
  let aliasConfig = false
  while (i < tokens.length) {
    const t = tokens[i]
    if (t === "-" || !t.startsWith("-")) break
    const eq = t.indexOf("=")
    const name = eq >= 0 ? t.slice(0, eq) : t
    if (name === "-c" || name === "--config-env") {
      if (name === "--config-env") aliasConfig = true // unprovable env-injected config
      const value = eq >= 0 ? t.slice(eq + 1) : tokens[i + 1]
      if (value !== undefined && /^alias\./i.test(value.split("=")[0])) aliasConfig = true
      i += eq >= 0 ? 1 : 2
      continue
    }
    if ((t.startsWith("-c") || t.startsWith("-C")) && t.length > 2) {
      // short attached form: -calias.p=push / -cfoo=bar / -C/tmp (round 2 N2e)
      if (t.startsWith("-c")) {
        const key = t.slice(2).split("=")[0]
        if (/^alias\./i.test(key)) aliasConfig = true
      }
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
    return { rest: tokens.slice(i), unknownFlag: true, aliasConfig }
  }
  return { rest: tokens.slice(i), unknownFlag: false, aliasConfig }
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

// ── ASK classes ────────────────────────────────────────────────────────────
// Matched against the NORMALIZED, re-joined command string (quotes decoded,
// wrappers/assignments stripped, command basename-ed). Prefix forms cover all
// flag variants by construction (e.g. "git push" matches --force,
// --force-with-lease, -f, --delete alike).
export const SHELL_ASK_CLASSES = [
  // publish: branch pushes (all force variants explicitly included)
  { name: "git-push", re: /^git\s+push(?:\s|$)/ },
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
  { name: "host-rebuild", re: /^nixos-rebuild\s+(?:\S+\s+)*(?:switch|test|boot)(?:\s|$)|^darwin-rebuild(?:\s|$)/ },
  { name: "remote-build", re: /^remote-build-[\w.-]+(?:\s|$)/ },
  // the T3 service itself (a restart kills every live thread's server)
  { name: "t3code-service", re: /^systemctl\s.*\b(?:start|stop|restart)\b.*t3code/ },
]

// gh pr: prefix-gated MINUS read verbs (Major 7 — comment/reopen/ready/
// lock/unlock/… all POST to GitHub).
const GH_PR_READ_VERBS = new Set(["view", "list", "diff", "checks", "status"])

// ssh fleet hosts (bare names + plato-splunk.media/neko-bicolor.ts.net FQDNs
// both contain the host token; names mirror nix-config/constants.nix +
// service-registry.nix — update here if the fleet changes). Host matching is
// case-insensitive (DNS semantics).
const SSH_FLEET_RE = /\b(?:augustus|cicero|praeconinus|aedilis|mini|nixos)\b/

// ── rm: directory-scoped allowance (owner decision 2026-12-11b, hardened per
//    PR #20 review rounds 1+2) ───────────────────────────────────────────────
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

// Redirect targets that are harmless sinks (truncating them deletes nothing).
const RM_SINK_PATHS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"])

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

// One rm path argument (or redirect target): provably contained? exact=false
// (any inexact escape / crude fallback) → unprovable → false (round 2
// finding 2: ANSI-C misdecoding must never feed the downgrade).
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

// Classify an rm invocation (already-normalized tokens, tokens[0] === "rm"):
// "scoped" (provably contained → sanctioned allow), "unscoped" (anything else,
// including every unprovable form → ASK), or null (not an rm command).
// exacts parallels tokens (missing → treated as inexact = fail closed).
// Redirects anywhere in the command are shell plumbing, not rm arguments —
// but their TARGETS must also be provably contained (a redirect truncates
// its target file) or a harmless sink, else the downgrade does not fire.
export function classifyRmTokens(tokens, exacts) {
  let recursive = false
  let seenDoubleDash = false
  const paths = []
  for (let idx = 1; idx < tokens.length; idx++) {
    const t = tokens[idx]
    // exacts omitted → legacy callers pass pre-decoded strings (exact);
    // classifyRm ALWAYS passes the rich exactness array.
    const exact = exacts === undefined ? true : exacts[idx] !== false
    if (!seenDoubleDash) {
      const rs = redirectSkipCount(t)
      if (rs > 0) {
        if (rs === 2) {
          // detached target: next token — sink or provably contained
          const target = tokens[idx + 1]
          const targetExact = exacts === undefined ? true : exacts[idx + 1] !== false
          if (target === undefined) return "unscoped"
          if (!RM_SINK_PATHS.has(target) && !rmPathProvablyContained(target, targetExact, { value: false })) {
            return "unscoped"
          }
          idx++
        }
        continue
      }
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
    if (!rmPathProvablyContained(p.raw, p.exact, recursiveState)) return "unscoped"
  }
  return "scoped"
}

// Resource-string entry point (keeps the pre-review signature for tests).
export function classifyRm(resource) {
  const n = normalizeRich(resource)
  if (n.tokens.length === 0 || n.tokens[0] !== "rm") {
    // unparseable (unbalanced quotes / crude fallback): fail closed if it
    // looks like rm anywhere in the decoded text
    if (!n.understood && n.tokens.length === 0 && /(?:^|\s)rm(?:\s|$)/.test(n.rawTokens.join(" "))) return "unscoped"
    return null
  }
  if (!n.understood) return "unscoped" // rm-looking but unprovable command word
  return classifyRmTokens(n.tokens, n.exacts)
}

// ── non-shell gates ────────────────────────────────────────────────────────
// webfetch: AGENTS.md has always claimed "webfetch asks" — make it true even
// under the T3 wildcard.
// secrets files: edits to sops-encrypted material or the sops config are
// owner-lane operations. Regex covers zero-intermediate-dir forms too
// (nix-config/secrets/…, minor 13). Both `edit` and `write` actions.
export const SECRETS_PATH_PATTERNS = [/(?:^|\/)nix-config\/(?:.*\/)?secrets\//, /(?:^|\/)\.sops\.yaml$/]

export function isSecretsPath(resource) {
  const r = norm(resource)
  return SECRETS_PATH_PATTERNS.some((re) => re.test(r))
}

// Classify ONE shell resource → { kind: "deny"|"ask", name } | null.
// rm is NOT classified here (classifyRm owns it — it can resolve to the
// sanctioned allow). `vars` (optional): assignment map harvested across the
// event's resources, used to resolve a bare `$NAME`/`${NAME}` command word.
export function classifyShell(resource, vars, depth = 0) {
  const n = normalizeRich(resource)
  if (n.tokens.length === 0) return null // assignments/wrappers only — nothing runs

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

  if (!understood) {
    // Belt-and-braces (round 2 finding 1, strategy b): the command word is
    // unprovable → whole-word-scan the decoded text; failing that, ASK —
    // an unprovable command word NEVER resolves to allow.
    const text = n.rawTokens.join(" ")
    const d = DENY_WORD_RE.exec(text)
    if (d) return { kind: "deny", name: d[1] === "sudoedit" ? "sudo" : d[1] }
    if (GATED_WORD_RE.test(text)) return { kind: "ask", name: "unprovable-command-gated-word" }
    return { kind: "ask", name: "unprovable-command" }
  }

  const denied = DENY_COMMANDS.get(cmd)
  if (denied) return { kind: "deny", name: denied }

  if (cmd === "eval") {
    // The portable scanner SCANS eval (verified) — handle it here: deny/gated
    // whole-word scan over the payload, ASK on unprovable payload, else
    // re-classify the literal payload (eval joins args with spaces and
    // re-parses). Bounded recursion.
    const payload = n.tokens.slice(1)
    if (payload.length === 0) return null
    const text = payload.join(" ")
    const d = DENY_WORD_RE.exec(text)
    if (d) return { kind: "deny", name: d[1] === "sudoedit" ? "sudo" : d[1] }
    if (GATED_WORD_RE.test(text)) return { kind: "ask", name: "eval-payload-gated" }
    if (/[$`]/.test(text)) return { kind: "ask", name: "eval-unprovable-payload" }
    if (depth >= 3) return { kind: "ask", name: "eval-depth" }
    return classifyShell(text, vars, depth + 1)
  }

  if (cmd === "git") {
    // GIT_CONFIG_* assignment injection (round 2 finding 5 belt): alias
    // config smuggled through the environment instead of -c.
    if (n.assignments.some((a) => /^GIT_CONFIG[0-9A-Z_]*/.test(a))) return { kind: "ask", name: "git-alias-config" }
    const { rest, unknownFlag, aliasConfig } = stripGitGlobalOptsTokens(n.tokens)
    if (aliasConfig) return { kind: "ask", name: "git-alias-config" }
    if (unknownFlag) return { kind: "ask", name: "git-unknown-global-flag" }
    // persisted-alias SETUP: `git config alias.p 'push --force'` (then `git p`
    // launders any subcommand). Gate the setup step; a bare `git p` against a
    // PRE-EXISTING alias is statically unknowable — documented (§3/§5).
    if (rest[0] === "config" && rest.slice(1).some((t) => /^alias\./i.test(t))) {
      return { kind: "ask", name: "git-alias-config" }
    }
    const joined = ["git", ...rest].join(" ")
    for (const c of SHELL_ASK_CLASSES) if (c.re.test(joined)) return { kind: "ask", name: c.name }
    return null
  }

  if (cmd === "agent-git" || cmd === "agent-git.sh") {
    // basename matching covers scripts/agent-git.sh, ./scripts/…, the devshell
    // store path /nix/store/…/agent-git.sh, and sh/bash script-file spellings
    // (Major 8).
    const sub = n.tokens[1]
    if (sub === "push" || sub === "approve") return { kind: "ask", name: "agent-git-publish" }
    return null
  }

  if (cmd === "gh") {
    const { rest, unknownFlag } = stripGhGlobalOptsTokens(n.tokens)
    if (unknownFlag) return { kind: "ask", name: "gh-unknown-global-flag" }
    if (rest[0] === "api") return { kind: "ask", name: "gh-api" }
    if (rest[0] === "pr") {
      const verb = rest[1]
      if (verb === undefined || !GH_PR_READ_VERBS.has(verb)) return { kind: "ask", name: "gh-pr-write" }
      return null
    }
    return null
  }

  if (cmd === "ssh") {
    // DNS is case-insensitive → lowercase the whole command for host matching
    const joined = n.tokens.join(" ").toLowerCase()
    if (SSH_FLEET_RE.test(joined)) return { kind: "ask", name: "ssh-fleet" }
    return null
  }

  const joined = n.tokens.join(" ")
  for (const c of SHELL_ASK_CLASSES) if (c.re.test(joined)) return { kind: "ask", name: c.name }
  return null
}

// Pure decision function — unit-testable without the plugin host.
// Input: the hook event ({ action, resources, effect }). Output:
// { effect, message? } the hook should apply. Rules:
//   - DENY classes win over ANY incoming effect (absolute bans, never
//     downgraded, spelling-normalized);
//   - ASK classes / unscoped rm / unprovable command words / webfetch /
//     secrets-file edits escalate allow → ask (an incoming ask is left
//     untouched — already gated);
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
    const hits = resources.map((resource) => classifyShell(resource, vars))
    for (const hit of hits) {
      if (hit?.kind === "deny") return { effect: "deny", message: `gated by homelab policy: ${hit.name}` }
    }
    const askHit = hits.find((h) => h?.kind === "ask")
    if (askHit !== undefined) {
      if (current === "allow") return { effect: "ask", message: `gated by homelab policy: ${askHit.name}` }
      return { effect: current }
    }
    const rms = resources.map((resource) => classifyRm(resource))
    if (rms.some((x) => x === "unscoped")) {
      if (current === "allow") return { effect: "ask", message: "gated by homelab policy: rm" }
      return { effect: current }
    }
    const allScopedRm = resources.length > 0 && rms.every((x) => x === "scoped")
    if (allScopedRm && current === "ask") {
      // the single sanctioned downgrade — EVERY resource a provably-scoped rm
      return { effect: "allow", message: "rm within sanctioned directories (homelab policy)" }
    }
    return { effect: current }
  }

  if (action === "webfetch" && current === "allow") {
    return { effect: "ask", message: "gated by homelab policy: webfetch" }
  }

  if ((action === "edit" || action === "write") && current === "allow") {
    for (const resource of resources) {
      if (isSecretsPath(resource)) {
        return { effect: "ask", message: "gated by homelab policy: secrets-file" }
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
