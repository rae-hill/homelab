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
// this plugin normalizes every resource itself before classifying.
// Note: config-level DENY short-circuits BEFORE the hook (denied() at :153,
// evaluateInput :162) — but under the T3 wildcard that path never fires
// (findLast picks the wildcard allow), which is exactly why the hook must
// re-enforce the absolute bans.
//
// NORMALIZATION (PR #20 review round 1, Blocker 1): classification runs on
// NORMALIZED shell words, never on raw text — quote decoding (single, double,
// ANSI-C $'…'), backslash escapes, leading VAR=value assignments, precommand
// wrappers (env [+its flags], command, builtin, exec, busybox, and
// sh/bash/dash/zsh in script-file form), and basename-ing of the command word
// (/usr/bin/sudo ≡ sudo). Without this, ordinary spellings ("sudo" -i, \sudo,
// env sudo, /usr/bin/sops, GIT_SSH_COMMAND=x git push, …) defeat anchored
// regexes. ssh host matching is case-insensitive (DNS semantics).
//
// EFFECT AUTHORITY (owner decisions 2026-12-11b): the plugin ESCALATES
// (allow→ask, allow/ask→deny for absolute bans) and exercises exactly ONE
// sanctioned DOWNGRADE: `rm` resolves to allow when — and only when — every
// path argument is PROVABLY contained in the sanctioned prefixes. Provable
// means: literal absolute path (no $, backtick, brace, or glob characters —
// unexpanded expansions are unprovable and fail closed), lexically normalized
// (./..// collapsed), strict descendant of the prefix (NEVER the prefix base
// itself; worktree umbrella prefixes additionally require depth ≥ 2 so the
// umbrella dir can't be wiped), no `.git` path segment, NOT a git checkout
// root (<path>/.git must not exist), and an lstat component-walk over the RAW
// path finds NO symlink component (intermediate symlinks are followed by the
// kernel — `rm prefix/link/f` deletes victim/f — and `..` after a symlink
// resolves against the TARGET's parent, so lexical normalization alone is
// unsound; for recursive forms or trailing-slash paths a symlinked final
// component is rejected too). ENOENT during the walk is tolerated (path
// doesn't exist yet — nothing to follow); any OTHER lstat error fails
// closed. Residual (documented honestly, runbook §3): a same-user process
// can swap in a symlink AFTER the check (TOCTOU) — that is outside the
// confused-agent threat model this gate defends.
//
// DENY classes (sops/sudo) can NEVER be downgraded under any input.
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
// end-to-end adversarial battery, /tmp/opencode/pr20-review/). Known
// limitation (documented, by design): single-command EXECUTOR WRAPPERS that
// carry an unparsed payload ("bash -c '…'", "xargs rm", …) are ONE resource
// and ride their own prefix — same conceded same-user trust model as the rest
// of the doctrine (runbook §3).

import { lstatSync } from "node:fs"

export const PLUGIN_ID = "homelab-permission-gate"

const norm = (value) => String(value ?? "").trim()

// ── shell-word tokenizer (quote + backslash aware) ─────────────────────────
// Decodes: single quotes (literal), double quotes (backslash escapes
// $ ` " \ and newline, per bash), unquoted backslash escapes, and ANSI-C
// $'…' quotes. Returns null on unbalanced quotes (fail closed).
export function tokenizeShellWords(input) {
  const s = String(input ?? "")
  const tokens = []
  let cur = ""
  let has = false
  let i = 0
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
        cur += s[j]
        j++
      }
      if (!closed) return null
      has = true
      i = j + 1
      continue
    }
    if (ch === "$" && s[i + 1] === "'") {
      // ANSI-C quoting: literal word with backslash escapes
      let j = i + 2
      let closed = false
      while (j < s.length) {
        if (s[j] === "\\" && j + 1 < s.length) {
          cur += s[j + 1]
          j += 2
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
          if (s[j + 1] !== "\n") cur += s[j + 1]
          j += 2
          continue
        }
        if (s[j] === "\"") {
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
    if (ch === "\\" && i + 1 < s.length) {
      cur += s[i + 1]
      has = true
      i += 2
      continue
    }
    if (/\s/.test(ch)) {
      if (has || cur) tokens.push(cur)
      cur = ""
      has = false
      i++
      continue
    }
    cur += ch
    has = true
    i++
  }
  if (has || cur) tokens.push(cur)
  return tokens
}

// Fallback for unbalanced quotes: crude quote/backslash stripping. Fail-closed
// callers treat a crude result like any other token list (classification of
// deny/ask prefixes still works on e.g. `"sudo -i`).
function crudeTokens(input) {
  return String(input ?? "").replace(/["'\\]/g, "").trim().split(/\s+/).filter(Boolean)
}

const WRAPPER_PRECOMMANDS = new Set(["env", "command", "builtin", "exec", "busybox"])
const SHELL_PRECOMMANDS = new Set(["sh", "bash", "dash", "zsh"])
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

function basenameOf(word) {
  const i = word.lastIndexOf("/")
  return i >= 0 ? word.slice(i + 1) : word
}

// Normalize a single command resource to a clean token vector:
// quotes/backslashes decoded, leading VAR=value assignments dropped,
// precommand wrappers (env/command/builtin/exec/busybox, plus sh-family in
// script-file form) skipped, command word basename-ed. Returns null only for
// empty input.
export function normalizeCommandTokens(resource) {
  let tokens = tokenizeShellWords(resource)
  if (tokens === null) tokens = crudeTokens(resource)
  let i = 0
  // leading environment assignments (VAR=value cmd …)
  while (i < tokens.length && ASSIGNMENT_RE.test(tokens[i])) i++
  // precommand wrappers
  for (;;) {
    const t = tokens[i]
    if (t === undefined) break
    const base = basenameOf(t)
    if (WRAPPER_PRECOMMANDS.has(base)) {
      i++
      if (base === "env") {
        // skip env's own flags (-i; -u/-C take a value) and assignments
        while (i < tokens.length) {
          const f = tokens[i]
          if (f === "-u" || f === "-C") {
            i += 2
            continue
          }
          if (f.startsWith("-") && f !== "-") {
            i++
            continue
          }
          if (f === "--") {
            i++
            continue
          }
          if (ASSIGNMENT_RE.test(f)) {
            i++
            continue
          }
          break
        }
      }
      continue
    }
    if (SHELL_PRECOMMANDS.has(base)) {
      // script-file form only (`sh script.sh args`); `-c` payload form is a
      // documented residual (we do not parse embedded command strings).
      const next = tokens[i + 1]
      if (next !== undefined && !next.startsWith("-")) {
        i++
        continue
      }
      break
    }
    break
  }
  const rest = tokens.slice(i)
  if (rest.length === 0) return []
  return [basenameOf(rest[0]), ...rest.slice(1)]
}

// ── git global-option stripping (Blocker 2: full continuing-option set,
//    quote-aware via the tokenizer) ────────────────────────────────────────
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

// tokens[0] must be "git". Returns { rest, unknownFlag }.
export function stripGitGlobalOptsTokens(tokens) {
  let i = 1
  while (i < tokens.length) {
    const t = tokens[i]
    if (t === "-" || !t.startsWith("-")) break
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
    return { rest: tokens.slice(i), unknownFlag: true }
  }
  return { rest: tokens.slice(i), unknownFlag: false }
}

// String-form helper (used by tests + non-token callers): quote-aware.
export function stripGitGlobalOpts(resource) {
  const tokens = normalizeCommandTokens(resource)
  if (tokens.length === 0 || tokens[0] !== "git") return tokens.join(" ")
  const { rest } = stripGitGlobalOptsTokens(tokens)
  return ["git", ...rest].join(" ")
}

// ── DENY classes (absolute bans — enforced over ANY incoming effect, never
//    downgraded) ────────────────────────────────────────────────────────────
const DENY_COMMANDS = new Map([
  ["sops", "sops"],
  ["sudo", "sudo"],
  ["sudoedit", "sudo"],
])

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
  { name: "deploy", re: /^(?:deploy|morph)(?:\s|$)/ },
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
//    PR #20 review round 1) ─────────────────────────────────────────────────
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

// Classify an rm invocation (already-normalized tokens, tokens[0] === "rm"):
// "scoped" (provably contained → sanctioned allow), "unscoped" (anything else,
// including every unprovable form → ASK), or null (not an rm command).
export function classifyRmTokens(tokens) {
  let recursive = false
  let seenDoubleDash = false
  const paths = []
  for (const t of tokens.slice(1)) {
    if (seenDoubleDash) {
      paths.push(t)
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
    paths.push(t)
  }
  if (paths.length === 0) return "unscoped"
  for (const raw of paths) {
    if (EXPANSION_CHARS_RE.test(raw)) return "unscoped"
    if (!raw.startsWith("/")) return "unscoped" // relative/~/… — no cwd in event
    if (raw.length > 1 && raw.endsWith("/")) recursive = true
    if (pathTouchesSymlink(raw, recursive)) return "unscoped"
    const abs = normalizeAbsPath(raw)
    if (abs === null) return "unscoped"
    if (abs.split("/").includes(".git")) return "unscoped"
    // strict descendant + umbrella depth rule (Blocker 6)
    const base = RM_ALLOWED_PREFIXES.find((b) => abs === b || abs.startsWith(b + "/"))
    if (base === undefined) return "unscoped"
    if (abs === base) return "unscoped" // never the sanctioned base itself
    const depth = abs.slice(base.length + 1).split("/").filter(Boolean).length
    if (RM_UMBRELLA_PREFIXES.has(base) && depth < 2) return "unscoped"
    // never auto-remove a git checkout root (repo or worktree): <abs>/.git
    // existing means deleting <abs> destroys git state (A12/A14 class).
    try {
      lstatSync(abs + "/.git")
      return "unscoped"
    } catch (e) {
      // ENOENT/ENOTDIR: no .git there (or <abs> is a plain file — can't be a
      // checkout root). Any OTHER error: unprovable → fail closed.
      if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) return "unscoped"
    }
  }
  return "scoped"
}

// Resource-string entry point (keeps the pre-review signature for tests).
export function classifyRm(resource) {
  const raw = norm(resource)
  const tokens = tokenizeShellWords(raw)
  if (tokens === null) {
    // unparseable (unbalanced quotes): fail closed if it looks like rm
    return /^["'\\]*(?:\S+\s+)*rm(?:\s|$)/.test(raw) || /^rm(?:\s|$)/.test(raw.replace(/["'\\]/g, ""))
      ? "unscoped"
      : null
  }
  const normalized = normalizeCommandTokens(raw)
  if (normalized.length === 0 || normalized[0] !== "rm") return null
  return classifyRmTokens(normalized)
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

// Classify ONE normalized shell resource → { kind: "deny"|"ask", name } | null.
// rm is NOT classified here (classifyRm owns it — it can resolve to the
// sanctioned allow).
export function classifyShell(resource) {
  const tokens = normalizeCommandTokens(resource)
  if (tokens.length === 0) return null
  const cmd = tokens[0]

  const denied = DENY_COMMANDS.get(cmd)
  if (denied) return { kind: "deny", name: denied }

  if (cmd === "git") {
    const { rest, unknownFlag } = stripGitGlobalOptsTokens(tokens)
    if (unknownFlag) return { kind: "ask", name: "git-unknown-global-flag" }
    const joined = ["git", ...rest].join(" ")
    for (const c of SHELL_ASK_CLASSES) if (c.re.test(joined)) return { kind: "ask", name: c.name }
    return null
  }

  if (cmd === "agent-git" || cmd === "agent-git.sh") {
    // basename matching covers scripts/agent-git.sh, ./scripts/…, the devshell
    // store path /nix/store/…/agent-git.sh, and sh/bash script-file spellings
    // (Major 8).
    const sub = tokens[1]
    if (sub === "push" || sub === "approve") return { kind: "ask", name: "agent-git-publish" }
    return null
  }

  if (cmd === "gh") {
    if (tokens[1] === "api") return { kind: "ask", name: "gh-api" }
    if (tokens[1] === "pr") {
      const verb = tokens[2]
      if (verb === undefined || !GH_PR_READ_VERBS.has(verb)) return { kind: "ask", name: "gh-pr-write" }
      return null
    }
    return null
  }

  if (cmd === "ssh") {
    // DNS is case-insensitive → lowercase the whole command for host matching
    const joined = tokens.join(" ").toLowerCase()
    if (SSH_FLEET_RE.test(joined)) return { kind: "ask", name: "ssh-fleet" }
    return null
  }

  const joined = tokens.join(" ")
  for (const c of SHELL_ASK_CLASSES) if (c.re.test(joined)) return { kind: "ask", name: c.name }
  return null
}

// Pure decision function — unit-testable without the plugin host.
// Input: the hook event ({ action, resources, effect }). Output:
// { effect, message? } the hook should apply. Rules:
//   - DENY classes win over ANY incoming effect (absolute bans, never
//     downgraded, spelling-normalized);
//   - ASK classes / unscoped rm / webfetch / secrets-file edits escalate
//     allow → ask (an incoming ask is left untouched — already gated);
//   - SANCTIONED DOWNGRADE (the ONLY one, owner decision 2026-12-11b):
//     a shell event whose gated content is exclusively scoped-rm resolves
//     to allow even when incoming effect is ask. Any other gated class in
//     the same event outranks the downgrade; an incoming deny is NEVER
//     downgraded;
//   - never invent an effect for unmatched resources.
export function gatePermissionEvent(event) {
  const action = String(event?.action ?? "")
  const resources = Array.isArray(event?.resources) ? event.resources : []
  const current = event?.effect === "allow" || event?.effect === "ask" || event?.effect === "deny"
    ? event.effect
    : "ask"

  if (action === "shell") {
    for (const resource of resources) {
      const hit = classifyShell(resource)
      if (hit?.kind === "deny") {
        return { effect: "deny", message: `gated by homelab policy: ${hit.name}` }
      }
    }
    let askName = null
    let sawScopedRm = false
    let sawUnscopedRm = false
    for (const resource of resources) {
      if (askName === null) {
        const hit = classifyShell(resource)
        if (hit?.kind === "ask") {
          askName = hit.name
          continue
        }
      }
      const rm = classifyRm(resource)
      if (rm === "scoped") sawScopedRm = true
      else if (rm === "unscoped") sawUnscopedRm = true
    }
    if (askName !== null) {
      if (current === "allow") return { effect: "ask", message: `gated by homelab policy: ${askName}` }
      return { effect: current }
    }
    if (sawUnscopedRm) {
      if (current === "allow") return { effect: "ask", message: "gated by homelab policy: rm" }
      return { effect: current }
    }
    if (sawScopedRm && current === "ask") {
      // the single sanctioned downgrade — rm fully + provably inside the
      // sanctioned prefixes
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
