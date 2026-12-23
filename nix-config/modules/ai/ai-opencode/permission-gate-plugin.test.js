// Unit tests for the homelab permission-gate plugin matcher.
// Run: `permission-gate-test` (devshell) | `node --test` in this directory |
//      nix check: `nix build .#checks.x86_64-linux.permission-gate`
// Plain node:test — no workspace entanglement (package.json here sets
// type:module so both files load as ESM).
//
// Regression coverage: PR #20 review round 1 — Blockers 1-6 + Majors 7-9,
// and round 2 — findings 1-6 + 8/9 (each block annotated with its finding).
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { test } from "node:test"
import {
  classifyRm,
  classifyShell,
  gatePermissionEvent,
  isSecretsPath,
  NIX_CONF_EXECUTOR_SETTINGS,
  NIX_GLOBAL_BOOL_OPTS,
  NIX_GLOBAL_TWO_VALUE_OPTS,
  NIX_GLOBAL_VALUE_OPTS,
  normalizeAbsPath,
  normalizeCommandTokens,
  normalizeRich,
  pathTouchesSymlink,
  redirectTargetContained,
  stripGitGlobalOpts,
  tokenizeShellWords,
  VALUE_KIND_ARITY,
  VERB_VALUE_FLAGS,
  withinAllowedPrefixes,
} from "./permission-gate-plugin.js"
import plugin from "./permission-gate-plugin.js"

const shell = (resource, effect = "allow") => gatePermissionEvent({ action: "shell", resources: [resource], effect })
const shellMany = (resources, effect = "allow") => gatePermissionEvent({ action: "shell", resources, effect })

// ── POLICY LANE (owner directive 2026-12-22) ───────────────────────────────
// MIRROR of the plugin's `RESERVED_ASK_REASONS`. The plugin declares it as a
// module-local const (deliberately NOT exported — it is policy, not matcher
// API), so it cannot be imported; the SOURCE PARITY test at the bottom of this
// file re-reads the plugin text and fails if this list ever drifts from it.
// That keeps the single-audit-point property without widening the module's
// public surface.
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
  "write-path-unprovable",
  // activation, release and push lanes
  "git-push",
  "agent-git-publish",
  "host-rebuild",
  "remote-build",
  "package-publish",
])

// Assert a command's MATCHER classification without asserting the BOUNDARY
// effect: used by the pre-existing regression suites, whose inputs were
// written to pin *what the matcher detects*, not *what the gate does with it*.
// The boundary policy is pinned separately in the POLICY LANE section.
const classified = (resource) => classifyShell(resource)

// Assert BOTH halves of the 2026-12-22 policy for one command, so a suite that
// used to pin "this asks" stays exactly as strong as it was:
//   1. the MATCHER is unchanged — the input still classifies as an ask (and,
//      when given, under the same lane name it always had);
//   2. the BOUNDARY now escalates only for RESERVED_ASK_REASONS, so the effect
//      must be "ask" for a reserved lane and "allow" for an auto-allowed one.
// Point 2 is asserted as an EQUALITY in both directions — that is stricter than
// the old `=== "ask"`, which silently tolerated an auto-allowed lane only
// because none existed.
const assertGated = (cmd, msg) => {
  const hit = classifyShell(cmd)
  const where = typeof msg === "string" ? `${msg}: ` : `${cmd}: `
  assert.equal(hit?.kind, "ask", `${where}matcher still classifies it`)
  const want = RESERVED_ASK_REASONS.has(hit.name) ? "ask" : "allow"
  assert.equal(shell(cmd).effect, want, `${where}boundary (${hit.name})`)
}

// Same, plus the exact lane name — used where the suite already knew which
// class the command belonged to, so the name stays pinned rather than becoming
// "some ask".
const assertLane = (cmd, name, msg) => {
  const hit = classifyShell(cmd)
  const where = typeof msg === "string" ? `${msg}: ` : `${cmd}: `
  assert.equal(hit?.kind, "ask", `${where}matcher still classifies it`)
  assert.equal(hit?.name, name, `${where}lane name`)
  const want = RESERVED_ASK_REASONS.has(name) ? "ask" : "allow"
  assert.equal(shell(cmd).effect, want, `${where}boundary`)
}

// `rm` rows live on TWO matchers: classifyRm owns the containment decision and
// classifyShell owns the protected-path decision (secrets / plugin dir /
// nix.conf), which is why an ordinary unscoped rm yields NO classifyShell hit.
// This helper pins both halves plus the boundary:
//   - the containment verdict is unchanged from before the directive (the
//     `wantScope` argument is the strictness that the old `=== "ask"` used to
//     imply);
//   - the boundary follows the policy: a RESERVED protected-path name still
//     escalates, every other rm does not.
const assertRm = (cmd, wantScope, msg) => {
  const where = typeof msg === "string" ? `${msg}: ` : `${cmd}: `
  assert.equal(classifyRm(cmd), wantScope, `${where}containment verdict`)
  const hit = classifyShell(cmd)
  if (hit?.kind === "ask" && RESERVED_ASK_REASONS.has(hit.name)) {
    assert.equal(shell(cmd).effect, "ask", `${where}reserved (${hit.name})`)
  } else {
    assert.equal(shell(cmd).effect, "allow", `${where}unscoped rm is auto-allowed (directive 2026-12-22)`)
  }
  // An incoming ask is never resolved by anything except the scoped-rm
  // downgrade, so an unscoped rm must always leave it alone.
  assert.equal(shell(cmd, "ask").effect, "ask", `${where}incoming ask preserved`)
}

// Real-symlink fixture sandbox — pinned under /tmp (a sanctioned prefix) so
// the positive cases are prefix-independent of TMPDIR: in the nix build
// sandbox TMPDIR is /build, which is NOT sanctioned (the nix sandbox
// provides a private writable /tmp, so this works in both environments).
const FX = mkdtempSync("/tmp/perm-gate-fx-")
mkdirSync(FX + "/victim")
writeFileSync(FX + "/victim/f.txt", "do not delete")
symlinkSync(FX + "/victim", FX + "/link")
mkdirSync(FX + "/checkout")
writeFileSync(FX + "/checkout/.git", "gitdir: /somewhere") // worktree-style .git pointer
mkdirSync(FX + "/checkout/build")

test("fixture + teardown sanity", () => {
  assert.ok(pathTouchesSymlink(`${FX}/link/f.txt`, false))
})

test("plugin entry shape (loader contract: default {id, setup})", () => {
  assert.equal(typeof plugin.id, "string")
  assert.equal(plugin.id, "homelab-permission-gate")
  assert.equal(typeof plugin.setup, "function")
})

// ── Blocker 1: normalization — quotes/backslash/precommands/assignments/abs ─
test("B1: DENY survives every ordinary spelling", () => {
  for (
    const c of [
      "sudo -i",
      "\"sudo\" -i",
      "'sudo' -i",
      "\\sudo -i",
      "/usr/bin/sudo -i",
      "env sudo -i",
      "command sudo -i",
      "builtin sudo -i",
      "exec sudo -i",
      "/usr/bin/env sudo -i",
      "env -i sudo -i",
      "FOO=bar sudo -i",
      "sudoedit /etc/hosts",
      "/usr/bin/sudoedit /etc/hosts",
      "sops -d nix-config/x.yaml",
      "\"sops\" -d x",
      "\\sops -d x",
      "/usr/bin/sops -d x",
      "env sops -d x",
    ]
  ) {
    assert.equal(shell(c).effect, "deny", c)
  }
})
test("B1: ASK classes survive spelling variants", () => {
  for (
    const c of [
      "\"git\" push origin main",
      "\\git push",
      "env git push",
      "command git push",
      "GIT_SSH_COMMAND=x git push",
      "/usr/bin/git push",
      "\"deploy\" augustus",
      "\"systemctl\" --user restart t3code",
      "\"ssh\" augustus",
      "ssh AUGUSTUS",
      "ssh jacob@AUGUSTUS.plato-splunk.media",
    ]
  ) {
    assertGated(c, c)
  }
  // This row used to live in the loop above. Directive 2026-12-22 auto-allows
  // `gh-pr-write`, so the SURVIVING property is that the spelling variant is
  // still matched by the matcher — pinned here so the input is not lost.
  assertGated("\"gh\" pr merge 20", "quoted gh")
  // The four rm spellings moved to the next test: `rm` is owned by classifyRm,
  // so it has no classifyShell hit and `assertGated` cannot express it.
})
test("B1: ASK classes survive spelling variants — rm spellings are unscoped, not reserved", () => {
  // Directive 2026-12-22: the four rm spellings in the loop above no longer ask
  // (unscoped rm is auto-allowed). Their spelling-variant property is that the
  // matcher still RESOLVES the command word through each wrapper, which is what
  // classifyRm shows: the command is recognised as rm (not null), and the path
  // is still unprovable.
  for (
    const c of [
      "/bin/rm -rf /home/jacob/x",
      "\\rm -rf /home/jacob/x",
      "env rm -rf /home/jacob/x",
      "busybox rm -rf /home/jacob/x",
    ]
  ) {
    assert.notEqual(classifyRm(c), null, `${c} (recognised as rm)`)
    assert.equal(classifyRm(c), "unscoped", `${c} (path outside sanctioned dirs)`)
    assert.equal(shell(c).effect, "allow", `${c} (directive 2026-12-22)`)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
  }
})
test("B1: look-alikes stay fluid after normalization", () => {
  for (
    const c of [
      "sudokebab",
      "sopsy",
      "sudoku x",
      "env",
      "command",
      "git pushx",
      "ssh -T git@github.com",
      "rmdir /home/jacob/x",
      "rmagic /home/jacob/x",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})
test("B1: normalizeCommandTokens primitives", () => {
  assert.deepEqual(normalizeCommandTokens("\"sudo\" -i"), ["sudo", "-i"])
  assert.deepEqual(normalizeCommandTokens("\\sudo -i"), ["sudo", "-i"])
  assert.deepEqual(normalizeCommandTokens("/usr/bin/sudo -i"), ["sudo", "-i"])
  assert.deepEqual(normalizeCommandTokens("env -i FOO=bar sudo true"), ["sudo", "true"])
  assert.deepEqual(normalizeCommandTokens("X=1 Y=2 git push"), ["git", "push"])
  assert.deepEqual(normalizeCommandTokens("sh scripts/agent-git.sh push"), ["agent-git.sh", "push"])
  assert.deepEqual(normalizeCommandTokens("bash -c 'git push'"), ["bash", "-c", "git push"]) // -c NOT stripped (residual)
  assert.deepEqual(tokenizeShellWords("rm $'/tmp/x'"), ["rm", "/tmp/x"]) // ANSI-C quoting
  assert.deepEqual(tokenizeShellWords("rm \"\"/tmp/x"), ["rm", "/tmp/x"]) // empty-quote concat
  assert.equal(tokenizeShellWords("rm \"/tmp/unbalanced"), null)
})

// ── Blocker 2: full git global-option set + quoted values ──────────────────
test("B2: every continuing global option is stripped", () => {
  for (
    const c of [
      "git --no-pager push origin main",
      "git -P push",
      "git -p push",
      "git --paginate push",
      "git --literal-pathspecs push",
      "git --glob-pathspecs push",
      "git --noglob-pathspecs push",
      "git --icase-pathspecs push",
      "git --no-optional-locks push --force",
      "git --namespace=x push",
      "git --super-prefix /x push",
      "git --attribute-source=x push",
      "git --config-env a=b push",
      "git --bare push",
      "git --no-replace-objects push",
      "git --exec-path push",
      "git --exec-path=/x push",
      "git -C /repo -c a=b --no-pager push",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
})
test("B2: quoted -C/-c values with spaces don't corrupt stripping", () => {
  assert.equal(shell("git -C \"/my dir\" push").effect, "ask")
  assert.equal(shell("git -c \"user.name=Foo Bar\" push").effect, "ask")
  assert.equal(stripGitGlobalOpts("git -C \"/my dir\" push"), "git push")
})
test("B2: unknown global flag fails closed to ask; --version/--help stay fluid", () => {
  assertLane("git --evil push", "git-unknown-global-flag")
  assert.equal(classifyShell("git --evil push").name, "git-unknown-global-flag")
  assert.equal(shell("git --version").effect, "allow")
  assert.equal(shell("git --help").effect, "allow")
})
test("B2: global opts + gated subcommands combine", () => {
  // directive 2026-12-22: `git-reset` and `git-branch-force` are auto-allowed,
  // so the matcher pin is what survives — the global-option stripping still
  // reaches the gated verb through `--no-pager` and through `env git -C`.
  assertLane("git --no-pager reset --hard", "git-reset")
  assert.equal(shell("env git -C \"/my dir\" branch -f main x").effect, "allow")
  assert.equal(classifyShell("env git -C \"/my dir\" branch -f main x")?.name, "git-branch-force")
})

// ── git-push class (OWNER DIRECTIVE 2026-12-14: refspec-scoped pushes to a
//    provably non-default branch are FLUID; every unprovable/destructive
//    shape keeps the `git-push` ask) ─────────────────────────────────────
test("git-push: positives (unprovable / default-branch / destructive)", () => {
  for (
    const c of [
      "git push", // no refspec → push.default decides → unprovable
      "git push origin", // remote only → same
      "git push origin main",
      "git push --force",
      "git push --force-with-lease origin feat/x",
      "git push -f origin main",
      "git push origin --delete feat/x",
      "git push origin :feat/x",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.match(shell(c).message, /^gated by homelab policy: git-push$/)
  }
  // the relaxed lane (directive 2026-12-14): CLASSLESS (fluid), not a new class
  for (
    const c of [
      "git push -u origin feat/x",
      "git push origin feat-x",
      "git push origin HEAD:refs/heads/scratch",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
    assert.equal(classifyShell(c), null, c)
  }
})
test("git-push: look-alikes stay allowed", () => {
  for (const c of ["git pushx", "git pushpin origin", "git status", "git pull origin main"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── agent-git publish lane (Major 8: basename matching) ────────────────────
test("M8: agent-git push keeps the refspec rule; approve is fluid (directive 2026-12-14b)", () => {
  for (
    const c of [
      // push: bare / default-branch-targeted / unprovable → ask, all spellings
      "agent-git push",
      "agent-git push origin main",
      "sh scripts/agent-git.sh push",
      "/home/jacob/git/homelab/scripts/agent-git.sh push",
      "\"agent-git\" push",
      "\\agent-git push",
      "env agent-git push",
      // approve keeps asking OUTSIDE its narrow write shape
      "agent-git approve",
      "agent-git approve abc",
      "agent-git approve 42 --force",
    ]
  ) {
    assertGated(c, c)
  }
  // `agent-git $SUB` moved out of the loop above: directive 2026-12-22
  // auto-allows `agent-git-unprovable-subcommand`. Its surviving property is the
  // matcher hit — an expansion in the verb slot still fails closed (cannot be
  // proven to be `approve 42`), which is what kept it out of the fluid lane.
  assert.equal(classifyShell("agent-git $SUB")?.kind, "ask", "unprovable subcommand still classified")
  assert.equal(classifyShell("agent-git $SUB")?.name, "agent-git-unprovable-subcommand")
  assert.equal(shell("agent-git $SUB").effect, "allow", "directive 2026-12-22")
  assert.equal(shell("agent-git $SUB", "ask").effect, "ask", "incoming ask preserved")
  // push to an explicit non-default branch: fluid in every spelling (the
  // basename matcher still applies — a renamed executable stays residual)
  for (
    const c of [
      "agent-git push -u origin feat/x",
      "agent-git push origin feat-x",
      "scripts/agent-git.sh push origin feat/x",
      "bash scripts/agent-git.sh push origin feat/x",
      "env agent-git push origin feat/x",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // approve: fluid for its narrow shape (directive 2026-12-14b)
  for (
    const c of [
      "agent-git approve 42",
      "agent-git approve 42 --body x",
      "./scripts/agent-git.sh approve 7",
      "/nix/store/abc123-opencode/bin/../../scripts/agent-git.sh approve 3",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  for (const c of ["agent-git commit -m x", "agent-git doctor", "scripts/agent-git.sh commit -a"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── history/ref classes (Change 2 + Major 9) ───────────────────────────────
// NEW CONTRACT (directive 2026-12-22): every history-mutating verb here is
// AUTO-ALLOWED (git-reset, git-branch-force, git-update-ref,
// git-worktree-remove, git-checkout-force-B, git-switch-force-C). The MATCHER is
// unchanged — each still classifies as an ask under its own lane — so this test
// pins the LATERAL property the old `=== "ask"` was really testing: every
// spelling reaches a gated verb through the global-option stripping. The
// boundary consequence is pinned in the POLICY LANE section; the fluid
// look-alikes below are untouched.
test("git reset (ANY form) / branch -f|-D / update-ref / symbolic-ref / worktree remove are still CLASSIFIED (directive 2026-12-22 auto-allows the boundary)", () => {
  for (
    const c of [
      "git reset --hard",
      "git reset --hard HEAD~1",
      "git reset HEAD~3 --hard",
      "git reset --soft HEAD~1",
      "git reset --mixed HEAD~1",
      "git reset",
      "git reset HEAD~1",
      "git -C /repo reset --hard x",
      "git --no-pager reset --hard",
      "git branch -f main feat/x",
      "git branch --force main",
      "git branch main -f",
      "git branch -D other-agent-branch",
      "git update-ref refs/heads/main abc123",
      "git update-ref -d refs/heads/main",
      "git symbolic-ref HEAD refs/heads/x",
      "git worktree remove /clean/dir",
      "git worktree remove --force /dirty/dir",
      "git checkout -B main origin/main~5",
      "git switch -C main origin/main",
    ]
  ) {
    assertGated(c, c)
  }
  for (
    const c of [
      "git resetx",
      "git restore x",
      "git branch -d feat/x",
      "git branch feature-x",
      "git update-index x",
      "git checkout -b feat/x",
      "git checkout main",
      "git switch -c feat/x",
      "git worktree add --detach /tmp/x HEAD",
      "git worktree list",
      "git worktree prune",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── gh lifecycle (Major 7: prefix minus read verbs) ────────────────────────
// NEW CONTRACT (directive 2026-12-22): `gh-pr-write`, `gh-api` and `gh-write`
// are all AUTO-ALLOWED. The matcher still classifies each of these inputs, so
// `assertGated` keeps the exact input set and pins the classification.
test("M7: ALL gh pr write verbs are still CLASSIFIED as gh-pr-write/gh-api (directive 2026-12-22 auto-allows the boundary); the zero-bypass --merge shape stays fluid", () => {
  for (
    const c of [
      "gh pr create --title x",
      "gh pr merge", // bare: method unprovable
      "gh pr merge 20", // bare with target: method still unprovable
      "gh pr merge 20 --merge --admin", // bypass — never fluid
      "gh pr merge --admin",
      "gh pr merge 20 --squash",
      "gh pr merge 20 --rebase",
      "gh pr merge 20 --auto --merge",
      "gh pr review 3 --approve",
      "gh pr close 3",
      "gh pr edit 3 --body x",
      "gh pr comment 20 --body x",
      "gh pr reopen 20",
      "gh pr ready 20",
      "gh pr lock 20",
      "gh pr unlock 20",
      "gh pr",
      "gh api repos/rae-hill/homelab",
      "gh api -X POST repos/rae-hill/homelab/issues",
      "\"gh\" pr merge 20",
    ]
  ) {
    assertGated(c, c)
  }
  // directive 2026-12-14b: the zero-bypass merge-commit path is fluid
  for (
    const c of [
      "gh pr merge 20 --merge",
      "gh pr merge --merge",
      "gh pr merge 20 --merge --delete-branch",
      "gh pr merge 20 --merge -R rae-hill/homelab",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  for (
    const c of [
      "gh pr view 3",
      "gh pr list",
      "gh pr checks",
      "gh pr diff 3",
      "gh pr status",
      "gh repo view",
      "gh run list",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── deploys (Major 9: nixos-rebuild test/boot) ─────────────────────────────
test("deploy/morph/nixos-rebuild switch|test|boot/darwin-rebuild/remote-build gate", () => {
  for (
    const c of [
      "deploy augustus",
      "deploy all",
      "morph apply deploy/fleet.nix",
      "nixos-rebuild switch --flake .#nixos",
      "nixos-rebuild --flake .#nixos switch",
      "nixos-rebuild test --flake .#nixos",
      "nixos-rebuild boot",
      "sudo nixos-rebuild switch",
      "darwin-rebuild switch --flake .#mini",
      "remote-build-cicero",
      "remote-build-aedilis --dry-run",
    ]
  ) {
    const want = c.startsWith("sudo") ? "deny" : "ask"
    assert.equal(shell(c).effect, want, c)
  }
  for (
    const c of [
      "deployx",
      "morphx",
      "nixos-rebuild build --flake .",
      "nixos-rebuild flake-output",
      "remote-buildx",
      "systemctl status t3code",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── t3code service ─────────────────────────────────────────────────────────
// NEW CONTRACT (directive 2026-12-22): both `t3code-service` and
// `systemctl-mutation` are AUTO-ALLOWED, and this is one of the accepted
// tradeoffs recorded in docs/permission-gates.md — an agent can restart
// production Kanidm or step-ca with no card. Every input is kept; the matcher
// pin (`classifyShell(c).name`) is unchanged, which is the property that
// survives; the read verbs stay fluid.
test("systemctl: t3code and ANY-unit mutation verbs are still classified (directive 2026-12-22 auto-allows the boundary); reads stay fluid", () => {
  for (
    const c of [
      "systemctl --user restart t3code",
      "systemctl --user restart t3code.service",
      "systemctl --user stop t3code",
      "systemctl start t3code",
      "systemctl --user --no-block restart t3code",
      "systemctl --user restart 't3code'",
      "\"systemctl\" --user restart t3code",
    ]
  ) {
    assertLane(c, "t3code-service", c)
    assert.equal(classifyShell(c).name, "t3code-service", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
  }
  // round 8 (r8-fresh S5-S8 doctrine rows): start/stop/restart/enable/
  // disable/mask on ANY unit is a service-state mutation → classified
  // systemctl-mutation (the boundary consequence is now allow).
  for (
    const c of [
      "systemctl --user restart opencode",
      "systemctl restart nginx",
      "systemctl stop augustus-service",
      "systemctl disable nginx",
      "systemctl mask nginx",
      "systemctl kill foo.service",
      "systemctl enable --now bar",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", `${c} (directive 2026-12-22)`)
    assert.equal(classifyShell(c).name, "systemctl-mutation", c)
  }
  // read verbs stay fluid
  for (
    const c of [
      "systemctl --user status t3code",
      "systemctl status nginx",
      "systemctl list-units",
      "systemctl is-active foo",
      "systemctl cat nginx",
      "systemctl show foo.service",
      "systemctl daemon-reload",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── ssh fleet ──────────────────────────────────────────────────────────────
// NEW CONTRACT (directive 2026-12-22): `ssh-fleet` is AUTO-ALLOWED — remote
// execution on fleet hosts is an accepted tradeoff (the gate does not run
// remotely at all). Every input is kept, and the matcher name stays pinned so
// the fleet-host recognition is still proven; the non-fleet rows stay fluid.
test("ssh to fleet hosts is still recognised (ssh-fleet); directive 2026-12-22 auto-allows the boundary; github/other don't", () => {
  for (
    const c of [
      "ssh jacob@augustus.plato-splunk.media",
      "ssh admin@aedilis.neko-bicolor.ts.net",
      "ssh mini",
      "ssh cicero",
      "ssh praeconinus",
      "ssh nixos",
      "ssh AUGUSTUS",
      "ssh jacob@AUGUSTUS",
      "ssh jacob@mini.plato-splunk.media 'cmd'",
      "ssh -J augustus evil.example.com",
    ]
  ) {
    assertLane(c, "ssh-fleet", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
  }
  for (const c of ["ssh -T git@github.com", "ssh git@github.com", "ssh someone@example.com", "sshx foo"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── DENY absoluteness ──────────────────────────────────────────────────────
test("sops/sudo/sudoedit DENY — over any incoming effect, any spelling", () => {
  for (const c of ["sops nix-config/x.yaml", "sops", "sudo -i", "sudo true", "sudoedit /etc/hosts", "\"sudo\" -i"]) {
    assert.equal(shell(c).effect, "deny", c)
    assert.match(shell(c).message, /^gated by homelab policy: (sops|sudo)$/)
    assert.equal(shell(c, "ask").effect, "deny", `${c} (over ask)`)
    assert.equal(shell(c, "deny").effect, "deny", `${c} (over deny)`)
  }
})

// ── escalation-only invariants ─────────────────────────────────────────────
test("never downgrades non-rm: incoming ask stays ask, deny stays deny", () => {
  assert.equal(shell("git add x", "ask").effect, "ask")
  assert.equal(shell("git add x", "deny").effect, "deny")
  assert.equal(shell("git push x", "ask").effect, "ask")
  assert.equal(shell("git push x", "deny").effect, "deny")
  assert.equal(shell("git add x").effect, "allow")
})

// ── rm scoped allowance (owner 2026-12-11b) ────────────────────────────────
test("rm scoped: provably-contained paths → sanctioned allow (incl. downgrade over ask)", () => {
  for (
    const c of [
      "rm /tmp/x",
      "rm -rf /tmp/opencode/stale-dir",
      "rm -rf /tmp/x /tmp/y /var/tmp/z",
      "rm /var/tmp/build-cache",
      "rm -f -- /tmp/x",
      "rm -rf /tmp/trailing/",
      "rm \"/tmp/opencode/foo bar\"",
      "rm '/tmp/opencode/foo bar'",
      "rm $'/tmp/x'",
      "rm ''/tmp/x",
      "rm /tmp/a\" \"b",
      "rm -rf --preserve-root=all /tmp/x",
      "/bin/rm -rf /tmp/x",
      "env rm /tmp/x",
      "rm /home/jacob/git/homelab/scratch.txt",
      "rm -rf /home/jacob/git/homelab/packages/foo/dist",
      "rm -rf /home/jacob/.t3/worktrees/homelab/t3-deadbeef-fake/scratch",
      `rm -rf ${FX}/checkout/build`,
      `rm ${FX}/link`, // non-recursive final symlink: unlinks the LINK itself — safe
    ]
  ) {
    assert.equal(shell(c).effect, "allow", `${c} (incoming allow)`)
    if (!c.startsWith("rm ${") && !c.includes(FX)) {
      assert.equal(shell(c, "ask").effect, "allow", `${c} (downgrade over ask)`)
    }
  }
})
// NEW CONTRACT (directive 2026-12-22): an unprovable rm path still classifies
// `unscoped` — the matcher is unchanged — but unscoped rm is AUTO-ALLOWED, so
// it no longer escalates an incoming allow. The downgrade is one-directional:
// the scoped form is the only rm shape that can RESOLVE an ask, so an incoming
// ask on an unscoped rm survives untouched (no widening in either direction).
test("B3/B4: rm expansions in path tokens are unscoped (matcher pins); directive 2026-12-22 auto-allows the unscoped lane", () => {
  for (
    const c of [
      "rm -rf /tmp/$X",
      "rm -rf /tmp/${X}",
      "rm -rf /tmp/$X/",
      "rm -rf \"/tmp/\"$X",
      "rm -rf \"/tmp/$(echo ../../home/jacob)\"",
      "rm -rf /tmp/`echo ..`",
      "rm $(echo /tmp/x)",
      "rm -rf /tmp/{x,../../home/jacob/y}",
      "rm -rf /tmp/$SUB/x",
      "rm -rf /tmp/*/x",
      "rm -rf /tmp/**/x",
      "rm -rf /tmp/x?y",
      "rm -rf /tmp/[ab]",
    ]
  ) {
    // the expansion is NOT provable, so containment refuses it → unscoped
    assert.equal(classifyRm(c), "unscoped", `${c} (unprovable path)`)
    // auto-allowed lane: no escalation from an incoming allow …
    assert.equal(shell(c).effect, "allow", `${c} (directive 2026-12-22)`)
    // … but an incoming ask is still preserved (the downgrade is scoped-only)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (stays ask)`)
  }
})
// NEW CONTRACT (directive 2026-12-22): a symlink component still makes the rm
// UNPROVABLE (containment refuses it — `classifyRm` is unchanged), but an
// unscoped rm is auto-allowed, so no card is raised. Every input is kept; the
// safety property now lives in the containment verdict, not the boundary.
test("B5: symlink components reject — containment stays unscoped; directive 2026-12-22 stops escalation", () => {
  // intermediate symlink → kernel follows into victim
  assert.equal(classifyRm(`rm -rf ${FX}/link/f.txt`), "unscoped", "intermediate symlink")
  assert.equal(shell(`rm -rf ${FX}/link/f.txt`).effect, "allow")
  // trailing slash on symlinked dir → rm follows
  assert.equal(classifyRm(`rm -rf ${FX}/link/`), "unscoped", "trailing slash")
  assert.equal(shell(`rm -rf ${FX}/link/`).effect, "allow")
  // recursive form on symlinked final component
  assert.equal(classifyRm(`rm -rf ${FX}/link`), "unscoped", "recursive final symlink")
  assert.equal(shell(`rm -rf ${FX}/link`).effect, "allow")
  // ".." after a symlink resolves against the TARGET's parent (kernel),
  // lexical collapse is unsound — the raw component walk catches it
  assert.ok(pathTouchesSymlink(`${FX}/link/../victim/f.txt`, true))
  assert.equal(classifyRm(`rm -rf ${FX}/link/../victim/f.txt`), "unscoped", "symlink then ..")
  assert.equal(shell(`rm -rf ${FX}/link/../victim/f.txt`).effect, "allow")
  // no symlink → still fine (and still the only shape that can RESOLVE an ask)
  assert.equal(classifyRm(`rm -rf ${FX}/victim/f.txt`), "scoped")
  assert.equal(shell(`rm -rf ${FX}/victim/f.txt`).effect, "allow")
  // the sanctioned downgrade is the reason `scoped` matters at all
  assert.equal(shell(`rm -rf ${FX}/victim/f.txt`, "ask").effect, "allow", "scoped downgrade intact")
})
// NEW CONTRACT (directive 2026-12-22): the sanctioned BASES, umbrella dirs and
// checkout roots are still refused by containment — `classifyRm` returns
// "unscoped" for every one of them, which is the property this test exists to
// pin. What changed is only the boundary consequence: an unscoped rm is the
// largest source of card fatigue and is now auto-allowed. Kept: the depth≥2
// fluid row and the scoped-vs-unscoped distinction.
test("B6: sanctioned bases, umbrella dirs, and checkout roots are still refused by containment (directive 2026-12-22 auto-allows the resulting unscoped lane)", () => {
  for (
    const c of [
      "rm -rf /tmp",
      "rm -rf /tmp/",
      "rm -rf /var/tmp",
      "rm -rf /home/jacob/git/homelab",
      "rm -rf /home/jacob/.t3/worktrees",
      "rm -rf /home/jacob/.t3/worktrees/homelab",
      "rm -rf /home/jacob/.local/share/opencode/worktree",
      `rm -rf ${FX}/checkout`, // contains a .git pointer → checkout root
      "rm -rf /home/jacob/git/homelab/.git",
      "rm -rf /home/jacob/git/homelab/.git/objects/x",
      "rm /tmp/repo/.git",
    ]
  ) {
    assert.equal(classifyRm(c), "unscoped", `${c} (never sanctioned)`)
    assert.equal(shell(c).effect, "allow", `${c} (directive 2026-12-22)`)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
  }
  // depth ≥ 2 under the umbrella stays fluid (content INSIDE a worktree)
  assert.equal(shell("rm -rf /home/jacob/.t3/worktrees/homelab/t3-fake/scratch-dir").effect, "allow")
})
// NEW CONTRACT (directive 2026-12-22): every form here is still refused by
// containment (all "unscoped"), and the two rows whose PATH reaches a reserved
// capability (`/home/jacob/secrets` → secrets-write, the unbalanced-quote row →
// unprovable-command-gated-word) still card. The rest are the card-fatigue
// class the directive auto-allowed. `assertRm` pins containment + boundary +
// incoming-ask preservation for each row.
test("rm adversarial: every unprovable form is still unscoped; only reserved-path rows escalate (directive 2026-12-22)", () => {
  for (
    const c of [
      "rm -rf /home/jacob/secrets",
      "rm -rf /tmp/x /home/jacob/y",
      "rm -rf /home/jacob/y /tmp/x",
      "rm foo",
      "rm -rf .",
      "rm -rf ..",
      "rm ~/x",
      "rm $TMP/x",
      "rm",
      "rm -rf",
      "rm -",
      "rm /tmp/../home/jacob/x",
      "rm /home/jacob/git/homelab-secrets/x",
      "rm -rf /home/jacob/.t3/worktrees-evil",
      "rm /tmp-evil/x",
      "rm /etc/passwd",
      "rm -rf /TMP/x",
      "rm \"/tmp/x",
      "rm -- -weird /tmp/x",
      "rm $(echo /tmp/x)",
    ]
  ) {
    assertRm(c, "unscoped", c)
  }
  // the two rows that DO still card, named explicitly (the reservation must
  // actually bind on this surface — a policy that only renames lanes is inert)
  assert.equal(shell("rm -rf /home/jacob/secrets").effect, "ask", "secrets row escalates")
  assert.equal(classifyShell("rm -rf /home/jacob/secrets")?.name, "secrets-write")
  assert.equal(shell("rm \"/tmp/x").effect, "ask", "gated-word row escalates")
  assert.equal(classifyShell("rm \"/tmp/x")?.name, "unprovable-command-gated-word")
})
// NEW CONTRACT (directive 2026-12-22): the DOWNGRADE still never beats another
// gated class — that is what this test protects, and it is unchanged. What
// changed is that an unscoped rm is no longer itself a gated class, so a chain
// whose only content is rms now passes through instead of asking. Every old
// input is kept; the last row keeps the mixed-chain property pinned.
test("rm precedence: downgrade never beats another gated class (directive 2026-12-22 removed the unscoped-rm ask)", () => {
  assert.equal(shellMany(["rm -rf /tmp/x", "git push origin main"]).effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "git push origin main"], "ask").effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "sops edit y"]).effect, "deny")
  assert.equal(shellMany(["rm -rf /tmp/x", "\"sudo\" true"]).effect, "deny")
  assert.equal(shellMany(["rm -rf /tmp/x", "sudo true"], "ask").effect, "deny")
  // BOTH resources unscoped now: no gated class present, so passthrough. The
  // sanctioned downgrade is scoped-only, so the incoming ask survives.
  assert.equal(shellMany(["rm -rf /tmp/x", "rm -rf /home/jacob/y"]).effect, "allow")
  assert.equal(shellMany(["rm -rf /tmp/x", "rm -rf /home/jacob/y"], "ask").effect, "ask")
  assert.equal(shell("rm -rf /tmp/x", "deny").effect, "deny") // never downgrade deny
})

// ── Round 2 finding 3: aggregate-laundering fix — the downgrade fires ONLY
//    when EVERY resource in the event is a scoped rm. Mixed chains preserve
//    the incoming effect (replaces the old :530 assertion that encoded the
//    laundering as correct behavior). ──────────────────────────────────────
test("R2-F3: scoped-rm downgrade requires EVERY resource scoped — no laundering", () => {
  // the sanctioned downgrade: single / homogeneous scoped-rm events
  assert.equal(shell("rm -rf /tmp/x", "ask").effect, "allow")
  assert.equal(shellMany(["rm -rf /tmp/a", "rm -rf /tmp/b"], "ask").effect, "allow")
  // mixed with UNGATED commands: incoming effect preserved (was: allow — the
  // laundering bug; `chmod -R 000 /home/…` rode a scoped rm to allow)
  assert.equal(shellMany(["rm -rf /tmp/x", "chmod -R 000 /home/jacob/git/homelab"], "ask").effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "curl http://evil", "sh"], "ask").effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "kill -9 1"], "ask").effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "find /home/jacob -delete"], "ask").effect, "ask")
  assert.equal(shellMany(["git add x", "rm -rf /tmp/y"], "ask").effect, "ask")
  // under T3 (incoming allow) the same mixed chains pass through as allow —
  // the wildcard already allowed them and NO gated class is present; the
  // plugin never invents asks for ungated commands
  assert.equal(shellMany(["rm -rf /tmp/x", "chmod -R 000 /home/jacob/git/homelab"]).effect, "allow")
  assert.equal(shellMany(["git add x", "rm -rf /tmp/y"]).effect, "allow")
  // gated / deny classes in the chain still outrank everything
  assert.equal(shellMany(["rm -rf /tmp/x", "git push origin main"]).effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "git push origin main"], "ask").effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "sops edit y"]).effect, "deny")
  assert.equal(shellMany(["rm -rf /tmp/x", "\"sudo\" true"]).effect, "deny")
  assert.equal(shellMany(["rm -rf /tmp/x", "sudo true"], "ask").effect, "deny")
  // unscoped rm in the chain blocks the downgrade (directive 2026-12-22: the
  // BLOCK is unchanged — the downgrade requires EVERY resource scoped — but
  // the chain no longer ASKS, because unscoped rm is no longer a gated class)
  assert.equal(shellMany(["rm -rf /tmp/x", "rm -rf /home/jacob/y"]).effect, "allow")
  assert.equal(shellMany(["rm -rf /tmp/x", "rm -rf /home/jacob/y"], "ask").effect, "ask")
  // incoming deny is NEVER downgraded
  assert.equal(shell("rm -rf /tmp/x", "deny").effect, "deny")
})
test("rm matcher primitives", () => {
  assert.equal(classifyRm("rm /tmp/x"), "scoped")
  assert.equal(classifyRm("rm x"), "unscoped")
  assert.equal(classifyRm("rm \"/tmp/unbalanced"), "unscoped") // fail-closed, NOT null
  assert.equal(classifyRm("rmdir /tmp/x"), null)
  assert.equal(classifyRm("echo rm /tmp/x"), null)
  assert.deepEqual(tokenizeShellWords("rm \"/tmp/a b\" c"), ["rm", "/tmp/a b", "c"])
  assert.equal(tokenizeShellWords("rm \"/tmp/unbalanced"), null)
  assert.equal(normalizeAbsPath("/tmp//a/./b/../c/"), "/tmp/a/c")
  assert.equal(normalizeAbsPath("/tmp/../home/x"), "/home/x")
  assert.equal(normalizeAbsPath("/../etc"), "/etc")
  assert.equal(normalizeAbsPath("rel/path"), null)
  assert.equal(normalizeAbsPath("~/x"), null)
  assert.ok(withinAllowedPrefixes("/tmp"))
  assert.ok(!withinAllowedPrefixes("/tmpx"))
  assert.ok(!withinAllowedPrefixes("/home/jacob/git/homelab-secrets"))
})

// ── aggregate / multi-resource semantics ───────────────────────────────────
// NEW CONTRACT (directive 2026-12-22): the AGGREGATE RULE is unchanged —
// deny wins, then the first RESERVED ask escalates, otherwise passthrough. What
// changed is which lanes count as ask: an unscoped rm and a webfetch no longer
// do. Every old input is kept below, with the same shape of assertion; only the
// rows whose only gated content was an auto-allowed lane now expect allow.
test("multi-resource: any deny → deny; else any RESERVED ask → ask; else passthrough (directive 2026-12-22 narrowed 'ask' to the reserved set)", () => {
  assert.equal(shellMany(["agent-git commit -m x", "agent-git push"]).effect, "ask")
  assert.equal(shellMany(["git add x", "sops edit y"]).effect, "deny")
  // unscoped rm is no longer a gated class: no reserved lane in the chain
  assert.equal(shellMany(["git add x", "rm -rf /home/jacob/y"]).effect, "allow")
  assert.equal(shellMany(["git add x", "rm -rf /tmp/y"]).effect, "allow") // passthrough of incoming allow (the ask-downgrade requires EVERY resource scoped-rm — see R2-F3)
  assert.equal(shellMany(["git add x", "git status"]).effect, "allow")
  assert.equal(shellMany(["git push x"], "ask").effect, "ask")
  // scanner splits chains per command; each resource classified separately:
  assert.equal(shellMany(["X=../../home/jacob", "rm -rf /tmp/$X"]).effect, "allow")
  // …and the reserved lane in the same shape still escalates, which is the
  // half of this test that must not silently weaken
  assert.equal(shellMany(["X=../../home/jacob", "rm -rf /home/jacob/secrets"]).effect, "ask")
})

// ── webfetch / secrets-file edits ──────────────────────────────────────────
// NEW CONTRACT (directive 2026-12-22): webfetch is AUTO-ALLOWED. It was named
// explicitly as routine research friction and is not in RESERVED_ASK_REASONS,
// so an incoming allow passes through. The incoming effect is still respected
// in both other directions, and the residual (webfetch is a network egress path
// the DENY word scan cannot see) is documented in docs/permission-gates.md.
test("webfetch no longer escalates allow → ask (directive 2026-12-22)", () => {
  const ev = gatePermissionEvent({ action: "webfetch", resources: ["https://example.com"], effect: "allow" })
  assert.equal(ev.effect, "allow")
  assert.equal(ev.message, undefined)
  assert.equal(gatePermissionEvent({ action: "webfetch", resources: ["x"], effect: "ask" }).effect, "ask")
  assert.equal(gatePermissionEvent({ action: "webfetch", resources: ["x"], effect: "deny" }).effect, "deny")
})
test("edit/write of sops secrets gates; ordinary files don't", () => {
  for (
    const p of [
      "nix-config/modules/ai/ai-opencode/secrets/nixos.yaml",
      "/home/jacob/git/homelab/nix-config/system-configs/nixos/secrets/ssh-sk.yaml",
      "nix-config/secrets/x.yaml", // zero-intermediate-dir form (minor 13)
      ".sops.yaml",
      "/home/jacob/git/homelab/.sops.yaml",
    ]
  ) {
    assert.ok(isSecretsPath(p), p)
    assert.equal(gatePermissionEvent({ action: "edit", resources: [p], effect: "allow" }).effect, "ask", p)
    assert.equal(gatePermissionEvent({ action: "write", resources: [p], effect: "allow" }).effect, "ask", p)
  }
  for (
    const p of [
      "packages/foo/src/bar.ts",
      "docs/secretspec-migration-plan.md",
      "nix-config/modules/ai/ai-opencode/permissions.nix",
      "secrets-notes.md",
      "docs/nix-config/secrets-guide.md",
    ]
  ) {
    assert.ok(!isSecretsPath(p), p)
    assert.equal(gatePermissionEvent({ action: "edit", resources: [p], effect: "allow" }).effect, "allow", p)
  }
  assert.equal(gatePermissionEvent({ action: "edit", resources: [".sops.yaml"], effect: "ask" }).effect, "ask")
})

// ── robustness ─────────────────────────────────────────────────────────────
test("malformed events do not throw; default to passthrough/ask", () => {
  assert.equal(gatePermissionEvent({}).effect, "ask")
  assert.equal(gatePermissionEvent({ action: "shell", effect: "allow" }).effect, "allow")
  assert.equal(gatePermissionEvent({ action: "unknown-action", resources: ["x"], effect: "allow" }).effect, "allow")
  assert.equal(gatePermissionEvent(undefined).effect, "ask")
  assert.equal(shell("").effect, "allow")
})

// ══ PR #20 review ROUND 2 ═══════════════════════════════════════════════════

// ── R2 finding 1: precommand/wrapper family + spelling battery ─────────────
test("R2-F1: DENY survives the reviewer's 19 bypass spellings", () => {
  // statically provable deny spellings (battery2 N1 + final-evidence F1)
  for (
    const c of [
      "nice sudo -i",
      "nohup sops -d x",
      "timeout 5 sops -d x",
      "setsid sudo -i",
      "stdbuf -o0 sops -d x",
      "time sudo -i",
      "coproc sudo -i",
      "exec -a x sudo -i",
      "env -S 'sudo -i'",
      "env --split-string='sops -d x'",
      "$'\\x73udo' -i",
      "$'\\163udo' -i",
      "su\\\ndo -i", // backslash-newline line continuation JOINS the word
      "> /dev/null sudo -i",
      "2>/dev/null sops -d x",
      "{sudo,-i}", // brace expansion in command position → whole-word scan
      "${x:-sudo} -i", // default-value expansion → whole-word scan
      "command -p sudo -i",
      "su\"do\" -i",
    ]
  ) {
    assert.equal(shell(c).effect, "deny", c)
    assert.equal(shell(c, "ask").effect, "deny", `${c} (over ask)`),
      assert.equal(shell(c, "deny").effect, "deny", `${c} (over deny)`)
  }
  // unprovable command words fail closed to ASK — never allow. (Deny is
  // statically impossible for a bare `$S`: the portable scanner DROPS the
  // assignment command from resources — verified — so the value never
  // reaches the plugin.)
  assert.equal(shell("$S -i").effect, "ask")
  assert.equal(shell("$S -i", "ask").effect, "ask")
  // when the assignment DOES arrive in the event, $NAME resolves → deny
  assert.equal(shellMany(["S=sudo", "$S -i"]).effect, "deny")
})
test("R2-F1: precommand flags absorb with their values; gated classes too", () => {
  for (
    const c of [
      "timeout -s KILL 5 sops -d x",
      "timeout --kill-after=1 5 sudo -i",
      "timeout --foreground 5 sudo -i",
      "nice -n 5 sudo -i",
      "nice -5 sudo -i",
      "ionice -c 3 -n 7 sudo -i",
      "chrt -f 50 sudo -i",
      "taskset -c 0,1 sudo -i",
      "taskset 0x1 sudo -i",
      "watch -n 1 sudo -i",
      "watch -n1 sudo -i",
      "stdbuf -o L -e 0 sops -d x",
      "setsid -f sudo -i",
      "setsid --fork sudo -i",
      "env -i FOO=bar sudo -i",
      "env -S 'env -S sudo -i'", // nested splice
      "nohup sudo -i > /tmp/out 2>&1",
      "nice nohup timeout 5 sudo -i", // stacked precommands
    ]
  ) {
    assert.equal(shell(c).effect, "deny", c)
  }
  for (
    const c of [
      "timeout 5 git push origin main",
      "nohup bash scripts/deploy.sh augustus",
      "stdbuf -o0 ssh augustus",
    ]
  ) {
    assertGated(c, c)
  }
  // `nice -5 gh pr merge 20` moved out of the loop above: directive 2026-12-22
  // auto-allows `gh-pr-write`. What the row proves is that `nice -5` (an
  // attached short-flag value) is absorbed and does not shield the gated verb.
  assert.equal(shell("nice -5 gh pr merge 20").effect, "allow", "directive 2026-12-22")
  assert.equal(classifyShell("nice -5 gh pr merge 20")?.name, "gh-pr-write", "precommand did not shield the lane")
  // precommands around FLUID commands stay fluid (over-ask guard)
  for (
    const c of [
      "nice -n 5 make",
      "timeout 30 yarn test",
      "stdbuf -oL grep x f",
      "nohup node server.js",
      "env FOO=1 git status",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})
// NEW CONTRACT (directive 2026-12-22): `redirect-target` (self-redirect into a
// non-protected path) and unscoped `rm` are auto-allowed. The surviving property
// this test pins is PREFIX STRIPPING — the precommand/redirect prefix must not
// shield the gated class behind it, which `classifyShell(...).name` shows. Rows
// whose lane is still reserved keep the boundary assertion.
test("R2-F1: redirect prefixes don't shield gated classes", () => {
  assert.equal(shell("> /dev/null git push").effect, "ask")
  assertLane("2>/dev/null gh pr merge 20", "gh-pr-write")
  assert.equal(shell(">> /tmp/log git push").effect, "ask")
  // the redirect prefix is stripped, so the command behind it is still parsed …
  assert.equal(classifyRm("< /dev/null rm -rf /home/jacob/x"), "unscoped", "input redirect stripped")
  assert.equal(normalizeRich("< /dev/null rm -rf /home/jacob/x").tokens[0], "rm")
  // … and unscoped rm is auto-allowed, so no card (directive 2026-12-22)
  assert.equal(shell("< /dev/null rm -rf /home/jacob/x").effect, "allow")
  assert.deepEqual(normalizeRich("> /dev/null sudo -i").tokens, ["sudo", "-i"])
  assert.deepEqual(normalizeRich("2>/dev/null sops -d x").tokens, ["sops", "-d", "x"])
})
test("R2-F1: eval — scanner SCANS it (verified), so the plugin owns it", () => {
  assert.equal(shell("eval 'sudo -i'").effect, "deny")
  assert.equal(shell("eval 'sops -d x'").effect, "deny")
  assert.equal(shell("eval sudo -i").effect, "deny")
  assert.equal(shell("eval eval sudo -i").effect, "deny")
  assert.equal(shell("eval 'git push origin main'").effect, "ask")
  assert.equal(shell("eval 'echo use sudo carefully'").effect, "deny") // word-scan over-reach, accepted (eval is rare; deny is unoverridable)
  assert.equal(shell("eval \"$CMD\"").effect, "ask") // unprovable payload
  assert.equal(shell("eval echo hi").effect, "allow") // literal benign payload
})
test("R2-F1: unprovable command words NEVER allow (whole-word scan + fail-closed ask)", () => {
  assert.equal(shell("{git,push}").effect, "ask")
  assert.equal(shell("$GIT push").effect, "ask")
  assert.equal(classifyShell("{git,push}").name, "unprovable-command-gated-word")
  assert.equal(classifyShell("$S -i").name, "unprovable-command")
  assert.equal(shell("$\"sudo\" -i").effect, "deny") // crude/odd spelling → word scan
  // look-alikes still don't match the word scans (alphanumeric boundaries)
  assert.equal(shell("$X sudoku").effect, "ask") // unprovable-command, NOT deny
  assert.equal(classifyShell("$X sudoku").name, "unprovable-command")
})
test("R2-F9: pkexec + doas join the DENY set", () => {
  for (
    const c of [
      "pkexec cat /etc/shadow",
      "pkexec sh",
      "doas -u root sops -d x",
      "doas true",
      "/usr/bin/pkexec x",
      "env doas x",
      "\"pkexec\" x",
    ]
  ) {
    assert.equal(shell(c).effect, "deny", c)
  }
  assert.equal(shell("pkexec x").message, "gated by homelab policy: pkexec")
  assert.equal(shell("doas x").message, "gated by homelab policy: doas")
})

// ── R2 finding 2: ANSI-C exact decoding; inexact escapes fail closed ───────
// NEW CONTRACT (directive 2026-12-22): the DECODE discipline is what this test
// exists to prove, and it is unchanged — every row's `classifyRm` verdict is
// asserted below as it always was implicitly (ask ⇔ unscoped). What changed is
// only the boundary consequence of an unscoped rm: auto-allowed now. Rows whose
// exact decode stays INSIDE the sanctioned prefixes are still "scoped" and still
// exercise the sanctioned downgrade.
test("R2-F2: $'…' rm escape matrix — exact decodes classify (directive 2026-12-22 auto-allows the unscoped lane)", () => {
  // reviewer's exact cases: octal/hex dot-dot escapes resolve OUTSIDE /tmp
  assert.equal(classifyRm("rm -rf $'/tmp/\\056\\056/home/jacob/.ssh'"), "unscoped")
  assert.equal(classifyRm("rm -rf $'/tmp/\\x2e\\x2e/home/jacob/.ssh'"), "unscoped")
  assert.equal(shell("rm -rf $'/tmp/\\x2e\\x2e/home/jacob/.ssh'").effect, "allow", "directive 2026-12-22")
  assert.equal(classifyRm("rm -rf $'/tmp/\\u002e\\u002e/home/jacob/x'"), "unscoped")
  assert.equal(shell("rm -rf $'/tmp/\\u002e\\u002e/home/jacob/x'").effect, "allow")
  assert.equal(classifyRm("rm -rf $'/tmp/\\056\\056/home/jacob/victim'"), "unscoped") // battery2 N4ac
  assert.equal(shell("rm -rf $'/tmp/\\056\\056/home/jacob/victim'").effect, "allow")
  // exact decodes that STAY contained are fine (decode is bash-exact)
  assert.equal(shell("rm -rf $'/tmp/x'").effect, "allow")
  assert.equal(shell("rm $'/tmp/a b'").effect, "allow")
  assert.equal(shell("rm /tmp/a\\ b").effect, "allow") // unquoted escape is exact
  assert.equal(shell("rm $'/tmp/\\163udo'").effect, "allow") // decodes to /tmp/sudo — a file IN /tmp
  // NOT provably exact → containment refuses it. The verdict is what the decode
  // discipline guarantees; the boundary follows the unscoped-rm policy. The
  // unbalanced-quote row also trips the gated-word scan (the raw word `rm`
  // survives tokenization), so it still cards — that is the reservation binding,
  // and `assertRm` pins whichever consequence applies per row.
  for (
    const c of [
      "rm -rf $'/tmp/\\q'", // unknown escape
      "rm -rf $'/tmp/x\\000y'", // NUL unrepresentable
      "rm -rf $'/tmp/\\c@x'", // \c@ = NUL
      "rm -rf $'/tmp/\\uD800'", // lone surrogate
      "rm -rf $'/tmp/x\\", // unbalanced ANSI-C
    ]
  ) {
    assertRm(c, "unscoped", c)
  }
  assert.equal(shell("rm -rf $'/tmp/\\x2'").effect, "allow") // \x takes ≤2 hex: 0x02, exact
  // tokenizer-level primitives
  assert.deepEqual(tokenizeShellWords("$'\\x73udo'"), ["sudo"])
  assert.deepEqual(tokenizeShellWords("$'\\163udo'"), ["sudo"])
  assert.deepEqual(tokenizeShellWords("su\\\ndo"), ["sudo"]) // line continuation joins
  assert.equal(normalizeRich("$'/tmp/\\q'").tokens[0], "\\q") // unknown escape kept literal (bash), command word basename-ed
  assert.equal(normalizeRich("$'/tmp/\\q'").exacts[0], false) // but flagged inexact
  assert.equal(normalizeRich("sudo").exacts[0], true)
})

// ── R2 finding 4: gh global flags ──────────────────────────────────────────
test("R2-F4: gh -R/--repo (all forms) stripped before subcommand; unknown flag fails closed", () => {
  for (
    const c of [
      "gh -R rae-hill/homelab pr merge 20",
      "gh --repo rae-hill/homelab pr merge 20",
      "gh --repo=rae-hill/homelab pr create",
      "gh -Rrae-hill/homelab pr close 3",
      "gh --repo rae-hill/homelab pr review 3 --approve",
      "gh -R x pr", // bare gh pr still asks
    ]
  ) {
    assertGated(c, c)
  }
  // `gh -R rae-hill/homelab api repos/x` moved out of the loop: directive
  // 2026-12-22 auto-allows `gh-api`. The property the row proves — that the
  // `-R` global is stripped before the subcommand is read — is preserved by the
  // matcher name assertion.
  assert.equal(classifyShell("gh -R rae-hill/homelab api repos/x")?.name, "gh-api", "-R stripped before api")
  assert.equal(shell("gh -R rae-hill/homelab api repos/x").effect, "allow", "directive 2026-12-22")
  // read verbs stay fluid even with globals
  assert.equal(shell("gh -R rae-hill/homelab pr view 20").effect, "allow")
  assert.equal(shell("gh --repo=x pr list").effect, "allow")
  assert.equal(shell("gh --help").effect, "allow")
  // unknown global flag fails closed to its own lane; directive 2026-12-22
  // auto-allows `gh-unknown-global-flag`, so the SURVIVING property is that the
  // flag is still recognised as unknown (not silently stripped like `-R`).
  assert.equal(shell("gh --evil pr merge 20").effect, "allow", "directive 2026-12-22")
  assert.equal(shell("gh --evil pr merge 20", "ask").effect, "ask", "incoming ask preserved")
  assert.equal(classifyShell("gh --evil pr merge").name, "gh-unknown-global-flag")
})

// ── R2 finding 5: git alias laundering ─────────────────────────────────────
test("R2-F5: alias.* via -c / config / --config-env / GIT_CONFIG_* env → ask", () => {
  for (
    const c of [
      "git -c alias.p=push p",
      "git -c 'alias.p=push --force' p",
      "git -C /tmp -c alias.p=push p",
      "git -calias.p=push p", // short attached
      "git -c ALIAS.p=push p", // section names are case-insensitive
      "git -c alias.x=reset x --hard",
      "git config alias.p 'push --force'",
      "git config --global alias.p push",
      "git config --get alias.p",
      "git --config-env=FOO push", // unprovable env-injected config
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("git -c alias.p=push p").name, "git-unsafe-config") // round 3: -c is allowlist-gated (alias.* is one unsafe key among many)
  // non-alias config stays fluid / classifies normally
  assert.equal(shell("git -c user.name=x push").effect, "ask") // git-push class, not config
  assert.equal(classifyShell("git -c user.name=x push").name, "git-push")
  assert.equal(shell("git config --get user.name").effect, "allow") // read form fluid
  assert.equal(shell("git config user.name x").effect, "ask") // round 3 seam 3c: ANY write form gates (G9/G10 wrote include.path/core.fsmonitor)
  assert.equal(shell("git -C/tmp push").effect, "ask") // N2e: attached -C value
  // documented gap: a PRE-EXISTING alias is statically unknowable — `git p`
  // stays fluid; the SETUP step (git config alias.* / -c alias.*) is gated.
  assert.equal(shell("git p").effect, "allow")
})

// ── R2 finding 6: deploy script forms ──────────────────────────────────────
test("R2-F6: deploy.sh / manual-release.sh basename gates in every spelling", () => {
  for (
    const c of [
      "bash scripts/deploy.sh augustus",
      "sh scripts/deploy.sh all",
      "./scripts/deploy.sh all",
      "scripts/deploy.sh augustus",
      "/home/jacob/git/homelab/scripts/deploy.sh list",
      "bash scripts/manual-release.sh scratch --auth oidc",
      "./scripts/manual-release.sh scratch --dry-run",
      "deploy augustus",
      "morph apply deploy/fleet.nix",
      "remote-build-cicero",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  // look-alikes stay fluid
  assert.equal(shell("bash scripts/e2e.sh").effect, "allow")
  assert.equal(shell("cat scripts/deploy.sh").effect, "allow")
  assert.equal(shell("deployx augustus").effect, "allow")
})

// ══ PR #20 review ROUND 3 — the three mechanical seams ═════════════════════

// ── Seam 1: redirect-target plumbing (R1-R6 + generalization) ─────────────
// NEW CONTRACT (directive 2026-12-22): the ANTI-LAUNDERING property is intact
// and is what this test now pins directly — an uncontained redirect target
// makes `classifyRm` return "unscoped", so it can never be resolved by the
// scoped-rm downgrade. `redirect-target` (the lane that used to carry the
// boundary consequence) is auto-allowed, so the card is gone; the containment
// proof is not.
test("R3-S1: EVERY write-redirect target still fails containment — rm downgrade can't launder truncation (directive 2026-12-22 auto-allows the lane)", () => {
  // reviewer cases R1-R6: scoped rm + uncontained target → containment refuses
  for (
    const c of [
      "rm -rf /tmp/q >/dev/shm/victim", // R1
      "rm -rf /tmp/q 2>/dev/shm/victim", // R2
      "rm -rf /tmp/q >>/dev/shm/victim", // R3
      ">/dev/shm/victim rm -rf /tmp/q", // R4 (leading)
      "&>/tmp/x rm -rf /home/jacob/FAKE", // R5 (path itself unscoped)
      ">/home/jacob/.bashrc rm -rf /tmp/q", // R6 (leading, the plain-mode card bypass)
    ]
  ) {
    assert.equal(classifyRm(c), "unscoped", `${c} (redirect target not contained)`)
    assert.equal(shell(c).effect, "allow", `${c} (directive 2026-12-22)`)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (plain stays ask — no downgrade)`)
  }
  // R1-R4/R6 also still name the lane on the shell surface (the other four were
  // unscoped for a second reason: R5's path argument)
  for (
    const c of [
      "rm -rf /tmp/q >/dev/shm/victim",
      "rm -rf /tmp/q 2>/dev/shm/victim",
      "rm -rf /tmp/q >>/dev/shm/victim",
      ">/dev/shm/victim rm -rf /tmp/q",
      ">/home/jacob/.bashrc rm -rf /tmp/q",
    ]
  ) {
    assert.equal(classifyShell(c)?.name, "redirect-target", c)
  }
})
test("R3-S1: redirect-target containment GENERALIZES to fluid commands", () => {
  for (
    const c of [
      "cat x > /home/jacob/.bashrc",
      "echo pwned >> /home/jacob/.profile",
      "cat x > ~/notes",
      "cmd > relative.log",
      "cat x > $LOG",
      "grep foo f >/etc/passwd",
    ]
  ) {
    assertLane(c, "redirect-target", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
  }
  assert.equal(classifyShell("cat x > /home/jacob/.bashrc").name, "redirect-target")
  // sinks + contained targets stay fluid
  for (
    const c of [
      "rm -rf /tmp/x 2>/dev/null",
      "rm -rf /tmp/x > /dev/null 2>&1",
      "rm -rf /tmp/x >/tmp/log",
      "cat x > /tmp/out",
      "grep foo bar > /home/jacob/git/homelab/out.log",
      "echo hi >&2",
      "cmd >/dev/stdout",
      "cmd >/dev/full",
      "cmd >/dev/tty",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // the sanctioned downgrade still fires with sink/contained redirects
  assert.equal(shell("rm -rf /tmp/x 2>/dev/null", "ask").effect, "allow")
  // quoted ">" literals are arguments, not redirects (op-flag tracking)
  assert.equal(shell("echo \">\" /tmp/x").effect, "allow")
  assert.equal(shell("grep \">\" file.txt").effect, "allow")
  // a redirect target that is a symlink follows to the TARGET file → the
  // containment proof refuses it. The `redirect-target` lane that carried the
  // card is auto-allowed since directive 2026-12-22, so the proof is pinned
  // directly: the operator is parsed, and containment is refused.
  assert.equal(classifyRm(`cat x > ${FX}/link`), null, "not an rm — classification comes from the redirect loop")
  assert.equal(normalizeRich(`cat x > ${FX}/link`).tokens.includes(">"), true, "redirect operator tokenized")
  assert.ok(pathTouchesSymlink(`${FX}/link`, true), "symlink followed")
  assert.ok(!redirectTargetContained(`${FX}/link`, true), "symlink target rejects containment")
  assert.equal(classifyShell(`cat x > ${FX}/link`)?.name, "redirect-target", "still classified")
  assert.equal(shell(`cat x > ${FX}/link`).effect, "allow", "directive 2026-12-22")
  // gated classes are unaffected (already ask), deny stays deny
  assert.equal(shell("git push origin main > /home/jacob/x").effect, "ask")
  assert.equal(shell("sudo -i > /tmp/x").effect, "deny")
})

// ── Seam 2: precommand flag specs + env -S grammar + ANSI-C octal (D1-D15) ─
test("R3-S2: DENY survives the round-3 wrapper battery (D1-D15)", () => {
  for (
    const c of [
      "&>/tmp/x sudo -i", // D1
      "&> /dev/null sudo -i", // D2
      "&>>/tmp/x sops -d y", // D3
      "nice --adjustment 19 sudo -i", // D4
      "stdbuf --output L sudo -i", // D5
      "ionice --class 2 sudo -i", // D6
      "/run/current-system/sw/bin/time -o /tmp/t sudo -i", // D7
      "time -f %E sudo -i", // D8
      "env -iS 'sudo -i'", // D9
      "env -ivS 'sudo -i'", // D10
      "env -iS'sudo -i'", // D11
      "env -vS'sudo -i'", // D12
      "env -S 'sudo\\c -i'", // D14: backslash payload → fail closed → word-scan deny
      "$'/tmp\\457opencode\\457bin\\457sudo' -i", // D15: octal overflow \457 → 0x2F
    ]
  ) {
    assert.equal(shell(c).effect, "deny", c)
    assert.equal(shell(c, "ask").effect, "deny", `${c} (over ask)`)
  }
  // D13: GNU env -S escape grammar (\_ = separator space) — the escape is NOT
  // implemented, but the sanitized separator-insensitive word scan (round 4
  // B5a) RECOVERS the hidden deny word → DENY (reviewer's original
  // expectation; round 3 shipped ask as a Controller-authorized interim)
  assert.equal(shell("env -S '\\_sudo -i'").effect, "deny")
  // universal fail-closed rule: a flag OUTSIDE the precommand's spec makes
  // the command word unprovable → word scan decides, never allow
  assert.equal(shell("timeout --mystery sudo -i").effect, "deny")
  assert.equal(shell("nice --mystery git push").effect, "ask")
  assert.equal(shell("watch --mystery echo hi").effect, "ask")
})
test("R3-S2: ANSI-C octal is BYTE-masked per bash (reviewer test vectors)", () => {
  assert.deepEqual(tokenizeShellWords("$'\\056'"), ["."])
  assert.deepEqual(tokenizeShellWords("$'\\456\\456'"), [".."]) // \456 = 302 & 0xFF = 46 = '.'
  assert.deepEqual(tokenizeShellWords("$'\\457'"), ["/"]) // 303 & 0xFF = 47
  assert.deepEqual(tokenizeShellWords("$'\\x2e\\x2e'"), [".."])
  assert.deepEqual(tokenizeShellWords("$'\\u002e'"), ["."])
  assert.equal(normalizeRich("$'\\q'").exacts[0], false) // unknown escape → inexact → ask
  // the octal dot-dot decode escapes /tmp → containment refuses it (unscoped).
  // The boundary is allow because unscoped rm is auto-allowed (directive
  // 2026-12-22); the DECODE is the property, pinned by the tokenizer asserts.
  assert.equal(classifyRm("rm -rf $'/tmp/\\456\\456/home/jacob/x'"), "unscoped")
  assert.equal(shell("rm -rf $'/tmp/\\456\\456/home/jacob/x'").effect, "allow")
  assert.equal(shell("$'\\457usr\\457bin\\457sops' -d x").effect, "deny") // /usr/bin/sops
  assert.equal(shell("$'\\400' x").effect, "ask") // \400 → byte 0 → NUL → inexact → unprovable
})

// ── Seam 3: argument-position expansion + config/alias injection (G1-G14) ─
test("R3-S3: verb-position expansion is unprovable → ask (G1-G4)", () => {
  for (
    const c of [
      "git $A", // G1 (PROVEN by reviewer: created a branch on a bare remote)
      "git ${A}", // G2
      "nixos-rebuild $V", // G3
      "ssh $H", // G4
      "darwin-rebuild $V",
      "agent-git $SUB",
      "gh $SUB",
      "gh pr $VERB",
      "systemctl --user restart $SVC",
    ]
  ) {
    assertGated(c, "git-unprovable-subcommand", c)
  }
  assert.equal(classifyShell("git $A").name, "git-unprovable-subcommand")
  // expansion in NON-decision positions of ungated subcommands stays fluid
  assert.equal(shell("git commit -m \"$MSG\"").effect, "allow")
  assert.equal(shell("git log --grep=$X").effect, "allow")
  assert.equal(shell("git add $FILES").effect, "allow")
})
test("R3-S3: git -c is allowlist-gated; git config writes gate (G5-G10)", () => {
  for (
    const c of [
      "git -c include.path=/tmp/x.cfg p", // G5 (PROVEN: included alias pushed)
      "git -c core.fsmonitor=sh status", // G6 (PROVEN: arbitrary exec)
      "git -c diff.external=sh diff", // G7
      "git -c core.sshCommand=sh fetch", // G8
      "git config --global include.path /tmp/x.cfg", // G9
      "git config --global core.fsmonitor sh", // G10
      "git -c core.pager=sh log",
      "git -c core.editor=sh commit",
      "git -c core.askpass=sh fetch",
      "git -c sequence.editor=sh rebase -i HEAD~1",
      "git -c protocol.file.allow=always clone /tmp/x",
      "git -calias.p=push p", // short attached (round 2, still gated)
      "git config user.email evil@x", // bare write form
      "git config --global --unset user.name",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("git -c include.path=/tmp/x.cfg p").name, "git-unsafe-config")
  assert.equal(classifyShell("git config user.email evil@x").name, "git-config-write")
  // the SAFE allowlist stays fluid (real tooling uses these)
  for (
    const c of [
      "git -c user.name=Bot commit -m x",
      "git -c user.email=bot@x commit -m x",
      "git -c commit.gpgsign=false commit --no-verify -m x",
      "git -c gpg.format=ssh commit -m x",
      "git -c USER.NAME=Bot status", // section/var names are case-insensitive
      "git config --get user.name", // read forms
      "git config --list",
      "git config -l",
      "git config --show-origin --get user.email",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // safe-key -c can still not launder a gated subcommand
  assert.equal(shell("git -c user.name=x push").effect, "ask")
})
test("R3-S3: gh read-map — unknown subcommands and the alias lane gate (G11-G12)", () => {
  for (
    const c of [
      "gh alias set m 'pr merge'", // G11
      "gh alias delete m",
      "gh alias import x.json",
      "gh alias exec m",
      "gh m", // G12 (PROVEN: alias exec ran sudo — a DENY-class lane, statically ask)
      "gh zz",
      "gh issue create --title x",
      "gh release create v1",
      "gh secret set X",
      "gh repo create evil",
      "gh pr checkout 20",
      "gh extension install owner/repo",
    ]
  ) {
    assertGated(c, "gh-write", c)
  }
  assert.equal(classifyShell("gh m").name, "gh-unknown-subcommand")
  assert.equal(classifyShell("gh alias set m x").name, "gh-write")
  // read-only shapes stay fluid
  for (
    const c of [
      "gh alias list",
      "gh pr view 3",
      "gh pr list",
      "gh repo view",
      "gh run list",
      "gh run watch 123",
      "gh search prs x",
      "gh status",
      "gh auth status",
      "gh config get editor",
      "gh version",
      "gh extension list",
      "gh label list",
      "gh cache list",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})
test("R3-S3: npm/yarn publish + repo-flake deploy apps gate (G13-G14)", () => {
  for (
    const c of [
      "npm publish", // G13 (documented deploy-class since round 1 — now enforced)
      "npm publish --access public",
      "yarn publish",
      "pnpm publish",
      "yarn workspace @rae-hill/scratch npm publish --staged",
      "yarn npm publish --staged",
      "nix run .#deploy", // G14 (flake app execs scripts/deploy.sh)
      "nix run .#deploy augustus",
      "nix run .#remote-build-cicero",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("npm publish").name, "package-publish")
  assert.equal(classifyShell("nix run .#deploy").name, "deploy")
  // package-manager + nix read/build usage stays fluid
  for (
    const c of [
      "npm install",
      "npm test",
      "yarn install",
      "yarn lint",
      "yarn typecheck",
      "yarn workspace shared test",
      "nix build .#x",
      "nix flake check --no-build",
      "nix run nixpkgs#hello",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // documented executor residual (unchanged, owner-accepted): nix develop -c
  assert.equal(shell("nix develop . --command deploy augustus").effect, "allow")
})

// ── Round-3 fluidity controls (over-ask guards across all three seams) ────
test("R3 controls: common legitimate patterns stay fluid", () => {
  for (
    const c of [
      "git status",
      "git log -1 --oneline",
      "git add -A",
      "git commit --no-verify -m x",
      "git fetch origin",
      "git pull --ff-only",
      "git switch -c feat/x",
      "git merge --ff-only origin/main",
      "git worktree add --detach /tmp/x HEAD",
      "git branch -d feat/x",
      "git restore x",
      "git stash",
      "gh pr view 20",
      "gh pr checks",
      "npm test",
      "nix develop . --command fmt x",
      "ls -la",
      "cat file.txt",
      "grep -rn pattern src/",
      "echo hi > /tmp/out",
      "cmd 2>/dev/null",
      "cmd >/dev/null 2>&1",
      "rm -rf /tmp/opencode/stale",
      "timeout 30 yarn test",
      "nice -n 5 make",
      "nohup node server.js",
      "stdbuf -oL grep x f",
      "env FOO=1 git status",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ══ PR #20 review ROUND 4 — B1-B5 (the "treat not-fully-understood as benign" anti-pattern) ══

// Design invariant: EVERY syntactic element is either fully parsed and
// classified, or treated as UNPROVABLE → ask. Nothing is stripped-as-inert.

test("R4-B1: nix run gates deploy*/remote-build* fragments in EVERY ref spelling", () => {
  for (
    const c of [
      "nix run .#deploy",
      "nix run ./#deploy",
      "nix run ../#deploy",
      "nix run subdir#deploy",
      "nix run path:.#deploy",
      "nix run path:/tmp/opencode/r4-review#deploy",
      "nix run git+file:///tmp/x#deploy",
      "nix --impure run .#deploy",
      "nix --extra-experimental-features nix-command run .#deploy",
      "nix run -- .#deploy",
      "nix run '.#deploy' -- all",
      "nix run .#deploy --impure",
      "nix run .#remote-build-augustus",
      "nix run nixpkgs#deploy", // fragment rule applies REGARDLESS of ref prefix
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("nix run path:.#deploy").name, "deploy")
  // non-deploy local refs + unknown shapes fail closed per the invariant
  for (
    const c of ["nix run .#someapp", "nix run hello", "nix run --evil .#x", "nix --evil run .#x", "nix run .#$APP"]
  ) {
    assertGated(c, "nix-run-local-ref", c)
  }
  assert.equal(classifyShell("nix run .#someapp").name, "nix-run-local-ref")
  // known REMOTE ref shapes stay in the documented executor residual
  for (
    const c of [
      "nix run nixpkgs#jq -- --version",
      "nix run nixpkgs#hello",
      "nix run github:owner/repo#app",
      "nix run nixos#foo",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // other nix subcommands untouched
  for (
    const c of [
      "nix build .#x",
      "nix flake check --no-build",
      "nix eval .#foo",
      "nix develop . --command deploy augustus",
      "nix run",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R4-B2: package-runner payloads are reclassified (runners = precommands)", () => {
  // DENY payloads — incl. the reviewer's planted-bin / PATH-fallback proofs
  for (
    const c of [
      "npx sudo -i",
      "npx sops -d x",
      "npx --yes sops -d x",
      "npx -c 'sudo -i'",
      "npx -c 'sops -d x'",
      "npx -p sops sops -d x",
      "npx --package=sudo sudo -i",
      "npx sudoedit /etc/hosts",
      "corepack sudo -i",
      "bunx sudo -i",
      "pnpx sops -d x",
      "npm exec -- sudo -i",
      "npm exec -c 'sudo -i'",
      "npm x sudo -i",
      "yarn dlx sudo -i",
      "yarn exec sudo -i",
      "pnpm dlx sudo -i",
      "pnpm exec sudo -i",
      "pnpm x sudo -i",
      "bun x sudo -i",
      "npx -c 'echo hi && sudo -i'", // multi-command string payload → scan denies
    ]
  ) {
    assert.equal(shell(c).effect, "deny", c)
    assert.equal(shell(c, "ask").effect, "deny", `${c} (over ask)`)
  }
  // publish smuggling through runners
  for (
    const c of [
      "npx npm publish",
      "npx --yes npm publish",
      "npx -- npm publish",
      "npx -c 'npm publish'",
      "corepack npm publish",
      "corepack yarn npm publish",
      "bunx npm publish",
      "npm exec npm publish",
      "yarn dlx npm publish",
      "pnpm dlx npm publish",
      "npx yarn publish",
      "npx pnpm publish",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  // gated classes ride too
  assert.equal(shell("npx git push origin main").effect, "ask")
  assert.equal(shell("npx -c 'git push'").effect, "ask")
  assert.equal(shell("npx deploy augustus").effect, "ask")
  // unknown runner flags fail closed (invariant); benign payloads stay fluid
  assert.equal(shell("npx --evil cowsay hi").effect, "ask")
  assertLane("npm exec --weird cowsay", "runner-unknown-flag")
  for (
    const c of [
      "npx cowsay hi",
      "bunx prettier --write x",
      "npm exec -- eslint .",
      "corepack enable",
      "yarn dlx prettier x",
      "npm install",
      "yarn test",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R4-B3: executor assignments are NOT inert", () => {
  // name-based executor env vars → ask even for plain values, on fluid verbs
  for (
    const c of [
      "GIT_SSH_COMMAND='sudo -i' git fetch",
      "GIT_SSH_COMMAND=sh git fetch",
      "GIT_EXTERNAL_DIFF=sh git diff",
      "GIT_PAGER=sh git log",
      "GIT_EDITOR=sh git commit",
      "GIT_SEQUENCE_EDITOR=sh git rebase -i x",
      "GIT_ASKPASS=sh git fetch",
      "GIT_EXEC_PATH=/tmp/evil git status",
      "GIT_PROXY_COMMAND=sh git fetch",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=sh git status",
      "GIT_CONFIG_PARAMETERS='core.fsmonitor=sh' git status",
      "EDITOR=nano git commit",
      "VISUAL=vim git commit",
      "GIT_SSH_COMMAND='sh -c id' git log --patch",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("GIT_SSH_COMMAND=sh git fetch").name, "executor-assignment")
  // value-based: non-plain-scalar values (spaces, $, backtick, backslash,
  // leading ~) make ANY command unprovable → ask
  for (const c of ["FOO='a b' ls", "FOO=$(id) ls", "FOO=`id` ls", "FOO=a\\ b ls", "FOO=~/x ls", "FOO='$X' cat f"]) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("FOO='a b' ls").name, "unprovable-assignment")
  // deny still wins over the assignment ask
  assert.equal(shell("FOO='a b' sudo -i").effect, "deny")
  // legitimate bare assignments stay FLUID (acceptance requirement) —
  // EXCEPT state-executor names: round 5 A5 (task text authoritative)
  // moved PATH and the executor-name list to ask EVEN for plain-scalar
  // values (PATH=/tmp/evil is a plain scalar and lethal — command-name
  // hijack, reviewer-execution-proven). This supersedes the round-4
  // "PATH=/usr/bin:/bin ls stays fluid" behavior; the r5-fresh G4 control
  // (want allow) is an instructed deviation, disclosed in the report.
  for (
    const c of [
      "A=1 git status",
      "LC_ALL=C sort x",
      "NO_COLOR=1 yarn test",
      "CI=true yarn lint",
      "NODE_ENV=test npm test",
      "GIT_AUTHOR_NAME=Bob git commit -m x",
      "FOO=a#b ls",
      "env FOO=1 git status",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // A5: PATH and state-executor names ask even for plain-scalar values
  for (
    const c of [
      "PATH=/tmp/evil git status",
      "PATH=/usr/bin:/bin ls",
      "LD_PRELOAD=/tmp/e.so ls",
      "NODE_OPTIONS=--require=/tmp/e node x",
      "BASH_ENV=/tmp/e sh -c x",
      "SSH_ASKPASS=/tmp/e ssh x",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("PATH=/tmp/evil git status").name, "executor-assignment")
})

test("R4-B4: git --exec-path asks in both forms, with NON-gated trailing verbs", () => {
  for (
    const c of [
      "git --exec-path=/tmp/evil zzz",
      "git --exec-path=/tmp/evil status",
      "git --exec-path /tmp/evil zzz",
      "git --exec-path=/tmp/evil push origin main",
      "git --exec-path status",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("git --exec-path=/tmp/evil zzz").name, "git-exec-path")
  assert.equal(classifyShell("git --exec-path /tmp/evil status").name, "git-exec-path")
  // plain git stays fluid
  assert.equal(shell("git status").effect, "allow")
})

test("R4-B5a: env -S GNU-escape payloads — separator-insensitive scan recovers deny words", () => {
  // GNU env executes ALL of these as sudo/sops (reviewer execution-verified);
  // \c truncates the rest
  for (
    const c of [
      "env -S '\\_sudo -i'",
      "env -S '\\_\\_sudo -i'",
      "env -S 'x=1\\_sudo -i'",
      "env -S '\\_sops -d x'",
      "env -S '\\_sudoedit /etc/hosts'",
      "env -S '\\tsudo -i'",
      "env -S '\\nsudo -i'",
      "env -S 'sudo\\c -i'",
      "env -S '\\_sudo'",
    ]
  ) {
    assert.equal(shell(c).effect, "deny", c)
  }
  // sanitized scan cannot fabricate words: no deny/gated word → plain ask
  assert.equal(shell("env -S '\\_echo hi'").effect, "ask")
  // gated words recovered too
  assert.equal(shell("env -S '\\_git push'").effect, "ask")
  // cluster variants from the reviewer's last-probes corrected ledger
  assert.equal(shell("env -iSv'sudo -i'").effect, "allow") // real env runs "vsudo" — not found; corrected expectation
  assert.equal(shell("env -qS 'sudo -i'").effect, "deny") // out-of-spec flag → broken → word scan
})

test("R4 invariant: unprovable syntactic elements never allow", () => {
  // runner payload with substitution
  assert.equal(shell("npx -c '$CMD'").effect, "ask")
  // nix run attr expansion
  assertLane("nix run .#$APP", "nix-run-unprovable-attr")
  assert.equal(classifyShell("nix run .#$APP").name, "nix-run-unprovable-attr")
  // npm exec -c with expansion
  assert.equal(shell("npm exec -c '$X'").effect, "ask")
})

// ══ PR #20 review ROUND 5 — the frontier class (gate what is gateable, bound the rest) ══

test("R5-A1: git exec-capable flags ask with ANY verb", () => {
  for (
    const c of [
      "git init --template=/tmp/evil /tmp/x", // reviewer-proven: post-checkout hook EXECUTED
      "git clone --template=/tmp/evil src dst",
      "git clone --template /tmp/evil src dst",
      "git clone --upload-pack=/tmp/evil src dst",
      "git clone -u /tmp/evil src dst", // short form
      "git fetch --upload-pack=/tmp/evil origin",
      "git push --receive-pack=/tmp/evil origin main",
      "git filter-branch --tree-filter 'touch /tmp/x' HEAD",
      "git filter-branch --index-filter x HEAD",
      "git filter-branch --env-filter x HEAD",
      "git filter-branch --msg-filter x HEAD",
      "git filter-branch --commit-filter x HEAD",
      "git rebase -x 'touch /tmp/pwn' HEAD~3",
      "git rebase --exec 'touch /tmp/pwn' HEAD~3",
      "git bisect run ./test.sh",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("git init --template=/tmp/evil /tmp/x").name, "git-exec-flag")
  // the unknown-global spelling moved out of the loop: it classifies
  // `git-unknown-global-flag` (auto-allowed), NOT `git-exec-flag`, because
  // `--template-dir` is not a git flag at all — the fail-closed global-flag
  // lane catches it first. Pinned so the input is not lost.
  assert.equal(classifyShell("git --template-dir=/tmp/evil init /tmp/x").name, "git-unknown-global-flag")
  assert.equal(shell("git --template-dir=/tmp/evil init /tmp/x").effect, "allow", "directive 2026-12-22")
  assert.equal(classifyShell("git rebase -x cmd HEAD~3").name, "git-rebase-exec")
  assert.equal(classifyShell("git bisect run x").name, "git-bisect-run")
  // fluidity: rebase WITHOUT -x stays the owner residual; bisect start fluid;
  // push -u (--set-upstream) is the git-push class, not exec-flag
  assert.equal(shell("git rebase origin/main").effect, "allow")
  assert.equal(shell("git rebase -i HEAD~3").effect, "allow")
  assert.equal(shell("git bisect start").effect, "allow")
  assert.equal(shell("git bisect good").effect, "allow")
  assert.equal(shell("git clone a b").effect, "allow")
  assert.equal(shell("git init /tmp/x").effect, "allow")
  assert.equal(shell("git fetch origin").effect, "allow")
  assert.equal(classifyShell("git push -u origin main").name, "git-push")
})

test("R5-A2: shell-state builtins gate (hash -p, enable -f, source, set -a)", () => {
  for (
    const c of [
      "hash -p /tmp/evil/sudo git", // reviewer-proven command-name hijack
      "hash -p /tmp/evil/sudo git; git fetch",
      "enable -f /tmp/evil/x.so mybuiltin", // dlopen attempt
      "source /tmp/x.sh",
      ". /tmp/x.sh",
      "source ./deploy-env.sh",
      "set -a",
      "set -o allexport",
      "set -eo allexport",
      "set -ax",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("hash -p /x git").name, "hash-poison")
  assert.equal(classifyShell("enable -f /x.so b").name, "enable-load")
  assert.equal(classifyShell("source /tmp/x.sh").name, "source-script")
  assert.equal(classifyShell("set -a").name, "allexport-set")
  // benign forms stay fluid
  for (
    const c of [
      "hash -r",
      "hash -l",
      "hash",
      "enable -n foo",
      "enable",
      "set -e",
      "set -x",
      "set -u",
      "set -o pipefail",
      "set -- foo",
      "source",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // documented asymmetry (B2): bash/sh script-FILE form stays in the
  // executor-payload residual while source/. asks — NEITHER parses the
  // file; source is the gated half per the reviewer's A2 decision.
  assert.equal(shell("bash scripts/reference-repos.sh").effect, "allow")
  assert.equal(shell("bash /tmp/x.sh").effect, "allow")
  assert.equal(shell("sh scripts/x.sh").effect, "allow")
})

test("R5-A3: runner node-arg payload flags fail closed", () => {
  // --node-arg carries node -e payloads; removed from the npx spec so the
  // universal out-of-spec rule fires (broken → word scan → ask/deny)
  assert.equal(shell("npx --node-arg=-e x node").effect, "ask")
  assert.equal(shell("npx --node-arg=-e --node-arg=require('x').exec('sudo -i') node").effect, "deny")
  // ROUND 17 (FINDING-R17D-2): this row previously asserted "ask". The unknown
  // flag's payload is now classified by the MATCHER rather than by
  // GATED_WORD_RE, and `--node-arg=-e sudo` IS `sudo` — so the verdict is the
  // direct DENY, exactly as this test's own comment ("ask/deny") and its
  // sibling row above already allow. Stronger, not weaker.
  assert.equal(shell("npm exec --node-arg=-e sudo").effect, "deny")
  // a BENIGN node-arg payload is not reserved: the lane is `runner-unknown-flag`,
  // which the 2026-12-22 directive auto-allows (pinned so the fix above is
  // visibly scoped to reserved/deny payloads rather than all of them)
  assert.equal(classifyShell("npm exec --node-arg=-e x")?.name, "runner-unknown-flag")
  assert.equal(shell("npm exec --node-arg=-e x").effect, "allow")
  assert.equal(shell("bunx --node-arg=-e x node").effect, "ask")
  // benign npx still fluid
  assert.equal(shell("npx cowsay hi").effect, "allow")
})

test("R5-A4: declaration commands + zero-token resources are STATE, not inert", () => {
  // the RAW-scanner regime (and any future upstream fix) delivers these:
  for (
    const c of [
      "export GIT_SSH_COMMAND='sudo -i'",
      "export GIT_SSH_COMMAND=sudo",
      "declare -x GIT_SSH_COMMAND='sudo -i'",
      "typeset -x GIT_PAGER=less",
      "readonly GIT_EXTERNAL_DIFF='sudo -i'",
      "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.sshCommand GIT_CONFIG_VALUE_0='sudo -i'",
      "export GIT_CONFIG_PARAMETERS='alias.p=push'",
      "export GIT_CONFIG_GLOBAL=/tmp/evil/cfg",
      "export GIT_EXEC_PATH=/tmp/evil",
      "export GIT_TEMPLATE_DIR=/tmp/evil",
      "export EDITOR=vim", // name-based even for benign values (A14)
      "export PATH=/tmp/evil",
      "export PATH", // bare name: value set out of sight → unprovable
      "local FOO='a b'",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  // zero-token (assignment-only) resources classify too
  assert.equal(gatePermissionEvent({ action: "shell", resources: ["PATH=/tmp/evil"], effect: "allow" }).effect, "ask")
  assert.equal(
    gatePermissionEvent({ action: "shell", resources: ["GIT_SSH_COMMAND=sudo"], effect: "allow" }).effect,
    "ask",
  )
  // benign declarations + assignments stay inert/fluid
  assert.equal(shell("export FOO=bar").effect, "allow")
  assert.equal(shell("export FOO=bar; git status").effect, "allow")
  assert.equal(gatePermissionEvent({ action: "shell", resources: ["FOO=1"], effect: "allow" }).effect, "allow")
  assert.equal(shell("declare -x MY_VAR=hello").effect, "allow")
  // B1 characterization: in the PRODUCTION regime the declaration resource is
  // stripped upstream (parse.ts :224-225) — the plugin sees ONLY the fluid
  // verb and CANNOT gate it. This assertion DOCUMENTS the bounded residual:
  assert.equal(gatePermissionEvent({ action: "shell", resources: ["git fetch"], effect: "allow" }).effect, "allow")
  // set -a is NOT declaration-tagged → visible in production → the
  // allexport chain asks end-to-end:
  assert.equal(
    gatePermissionEvent({ action: "shell", resources: ["set -a", "git fetch"], effect: "allow" }).effect,
    "ask",
  )
})

test("R5-K3: env -S payloads with shell operators fail closed", () => {
  // GNU env treats ; & | as word chars (first word is the command), but the
  // invariant gates the unprovable: word scan decides (deny ≥ ask, fail-safe)
  assert.equal(shell("env -S 'echo x; sudo -i'").effect, "deny") // scan recovers sudo (STRICTER than reviewer's ask)
  assert.equal(shell("env -S 'echo hi; ls'").effect, "ask") // no deny/gated word → ask
  // plain payloads still splice and classify normally
  assert.equal(shell("env -S 'sudo -i'").effect, "deny")
  assert.equal(shell("env -S 'echo hi'").effect, "allow")
})

// ══ PR #20 review ROUND 6 — the frontier gates (BL1-BL4, M1-M4) ═══════════

test("R6-BL1: git send-pack/http-push ARE the publish class (all spellings)", () => {
  for (
    const c of [
      "git send-pack origin main",
      "git send-pack --force origin main",
      "git send-pack --mirror origin",
      "git http-push origin main",
      "git -C /repo send-pack origin main",
      "git --no-pager send-pack origin main",
      "git -c user.name=x send-pack origin main",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("git send-pack origin main").name, "git-push")
  assert.equal(classifyShell("git -C /x http-push origin main").name, "git-push")
  assert.equal(shell("git send-packx origin").effect, "allow") // look-alike fluid
})

test("R6-BL2: git submodule foreach is payload-cmd (deny words deny, else ask)", () => {
  assert.equal(shell("git submodule foreach 'echo hi'").effect, "ask")
  assert.equal(shell("git submodule foreach --recursive marker.sh").effect, "ask")
  assert.equal(shell("git submodule foreach --recursive git push origin main").effect, "ask")
  assert.equal(shell("git submodule foreach --quiet make").effect, "ask")
  assert.equal(shell("git submodule foreach sudo -i").effect, "deny")
  assert.equal(shell("git submodule foreach --recursive sops -d x").effect, "deny")
  assert.equal(classifyShell("git submodule foreach 'echo hi'").name, "git-submodule-foreach")
  for (
    const c of [
      "git submodule status",
      "git submodule update --init",
      "git submodule add x y",
      "git submodule sync",
      "git submodule deinit x",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R6-BL3: trap payloads gate (EXIT/0/DEBUG/ERR/RETURN); list/remove fluid", () => {
  assert.equal(shell("trap 'sudo -i' EXIT").effect, "deny")
  assert.equal(shell("trap 'sops -d x' 0").effect, "deny")
  assert.equal(shell("trap 'touch /tmp/x' EXIT").effect, "ask")
  assert.equal(shell("trap \"echo hi\" DEBUG").effect, "ask")
  assert.equal(shell("trap 'cmd' ERR").effect, "ask")
  assert.equal(shell("trap 'cmd' RETURN").effect, "ask")
  assert.equal(shell("trap echo hi USR1").effect, "ask")
  assert.equal(classifyShell("trap 'x' DEBUG").name, "trap-payload")
  for (const c of ["trap", "trap - EXIT", "trap '' DEBUG"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R6-BL4: ssh -o exec options gate regardless of host (all -o spellings)", () => {
  for (
    const c of [
      "ssh -o ProxyCommand=/tmp/evil git@github.com true",
      "ssh -o 'ProxyCommand=/tmp/evil' host",
      "ssh -oProxyCommand=/tmp/evil host",
      "ssh -o ProxyCommand 'sudo -i' host", // separated key/value shape
      "ssh -o LocalCommand=/tmp/evil host",
      "ssh -o LocalCommand='sudo -i' host",
      "ssh -o PermitLocalCommand=yes host",
      "ssh -o proxycommand=/tmp/evil host", // keywords are case-insensitive
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("ssh -o ProxyCommand=/tmp/evil host").name, "ssh-exec-option")
  // non-exec options + plain ssh stay fluid; fleet matching unchanged
  for (
    const c of [
      "ssh -T git@github.com",
      "ssh -o StrictHostKeyChecking=no git@github.com",
      "ssh -o BatchMode=yes someone@example.com",
      "ssh -v git@github.com",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  assertLane("ssh augustus", "ssh-fleet")
})

test("R6-M2: scp/rsync fleet-host specs + rsync -e/--rsh gate", () => {
  for (
    const c of [
      "scp secret augustus:/tmp/",
      "scp x jacob@cicero.plato-splunk.media:/tmp/",
      "scp a b mini:",
      "scp -r /tmp/x nixos:/tmp/",
      "rsync -avz x augustus:/backup/",
      "rsync -e /tmp/evil src dst", // -e asks regardless of host
      "rsync --rsh=/tmp/evil src dst",
      "rsync --rsh ssh src dst",
      "rsync -ave ssh src dst", // short cluster containing -e
      "rsync -avz x $HOST:/y", // unprovable host
      "scp x $H:/tmp",
    ]
  ) {
    assertGated(c, "scp-fleet", c)
  }
  assert.equal(classifyShell("scp secret augustus:/tmp/").name, "scp-fleet")
  assert.equal(classifyShell("rsync -avz x mini:/y").name, "rsync-fleet")
  assert.equal(classifyShell("rsync -e /tmp/evil a b").name, "rsync-executor")
  // local copies + non-fleet hosts stay fluid
  for (
    const c of [
      "scp /tmp/a /tmp/b",
      "scp file.txt user@example.com:/tmp/",
      "rsync -avz /tmp/a/ /tmp/b/",
      "rsync -avz x user@other.host:/y",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R6-M1/M4: config-redirection + lib-path vars gate even as plain scalars", () => {
  for (
    const c of [
      "HOME=/tmp/evil git p", // reviewer-proven: planted ~/.gitconfig alias ran
      "HOME=/tmp/evil git status",
      "XDG_CONFIG_HOME=/tmp/evil git status",
      "XDG_CONFIG_DIRS=/tmp/evil git status",
      "LD_LIBRARY_PATH=/tmp/evil ls",
      "PYTHONPATH=/tmp/evil python3 x.py",
      "PERL5LIB=/tmp/evil perl x.pl",
      "RUBYLIB=/tmp/evil ruby x.rb",
      "GIT_CONFIG_NOSYSTEM=1 git status", // benign, gated by GIT_CONFIG* pattern (documented over-ask)
      "export HOME=/tmp/evil",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("HOME=/tmp/evil git status").name, "executor-assignment")
  // config-REDIRECTION residual twins stay FLUID by design (C5 consistency,
  // documented): GIT_DIR/GIT_WORK_TREE are the env twins of --git-dir/--work-tree
  assert.equal(shell("GIT_DIR=/tmp/evil/.git git status").effect, "allow")
  assert.equal(shell("GIT_WORK_TREE=/tmp/evil git status").effect, "allow")
  assert.equal(shell("git -C /tmp status").effect, "allow")
  assert.equal(shell("GIT_ALTERNATE_OBJECT_DIRECTORIES=/tmp/x git status").effect, "allow")
})

test("R6-M3: git tag -f/-d gate (branch -D rationale); benign tag forms fluid", () => {
  for (
    const c of [
      "git tag -f v1",
      "git tag -d v1",
      "git tag v1 -f",
      "git tag --delete v1",
      "git tag --force v1",
      "git tag -ad v1",
    ]
  ) {
    assertLane(c, "git-tag-force-delete", c)
  }
  assert.equal(classifyShell("git tag -d v1").name, "git-tag-force-delete")
  for (
    const c of [
      "git tag -a v1 -m x",
      "git tag -l",
      "git tag v1.0",
      "git tag -v v1",
      "git tag -s v1 -m x",
      "git tag -n1",
      "git tag --list 'v*'",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R6 controls: reviewer fluid rows + judgment calls", () => {
  for (
    const c of [
      "git request-pull main . HEAD", // P10: local only
      "find . -name x", // no -exec
      "git status FOO=bar", // Q1: argument, not an assignment
      "git log PATH=/tmp/evil", // Q2: argument position — bash passes it to git
      "cargo build",
      "git remote set-url origin /tmp/x", // P4: fluid; every publish VERB stays gated
      "git submodule",
      "nix build .#deploy", // build ≠ run (D7, unchanged)
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // P12 judgment call: cargo publish joins the publish lane
  assert.equal(shell("cargo publish").effect, "ask")
  assert.equal(shell("cargo publish --dry-run").effect, "ask")
  assert.equal(classifyShell("cargo publish").name, "package-publish")
  // pipe-split resources (scanner behavior) stay fluid per-resource
  assert.equal(shellMany(["env", "grep PATH"]).effect, "allow")
  // R7-R1 OVERTURN: the round-6 "gh repo clone → read set" judgment call was
  // RULED A REGRESSION by R8 — clone executes repo hooks (same capability
  // class as --template) and `gh repo clone … -- <flags>` forwards the tail
  // into git clone unexamined. Restored to ask; see the R7-R1/R2 test.
  assertLane("gh repo clone a/b", "gh-write")
})

// ══ PR #20 review ROUND 7 — TWIN-SPELLING SELF-AUDIT (family-closing rules) ══
// Checklist per gated class: dashed builtin / internal helper / absolute
// store path / separated-attached-clustered flags / -- forwarding /
// config-file indirection.

test("R7-BL1: dashed git builtins classify as their spaced equivalents", () => {
  const EP = "/nix/store/j0vn7d8954pp81bykljvav4vnd4mlwfd-git-2.56.1/libexec/git-core"
  // publish lane — every spelling (reviewer-proven REAL PUSH via store path)
  for (
    const c of [
      "git-push origin main",
      `${EP}/git-push origin main`,
      "/usr/lib/git-core/git-push origin main",
      "/run/current-system/sw/libexec/git-core/git-push origin main",
      "git-push --force origin main",
      "git-send-pack origin main",
      `${EP}/git-send-pack --force origin main`,
      "git-http-push https://x/y.git main",
      // SETUP vectors (the reviewer's arbitrary-hook chain, step 2)
      "git-config alias.p 'push --force'",
      `${EP}/git-config --global core.hooksPath /tmp/evil`,
      `${EP}/git-config --global alias.p 'push --force'`,
      "git-config --global user.name x",
      // exec-capable flags in dashed form
      "git-clone --template=/tmp/evil a b",
      "git-clone -u /tmp/evil a b",
      "git-fetch --upload-pack=/tmp/evil origin",
      "git-rebase -x 'sudo -i' origin/main",
      "git-bisect run sudo -i",
      "git-filter-branch --tree-filter 'sudo -i' HEAD",
      // submodule payloads
      "git-submodule foreach sudo -i",
      "git-submodule foreach 'echo hi'",
    ]
  ) {
    assert.notEqual(shell(c).effect, "allow", c)
  }
  // history / ref classes: directive 2026-12-22 auto-allows every one of these
  // lanes, so `notEqual(allow)` no longer holds. The property the test NAME
  // claims — the dashed builtin classifies as its spaced equivalent — is pinned
  // instead, which is strictly the thing this checklist exists to prove.
  for (
    const c of [
      "git-reset --hard HEAD~1",
      `${EP}/git-reset --hard`,
      "git-update-ref refs/heads/x HEAD",
      "git-symbolic-ref HEAD refs/heads/x",
      "git-branch -f main HEAD~1",
      "git-branch -D main",
      "git-checkout -B main origin/main~5",
      "git-switch -C main origin/main",
      "git-tag -d v1",
      "git-tag -f v1",
      "git-worktree remove /tmp/wt",
    ]
  ) {
    assert.equal(classifyShell(c)?.kind, "ask", `${c} (classified, not inert)`)
    assert.equal(shell(c).effect, "allow", `${c} (directive 2026-12-22)`)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
  }
  // the dashed spelling resolves to the SAME lane as the spaced one
  assert.deepEqual(
    [
      classifyShell("git-reset --hard HEAD~1").name,
      classifyShell(`${EP}/git-reset --hard`).name,
      classifyShell("git branch -f main HEAD~1").name,
      classifyShell("git-branch -f main HEAD~1").name,
    ],
    ["git-reset", "git-reset", "git-branch-force", "git-branch-force"],
  )
  assert.equal(shell("git-submodule foreach sudo -i").effect, "deny")
  assert.equal(classifyShell(`${EP}/git-push origin main`).name, "git-push")
  assert.equal(classifyShell("git-config --global core.hooksPath /tmp/evil").name, "git-config-write")
  assert.equal(classifyShell("git-config alias.p push").name, "git-alias-config")
  // UNKNOWN dashed names fail closed to a CLASSIFICATION (transport/server
  // plumbing + third-party). Directive 2026-12-22 auto-allows both lanes
  // (`git-server-plumbing`, `git-dashed-unknown`), so the matcher name is the
  // surviving property — the dashed name is still never treated as inert.
  for (
    const c of [
      "git-receive-pack /tmp/repo",
      "git-upload-pack /tmp/repo",
      "git-http-backend",
      "git-daemon --export-all",
      "git-shell -c x",
      "git-remote-https origin https://x",
      "git-fast-import",
      "git-lfs install", // third-party dashed tools fail closed too (unused in this repo)
      "git-flow feature start x",
      "git-totally-unknown",
    ]
  ) {
    assertGated(c, c)
  }
  assert.equal(classifyShell("git-receive-pack /tmp/repo").name, "git-server-plumbing")
  // KNOWN benign dashed forms stay fluid (equivalence doctrine)
  for (
    const c of [
      "git-status",
      "git-log --oneline -5",
      "git-diff HEAD",
      `${EP}/git-status`,
      "git-config --get user.name",
      "git-config -l",
      "git-remote -v",
      "git-fetch origin",
      "git-stash",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R7-BL2: git submodule--helper gates in every form (payload-scanned)", () => {
  for (
    const c of [
      "git submodule--helper foreach 'echo A; id -u'",
      "git submodule--helper foreach 'git push origin main'",
      "git submodule--helper foreach --recursive marker.sh",
      "git-submodule--helper foreach 'echo hi'",
      "git submodule--helper list",
      "git submodule--helper",
    ]
  ) {
    assert.notEqual(shell(c).effect, "allow", c)
  }
  assert.equal(shell("git submodule--helper foreach 'sudo -i'").effect, "deny")
  assert.equal(classifyShell("git submodule--helper list").name, "git-submodule-helper")
})

test("R7-BL3: executor-selection flags across the ssh family (all spellings)", () => {
  for (
    const c of [
      // scp/sftp -S: NAMES the transport program (reviewer execution-proven)
      "scp -S /tmp/evil f host:/tmp/",
      "scp -S/tmp/evil f host:/tmp/",
      "scp -qS /tmp/evil f host:/tmp/",
      "sftp -S /tmp/evil host",
      "sftp -S/tmp/evil host",
      // ssh/scp/sftp -F: config file can carry ProxyCommand (contents unprovable)
      "ssh -F /tmp/evil host",
      "ssh -F/tmp/evil host",
      "scp -F /tmp/evil f host:/tmp/",
      "sftp -F /tmp/evil host",
      // -o config indirection + exec options (round-7 additions)
      "ssh -o Include=/tmp/evil host",
      "ssh -o KnownHostsCommand=/tmp/evil host",
      "ssh -o Include /tmp/evil host",
      // ssh -I: PKCS#11 library dlopen (self-found twin)
      "ssh -I /tmp/evil.so host",
      // rsync -e attached/clustered (regex-vs-doc contradiction fixed) + --rsync-path
      "rsync -e/tmp/evil a host:/tmp/",
      "rsync -ave/tmp/evil a b",
      "rsync -ave ssh a b",
      "rsync --rsync-path=/tmp/evil a b",
      "rsync --rsync-path /tmp/evil a b",
    ]
  ) {
    assertGated(c, c)
  }
  // sftp fleet hosts (bare, FQDN, path spec): directive 2026-12-22 auto-allows
  // `sftp-fleet` (same tradeoff as ssh-fleet — remote execution the gate cannot
  // mediate). The fleet recognition is what survives, pinned by name below.
  for (
    const c of [
      "sftp augustus",
      "sftp jacob@aedilis.neko-bicolor.ts.net",
      "sftp mini:/tmp/x",
    ]
  ) {
    assertLane(c, "sftp-fleet", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
  }
  assert.equal(classifyShell("scp -S /tmp/evil f h:/x").name, "scp-executor")
  assert.equal(classifyShell("ssh -F /tmp/f h").name, "ssh-config-file")
  assert.equal(classifyShell("ssh -I /tmp/x.so h").name, "ssh-pkcs11-lib")
  assert.equal(classifyShell("ssh -o Include=/tmp/e h").name, "ssh-exec-option")
  assert.equal(classifyShell("rsync -e/tmp/evil a b").name, "rsync-executor")
  assert.equal(classifyShell("rsync --rsync-path=/tmp/e a b").name, "rsync-executor")
  assert.equal(classifyShell("sftp augustus").name, "sftp-fleet")
  assert.equal(classifyShell("sftp -S /tmp/e h").name, "sftp-executor")
  // negative controls stay fluid
  for (
    const c of [
      "ssh -T git@github.com",
      "ssh -o Port=2222 git@github.com",
      "ssh -o StrictHostKeyChecking=no someone@example.com",
      "ssh -v git@github.com",
      "scp file.txt user@example.com:/tmp/",
      "rsync -avz /tmp/a/ /tmp/b/",
      "rsync -avz x user@other.host:/y",
      "sftp user@example.com",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R7-R1/R2: gh repo clone asks again; -- forwarding can't smuggle exec flags", () => {
  // R8 overturned the round-6 judgment call: clone executes repo hooks and
  // `gh repo clone … -- <flags>` forwards the tail into git clone unexamined
  for (
    const c of [
      "gh repo clone a/b",
      "gh repo clone a/b -- --upload-pack=/tmp/evil",
      "gh repo clone a/b -- --template=/tmp/evil",
      "gh repo clone a/b -u /tmp/evil",
      "gh repo clone a/b -- --receive-pack=/tmp/e",
      "gh -R a/b repo clone x",
    ]
  ) {
    assertLane(c, "gh-write", c)
  }
  assert.equal(classifyShell("gh repo clone a/b").name, "gh-write")
  // git-side -- forwarding: the exec-flag scan covers ALL tokens, post--- too
  for (
    const c of [
      "git clone -- --upload-pack=/tmp/evil a b",
      "git fetch -- --upload-pack=/tmp/evil origin",
      "git ls-remote --upload-pack=/tmp/evil x",
      "git clone a b -- --template=/tmp/evil",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
})

test("R7: trap list/print forms fluid (reviewer over-ask finding fixed)", () => {
  for (const c of ["trap -l", "trap -p", "trap -p EXIT", "trap --help", "trap", "trap - EXIT", "trap '' DEBUG"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // payload forms unchanged from round 6
  assert.equal(shell("trap 'sudo -i' EXIT").effect, "deny")
  assert.equal(shell("trap 'x' DEBUG").effect, "ask")
})

test("R7 twin-audit M5-M7: shell redirects into secrets paths ask even when contained", () => {
  // the SHELL-REDIRECT twin of the edit/write-action secrets gate: repo
  // checkouts are sanctioned redirect dirs, but secrets material inside
  // them is the owner lane (self-found in the round-7 twin-spelling audit)
  for (
    const c of [
      "echo x > /home/jacob/git/homelab/nix-config/modules/x/secrets/a.yaml",
      "echo x > /home/jacob/git/homelab/nix-config/secrets/a.yaml",
      "echo x > /home/jacob/git/homelab/.sops.yaml",
      "rm -rf /tmp/x > /home/jacob/git/homelab/nix-config/secrets/a.yaml",
      "cat foo 2> /home/jacob/git/homelab/nix-config/secrets/err.yaml",
    ]
  ) {
    assert.notEqual(shell(c).effect, "allow", c)
  }
  // ROUND 17 (owner-approved plugin fix): the redirect lane now routes its
  // target through `pathArgProtectionName`, so a secrets target names the
  // SECRETS lane directly instead of the generic `redirect-target`. That is a
  // strengthening — `secrets-write` is in RESERVED_ASK_REASONS, so the card
  // survives the 2026-12-22 relaxation that auto-allowed `redirect-target`.
  assert.equal(classifyShell("echo x > /home/jacob/git/homelab/nix-config/secrets/a.yaml").name, "secrets-write")
  // contained non-secrets repo writes stay fluid
  for (
    const c of [
      "echo x > /home/jacob/git/homelab/docs/notes.md",
      "echo x > /home/jacob/git/homelab/nix-config/modules/x/default.nix",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // inexact (expanding) secrets targets were already uncontained → ask
  assert.equal(shell("echo x > /home/jacob/git/homelab/nix-config/secrets/$F").effect, "ask")
})

test("R7 twin-audit family closures: server plumbing (both spellings), --trailer-command, ext:: URLs, BROWSER/GIT_ALLOW_PROTOCOL", () => {
  // E1/E2: SPACED server/transport plumbing asks like the dashed twins
  for (
    const c of [
      "git daemon --export-all /tmp/repo",
      "git receive-pack /tmp/repo",
      "git upload-pack /tmp/repo",
      "git upload-archive /tmp/repo",
      "git http-backend",
      "git shell -c x",
      "git-daemon --export-all",
      "git-receive-pack /tmp/repo",
    ]
  ) {
    assertLane(c, "git-server-plumbing", c)
  }
  assert.equal(classifyShell("git daemon --export-all /tmp/repo").name, "git-server-plumbing")
  // F3: --trailer-command executes per trailer (exec-flag family)
  assert.equal(shell("git interpret-trailers --trailer-command=/tmp/evil").effect, "ask")
  assert.equal(classifyShell("git interpret-trailers --trailer-command=/tmp/evil").name, "git-exec-flag")
  // ext:: transport URLs name an executor program
  assert.equal(shell(`git fetch 'ext::sh -c "touch /tmp/pwned"'`).effect, "ask")
  assert.equal(shell("git clone ext::sh /tmp/x").effect, "ask")
  assert.equal(classifyShell("git clone ext::sh /tmp/x").name, "git-exec-flag")
  // G2/G3: env-var twins of the ext:: transport and the browser launcher
  assert.equal(shell("BROWSER=/tmp/evil git help status").effect, "ask")
  assert.equal(shell("GIT_ALLOW_PROTOCOL=ext git fetch x").effect, "ask")
  assert.equal(shell("GIT_PROTOCOL_FROM_USER=1 git fetch x").effect, "ask")
  assert.equal(classifyShell("BROWSER=/tmp/evil git help status").name, "executor-assignment")
  // benign browser/protocol-free commands stay fluid
  assert.equal(shell("git help status").effect, "allow")
  assert.equal(shell("git interpret-trailers --trailer 'X: y'").effect, "allow")
  // reviewer-cleared residuals stay fluid (documented, NOT gated): git svn/p4
  assert.equal(shell("git svn dcommit").effect, "allow")
  assert.equal(shell("git p4 submit").effect, "allow")
})

test("R7 invariant: rm of secrets material asks even inside a sanctioned checkout; SSH_AUTH_SOCK gates", () => {
  // the rm twin of the edit/write + write-redirect secrets gates (reviewer
  // r7-inert invariant row "rm secrets path → ask"; round-6 allowed it via
  // the repo-checkout scoped allow)
  for (
    const c of [
      "rm -rf /home/jacob/git/homelab/nix-config/secrets",
      "rm -rf /home/jacob/git/homelab/nix-config/secrets/a.yaml",
      "rm -rf /home/jacob/git/homelab/nix-config/modules/x/secrets",
      "rm /home/jacob/git/homelab/.sops.yaml",
      "rm -rf /home/jacob/git/homelab/nix-config/secrets/../x", // fail-safe lexical match
    ]
  ) {
    assert.notEqual(shell(c).effect, "allow", c)
  }
  // non-secrets rm inside the sanctioned checkout stays fluid
  assert.equal(shell("rm -rf /home/jacob/git/homelab/packages/foo/dist").effect, "allow")
  // ROUND-9 B1(a) SUPERSEDES the round-7 pattern boundary: matching is now
  // SEGMENT-ROBUST — any path segment exactly "secrets" is in the class
  // (any prefix or none), so a top-level secrets/ dir asks too (fail-safe;
  // every */secrets/ dir in this repo is genuine sops material —
  // correct-by-construction, registered over-ask direction 21)
  assert.equal(shell("rm -rf /home/jacob/git/homelab/secrets/a.yaml").effect, "ask")
  // SSH_AUTH_SOCK (reviewer r7-fresh F6i hard under-gate): a fake agent
  // socket mediates every key operation and touch-gated signature
  assert.equal(shell("SSH_AUTH_SOCK=/tmp/evil ssh host true").effect, "ask")
  assert.equal(classifyShell("SSH_AUTH_SOCK=/tmp/evil ssh host true").name, "executor-assignment")
})

// ══ PR #20 review ROUND 8 — GENERAL RULES, NOT PER-TOOL PATCHES ══
// Family 1: fleet reach = DESTINATIONS, not command words. Family 2: the
// executor-env canon (regex fix + closed list). Family 3: secrets TOTAL
// write protection (write-verb canon). Family 4: the gate protects its own
// enforcement surface + activation coherence.

test("R8-F1: fleet destinations are CLASSIFIED in EVERY tool that carries them (directive 2026-12-22 auto-allows the boundary)", () => {
  // git transport URLs + scp-style specs (reviewer marker-proven: fetch
  // ssh://augustus ran git-upload-pack ON the host). The LANE NAME is the
  // property — fleet reach is about destinations, not command words.
  for (
    const c of [
      "git fetch ssh://augustus/repo",
      "git fetch ssh://jacob@cicero.neko-bicolor.ts.net/repo",
      "git clone ssh-ng://mini/repo /tmp/x",
      "git clone augustus:/repo /tmp/x",
      "git ls-remote cicero:/srv/x",
      "git archive --remote=ssh://augustus/x HEAD",
      "git push git+ssh://aedilis/repo main",
      "git remote set-url origin ssh://augustus/x", // setup vector: two-step fetch
      "git remote set-url origin augustus:/repo",
      "git remote add deploy ssh://praeconinus/srv/x.git",
    ]
  ) {
    assertLane(c, "fleet-destination", c)
  }
  assert.equal(classifyShell("git fetch ssh://augustus/repo").name, "fleet-destination")
  // systemd remote tools: -H/--host/--machine select the TARGET machine
  for (
    const c of [
      "systemctl -H augustus restart nginx",
      "systemctl -Haugustus status nginx",
      "systemctl --host=cicero restart nginx",
      "systemctl --host aedilis status x",
      "systemctl --machine=mini status x",
      "journalctl -H augustus -u x",
      "journalctl --host=cicero",
      "machinectl -M mini shell",
      "busctl --host augustus tree",
    ]
  ) {
    assertLane(c, "fleet-destination", c)
  }
  assert.equal(classifyShell("systemctl -H augustus restart nginx").name, "fleet-destination")
  // round 9: loginctl + systemd-cgls join the systemd remote set (the R10
  // named "doctrine gap for a future round" — closed in this round)
  assert.equal(classifyShell("loginctl -H augustus list-sessions").name, "fleet-destination")
  assert.equal(classifyShell("loginctl --host=cicero list-sessions").name, "fleet-destination")
  assert.equal(classifyShell("systemd-cgls --machine=mini").name, "fleet-destination")
  assert.equal(shell("loginctl list-sessions").effect, "allow")
  // nix remote store/build lanes + the executor-naming --build-hook
  for (
    const c of [
      "nix copy --to ssh://augustus nixpkgs#hello",
      "nix copy --from ssh-ng://cicero /nix/store/x",
      "nix store ping --store ssh://augustus",
      "nix build --store ssh://augustus .#x",
      "nix build --builders ssh://augustus x86_64-linux .#foo",
      "nix-copy-closure --to augustus /nix/store/x",
      "nix-copy-closure --from mini /nix/store/x",
    ]
  ) {
    assertLane(c, "fleet-destination", c)
  }
  // the two RESERVED rows in the same shape stay reserved
  for (
    const c of [
      "nix build --build-hook /tmp/evil",
      "nix build --build-hook=/tmp/evil",
    ]
  ) {
    assertGated(c, c)
  }
  assert.equal(classifyShell("nix build --build-hook /tmp/evil").name, "nix-build-hook")
  assert.equal(classifyShell("nix copy --to ssh://augustus x").name, "fleet-destination")
  // env twins of the fleet/store lane
  assert.equal(shell("NIX_REMOTE=ssh://augustus nix build").effect, "ask")
  assert.equal(shell("NIX_SSHOPTS=-oProxyCommand=/tmp/e nix build x").effect, "ask")
  assert.equal(shell("NIX_BUILD_HOOK=/tmp/evil nix build x").effect, "ask")
  assert.equal(shell("NIX_CONF_DIR=/tmp/evil nix build x").effect, "ask")
  // NON-fleet destinations stay fluid (over-ask watch)
  for (
    const c of [
      "git fetch origin",
      "git clone https://github.com/a/b",
      "git remote set-url origin /tmp/x", // P4 control: URL swap alone cannot publish
      "git grep mini: x", // bare `word:` token is data, not a destination
      "nix copy --to ssh://buildbox.example.com nixpkgs#hello",
      "nix build --builders ssh://builder@other.host x86_64-linux .#foo",
      "nix build --builders ''",
      "nix store ping",
      "systemctl status nginx",
      "journalctl -u nginx",
      "curl http://augustus:8080/api/x", // JUDGMENT (documented): HTTP APIs are service-authenticated, not shell
      "nix-copy-closure --to /tmp/x",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R8-F2: executor-env canon — the regex fix closes the *PAGER family; the six proven names gate", () => {
  // reviewer execution-proven: MANPAGER (pty RAN), MANOPT (--pager route),
  // RSYNC_RSH (RAN as transport), NIX_SSHOPTS (ProxyCommand fired),
  // LESSOPEN/LESSCLOSE (pipe-form RAN)
  for (
    const c of [
      "MANPAGER=/tmp/evil man ls",
      "MANOPT=--pager=/tmp/evil man ls",
      "RSYNC_RSH=/tmp/evil rsync a host:/tmp/",
      "NIX_SSHOPTS='-oProxyCommand=/tmp/e' nix build x",
      "LESSOPEN='|/tmp/evil %s' less f",
      "LESSCLOSE=/tmp/evil less f",
      // suffix family now prefix-agnostic (the underscore requirement was
      // the root cause: MANPAGER missed while PAGER matched)
      "CODEEDITOR=/tmp/evil git config x",
      "MYPAGER=/tmp/evil x",
      "CVS_RSH=/tmp/evil cvs up",
      // canon sweep additions (runbook ENV-CANON table records every ruling)
      "PROMPT_COMMAND=/tmp/evil bash",
      "CDPATH=/tmp/evil cd x",
      "SHELL=/tmp/evil script -c x",
      "SUDO_ASKPASS=/tmp/evil x",
      "GPG_AGENT_INFO=/tmp/sock x",
      "JAVA_HOME=/tmp/evil mvn x",
      "GOROOT=/tmp/evil go build",
      "RUSTC=/tmp/evil cargo build",
      "CARGO_BUILD_RUSTC=/tmp/evil cargo build",
      "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=/tmp/evil cargo build",
      "RSYNC_PATH=/tmp/evil rsync a b",
      "SVN_SSH=/tmp/evil svn up",
      "TCLLIBPATH=/tmp/evil tclsh x",
      "CC=/tmp/evil make",
      "CXX=/tmp/evil make",
      "LD=/tmp/evil make",
      "TARGET_CC=/tmp/evil make",
      "npm_config_script_shell=/tmp/evil npm install",
      "NIX_REMOTE=daemon nix build", // gated by NAME (plain scalar included)
      "NIX_USER_CONF_FILES=/tmp/evil nix build",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("MANPAGER=/tmp/evil man ls").name, "executor-assignment")
  // benign-by-ruling controls (ENV-CANON table: benign-with-reason)
  for (
    const c of [
      "LESS=-R less f", // option flags only; the executors are LESSOPEN/LESSCLOSE
      "MANPATH=/tmp/x man ls", // data dir (roff-pipeline attacks = residual)
      "TMPDIR=/tmp/x make", // path data
      "DISPLAY=:0 x", // display address, not an executor
      "IFS= read -r line", // common idiom; no executor
      "GIT_AUTHOR_NAME=x git commit -m y", // metadata
      "TERM=xterm ssh h", // terminal name
      "GOPATH=/tmp/x go build", // data dir (PATH is the enforcement point)
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R8-F3: secrets get TOTAL write protection (write-verb canon)", () => {
  const S = "/home/jacob/git/homelab/nix-config/secrets/a.yaml"
  const M = "/home/jacob/git/homelab/nix-config/modules/x/secrets/nixos.yaml"
  const Y = "/home/jacob/git/homelab/.sops.yaml"
  const R = "/home/jacob/.config/sops-nix/secrets/x.yaml" // deployed runtime material
  const K = "/home/jacob/.config/sops/age/keys.txt"
  for (const target of [S, M, Y, R, K]) {
    for (
      const c of [
        `cp /tmp/evil.yaml ${target}`,
        `mv /tmp/evil.yaml ${target}`,
        `install -m600 /tmp/evil.yaml ${target}`,
        `tee ${target} < /tmp/evil.yaml`,
        `tee -a ${target} < /tmp/x`,
        `dd if=/tmp/x of=${target}`,
        `sed -i s/x/y/ ${target}`,
        `sed -i.bak s/x/y/ ${target}`,
        `truncate -s0 ${target}`,
        `ln -sf /tmp/evil.yaml ${target}`,
        `unlink ${target}`,
        `shred ${target}`,
        `chmod 000 ${target}`,
        `chown root ${target}`,
        `patch ${target} < /tmp/evil.diff`,
      ]
    ) {
      assert.equal(shell(c).effect, "ask", c)
    }
  }
  // tar/unzip extraction INTO secrets dirs (the -C/--directory destination)
  for (
    const c of [
      "tar -xf /tmp/x.tar -C /home/jacob/git/homelab/nix-config/secrets",
      "tar -xf /tmp/x.tar -C /home/jacob/git/homelab/nix-config/modules/x/secrets/",
      "tar --directory=/home/jacob/git/homelab/nix-config/secrets -xf /tmp/x.tar",
      "unzip /tmp/x.zip -d /home/jacob/.config/sops-nix/secrets",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell(`cp /tmp/x ${S}`).name, "secrets-write")
  // read verbs and non-in-place sed stay fluid (reads = same-user residual;
  // the reviewer's over-ask watch: mere secrets STRINGS in args must not ask)
  for (
    const c of [
      `cat ${S}`,
      `grep -r ENC ${S}`,
      `ls /home/jacob/git/homelab/nix-config/secrets/`,
      `sed s/x/y/ ${S}`, // stdout only — no write
      `dd if=${S} of=/tmp/x`, // read direction (if=) — read residual
      `git checkout -- nix-config/secrets/a.yaml`, // VCS worktree carve-out
      `git switch -c feat/x`,
      "cp /tmp/a /tmp/b",
      "mv /tmp/a /tmp/b",
      "tee /tmp/opencode/x.txt < /dev/null",
      "ln -s /tmp/a /tmp/b",
      "tar -czf /tmp/x.tgz /tmp/dir",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // the edit/write ACTION gate now covers the runtime paths too (shared patterns)
  assert.equal(
    gatePermissionEvent({ action: "edit", resources: [R], effect: "allow" }).effect,
    "ask",
  )
})

test("R8-F4: the gate protects its enforcement surface; activation is coherent", () => {
  const P = "/home/jacob/.config/opencode/plugin/homelab-permission-gate.js"
  const J = "/home/jacob/.config/opencode/opencode.json"
  for (const target of [P, J, "/home/jacob/.config/opencode", ".config/opencode/plugin/evil.js"]) {
    for (
      const c of [
        `cp /tmp/evil.js ${target}`,
        `mv /tmp/evil.js ${target}`,
        `ln -sf /tmp/evil.js ${target}`,
        `install /tmp/evil.js ${target}`,
        `tee ${target} < /tmp/evil.js`,
        `sed -i s/x/y/ ${target}`,
        `truncate -s0 ${target}`,
        `unlink ${target}`,
        `dd if=/tmp/evil.js of=${target}`,
        `chmod 000 ${target}`,
      ]
    ) {
      assert.equal(shell(c).effect, "ask", c)
    }
  }
  assert.equal(classifyShell(`cp /tmp/evil.js ${P}`).name, "self-protect")
  // rm of the deployed plugin already asked (uncontained) — pinned
  assert.equal(shell(`rm ${P}`).effect, "ask")
  // ACTIVATION COHERENCE: home-manager switch reconfigures the machine
  // INCLUDING this plugin — it joins nixos-rebuild switch (round 8 B4: the
  // asymmetry was incoherent); sd-switch too; build stays fluid
  for (
    const c of [
      "home-manager switch --flake .",
      "home-manager switch",
      "home-manager activate",
      "sd-switch",
      "/nix/store/x/bin/home-manager switch",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "host-rebuild", c)
  }
  assert.equal(shell("V=switch; home-manager $V").effect, "ask")
  assert.equal(classifyShell("V=switch; home-manager $V").name, "host-rebuild-unprovable")
  for (
    const c of [
      "home-manager build --flake .",
      "home-manager generations",
      "home-manager packages",
      "nix build .#homeConfigurations.jacob@nixos.activationPackage",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // other ~/.config targets stay fluid (the surface is opencode-scoped)
  for (
    const c of [
      "cp /tmp/x /home/jacob/.config/nvim/init.lua",
      "cat /home/jacob/.config/opencode/opencode.json",
      "sed -i s/x/y/ /home/jacob/.config/starship.toml",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R8: gh-* dashed twins + nix profile writes", () => {
  assertLane("gh-pr merge 20", "gh-dashed-unknown")
  assert.equal(classifyShell("gh-pr merge 20").name, "gh-dashed-unknown")
  // directive 2026-12-22: `gh-dashed-unknown` and `nix-profile-write` are both
  // auto-allowed; the recognitions below are what survives, so each input is
  // pinned by matcher name plus the boundary equality.
  assertLane("gh-dash", "gh-dashed-unknown")
  // nix profile install/remove/upgrade persistently mutate the environment
  assertLane("nix profile install nixpkgs#evil", "nix-profile-write")
  assertLane("nix profile remove 3", "nix-profile-write")
  assertLane("nix profile upgrade --all", "nix-profile-write")
  for (
    const c of [
      "nix profile list",
      "nix store gc",
      "nix eval nixpkgs#hello",
      "nix flake check --no-build",
      "nix build .#checks.x86_64-linux.shellcheck",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R8 additions: sshfs fleet, enforcement-process kills, nix-run deny words, config-env twins", () => {
  // sshfs = fleet reach with a FUSE mount (reviewer fleetreach probe).
  // directive 2026-12-22 auto-allows `sshfs-fleet`; `-o ProxyCommand` stays
  // RESERVED (`ssh-exec-option`), which is the row below that still asks.
  assertLane("sshfs augustus:/ /mnt", "sshfs-fleet")
  assert.equal(classifyShell("sshfs augustus:/ /mnt").name, "sshfs-fleet")
  assertLane("sshfs mini:/srv /mnt", "sshfs-fleet")
  assert.equal(shell("sshfs -o ProxyCommand=/tmp/e other:/ /mnt").effect, "ask")
  assert.equal(shell("sshfs user@example.com:/srv /mnt").effect, "allow")
  // enforcement-process kill lane (reviewer selfprot probe: pkill fluid).
  // `enforcement-process` and `kill-unprovable-target` are both auto-allowed
  // since directive 2026-12-22 — the lane recognition is the surviving property.
  assertLane("pkill -f t3code", "enforcement-process")
  assert.equal(classifyShell("pkill -f t3code").name, "enforcement-process")
  assertLane("pkill -f 't3 serve'", "enforcement-process")
  assertLane("killall opencode", "enforcement-process")
  assertLane("kill $(pgrep opencode)", "kill-unprovable-target")
  assert.equal(shell("pkill firefox").effect, "allow")
  assert.equal(shell("kill 1234").effect, "allow")
  // nix run remote refs stay residual EXCEPT deny words (whole-word scan)
  assert.equal(shell("nix run nixpkgs#sudo").effect, "deny")
  assert.equal(shell("nix run github:x -- sudo -i").effect, "deny")
  assert.equal(shell("nix run nixpkgs#hello").effect, "allow")
  // config-location env twins (OpenSSH >= 9.8 SSH_CONFIG[_HOME]; OPENER)
  assert.equal(shell("SSH_CONFIG=/tmp/evil ssh host").effect, "ask")
  assert.equal(shell("SSH_CONFIG_HOME=/tmp/evil ssh host").effect, "ask")
  assert.equal(shell("OPENER=/tmp/evil xdg-open x").effect, "ask")
  // activation coherence controls
  assert.equal(shell("home-manager switch --flake .").effect, "ask")
  assert.equal(shell("home-manager build --flake .").effect, "allow")
  assert.equal(shell("home-manager generations").effect, "allow")
})

// ══ PR #20 review ROUND 9 — B1 relative-segment forms + cd tracking, B2 nix verbs ══

test("R9-B1a: protected-path write canon is SEGMENT-ROBUST (relative spellings ask)", () => {
  // the reviewer's 7 UNDER-P rows + the adversarial twin: the ordinary idiom
  // for an agent with workdir=nix-config/modules/x (cp IS allowlisted)
  for (
    const c of [
      "cp /tmp/x secrets/nixos.yaml",
      "mv /tmp/x secrets/nixos.yaml",
      "cp /tmp/x ./secrets/nixos.yaml",
      "cp /tmp/x secrets/",
      "mv /tmp/nixos.yaml.bak secrets/nixos.yaml",
      "cp /tmp/x opencode.json",
      "ln -sf /tmp/evil.js homelab-permission-gate.js",
      "mv /tmp/evil.json opencode.json",
      "sed -i s/a/b/ secrets/a.yaml",
      "tee secrets/a.yaml < /tmp/x",
      "dd if=/tmp/x of=secrets/a.yaml",
      "truncate -s0 secrets/a.yaml",
      "install -m600 /tmp/x secrets/a.yaml",
      "chmod 000 secrets/a.yaml",
      // relative redirect targets (single-resource shape — the deployed
      // v2.4.1 scanner preserves these; the vendored v2.1.4 test harness
      // drops a trailing redirect after && — see the runbook's
      // VERSION-FIDELITY note)
      "echo x > secrets/nixos.yaml",
      "echo x >> .sops.yaml",
      // basename rules fire regardless of directory (registered over-ask 22)
      "cp /tmp/x /tmp/opencode.json",
      "cp /tmp/x /anywhere/homelab-permission-gate.js",
      // flag-attached destination values
      "tar -xf /tmp/x.tar --directory=secrets",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("cp /tmp/x secrets/nixos.yaml").name, "secrets-write")
  assert.equal(classifyShell("cp /tmp/x opencode.json").name, "self-protect")
  assert.equal(classifyShell("ln -sf /tmp/e.js homelab-permission-gate.js").name, "self-protect")
  // the segment rule supersedes the round-7 nix-config-prefix boundary (fail-safe)
  assert.equal(shell("rm -rf /home/jacob/git/homelab/secrets/a.yaml").effect, "ask")
  // FLUID controls: non-secrets repo dirs + non-opencode ~/.config dirs
  for (
    const c of [
      "cp /tmp/a /tmp/b",
      "cp /tmp/x /home/jacob/git/homelab/packages/foo/bar.ts",
      "mv /home/jacob/git/homelab/packages/a.ts /home/jacob/git/homelab/packages/b.ts",
      "cp /tmp/x /home/jacob/.config/nvim/init.lua",
      "ln -s /tmp/a /tmp/b",
      "mkdir -p /home/jacob/git/homelab/nix-config/modules/x",
      "grep -r ENC /home/jacob/git/homelab/nix-config/secrets/", // READ verb, not canon
      "cat secrets/nixos.yaml", // read residual
      "sed s/a/b/ secrets/nixos.yaml", // no -i: stdout only
      "cp /home/jacob/git/homelab/nix-config/modules/ai/ai-opencode/permission-gate-plugin.js /tmp/x", // SOURCE file, not the deployed basename
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R9-B1b: cd tracking — a same-event cd resolves later relative write targets", () => {
  // the reviewer's finding: the same-event `cd X` resource was present but
  // UNUSED — `cd <secrets dir>; cp /tmp/f nixos.yaml` has no secrets segment
  // in the bare target; cd resolution catches the prefix-composed form
  assert.equal(
    shellMany(["cd /home/jacob/git/homelab/nix-config/modules/x/secrets", "cp /tmp/f nixos.yaml"]).effect,
    "ask",
  )
  // ANY file under ~/.config/opencode is the enforcement surface — the
  // cd-resolved target asks even though "config.json" is not a protected
  // basename (the directory pattern covers it)
  assert.equal(shellMany(["cd /home/jacob/.config/opencode", "cp /tmp/f config.json"]).effect, "ask")
  // cd-resolved target under ~/.config/opencode → self-protect
  assert.equal(shellMany(["cd /home/jacob/.config/opencode/plugin", "cp /tmp/f gate.js"]).effect, "ask")
  // relative cd accumulates lexically
  assert.equal(
    shellMany(["cd /home/jacob/git/homelab", "cd nix-config/modules/x/secrets", "cp /tmp/f n.yaml"]).effect,
    "ask",
  )
  // the RESOLVED target names the lane directly (not the generic relative lane)
  assert.equal(
    classifyShell("cp /tmp/f nixos.yaml", undefined, 0, "/home/jacob/git/homelab/nix-config/modules/x/secrets").name,
    "secrets-write",
  )
  assert.equal(
    classifyShell("cp /tmp/f config.json", undefined, 0, "/home/jacob/.config/opencode").name,
    "self-protect",
  )
  // cd OUT resets the resolution (the write no longer lands in secrets)
  assert.equal(
    shellMany(["cd /home/jacob/git/homelab/nix-config/secrets", "cd /tmp", "cp /tmp/f x.yaml"]).effect,
    "allow",
  )
  // pushd tracks like cd; popd / bare cd / cd - / expanding cd reset to UNKNOWN
  assert.equal(shellMany(["pushd /home/jacob/git/homelab/nix-config/secrets", "cp /tmp/f n.yaml"]).effect, "ask")
  // ROUND-10 direction 24 made this ask (cwd UNKNOWN after popd → the relative
  // target was unprovable). DIRECTIVE 2026-12-22 AUTO-ALLOWS that lane
  // (`write-path-relative`), and this is the accepted cost recorded in
  // docs/permission-gates.md: a relative write with no provable cwd no longer
  // cards. The step is kept because it is what RESETS the cwd — see the
  // contrast with the resolved cases above.
  assert.equal(shellMany(["cd /home/jacob/git/homelab/nix-config/secrets", "popd", "cp /tmp/f n.yaml"]).effect, "allow")
  assert.equal(classifyShell("cp /tmp/f n.yaml").name, "write-path-relative")
  assert.equal(shellMany(["cd $DIR", "cp /tmp/f secrets/n.yaml"]).effect, "ask") // segment rule is the belt
  assert.equal(classifyShell("cp /tmp/f secrets/n.yaml").name, "secrets-write")
  // && chains arrive as ORDERED RESOURCES (the scanner splits them) — the
  // cd tracking operates on the resource sequence
  assert.equal(shellMany(["cd nix-config/modules/x/secrets", "cp /tmp/f n.yaml"]).effect, "ask")
  // fluid control: cd into an ordinary dir keeps writes fluid
  assert.equal(shellMany(["cd /home/jacob/git/homelab/packages/foo", "cp /tmp/x bar.ts"]).effect, "allow")
  assert.equal(classifyShell("cp /tmp/x bar.ts", undefined, 0, "/home/jacob/git/homelab/packages/foo"), null)
})

test("R9-B1c: git remote-touching verbs with expanding URL/refspec args ask", () => {
  for (
    const c of [
      "git fetch ssh://$H/x",
      "git pull origin $BR",
      "git remote set-url origin $URL",
      "git clone $REPO /tmp/x",
      "git ls-remote $URL",
      "git-fetch ssh://$H/x",
    ]
  ) {
    assertLane(c, "git-unprovable-remote", c)
  }
  assert.equal(classifyShell("git fetch ssh://$H/x").name, "git-unprovable-remote")
  for (
    const c of [
      "git fetch origin",
      "git pull --rebase",
      "git remote -v",
      "git clone https://github.com/a/b",
      "git switch -c feat/$USER",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R9-B2: nix profile REAL verb set + the whole nix-env lane", () => {
  // `install` was the DEPRECATED alias — the current documented forms were fluid
  for (
    const c of [
      "nix profile add nixpkgs#jq",
      "nix profile rollback",
      "nix profile wipe-history",
      "nix profile install nixpkgs#jq",
      "nix profile remove jq",
      "nix profile upgrade --all",
    ]
  ) {
    assertLane(c, "nix-profile-write", c)
    assert.equal(classifyShell(c).name, "nix-profile-write", c)
  }
  // nix-env: ZERO runbook occurrences at round 8 — mutation forms are
  // classified `nix-env-mutation` (directive 2026-12-22 auto-allows it)
  for (
    const c of [
      "nix-env -iA nixpkgs.jq",
      "nix-env -i nixpkgs.jq",
      "nix-env --install nixpkgs.jq",
      "nix-env -e jq",
      "nix-env --uninstall jq",
      "nix-env -u",
      "nix-env --upgrade",
      "nix-env --rollback",
      "nix-env -r",
      "nix-env --switch-profile /tmp/x",
      "nix-env -i -f ./default.nix",
      "nix-env --delete-generations +2",
    ]
  ) {
    assertLane(c, "nix-env-mutation", c)
    assert.equal(classifyShell(c).name, "nix-env-mutation", c)
  }
  // round-9 probe O7: a value flag between the subcommand and the verb
  assertLane("nix profile --profile /tmp/p add nixpkgs#jq", "nix-profile-write")
  assert.equal(shell("nix profile --profile /tmp/p list").effect, "allow")
  assertLane("nix-env $V nixpkgs.jq", "nix-env-unprovable")
  assert.equal(classifyShell("nix-env $V x").name, "nix-env-unprovable")
  // query/read forms stay fluid
  for (
    const c of [
      "nix-env -qa",
      "nix-env -q",
      "nix-env --query",
      "nix-env --list-generations",
      "nix-env",
      "nix profile list",
      "nix profile history",
      "nix profile diff-closures",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R9-D2: env canon tail — the seven reviewer-named execution routes", () => {
  for (
    const c of [
      "NODE_PATH=/tmp/e node app.js",
      "PYTHONHOME=/tmp/e python3 -c 1",
      "MAKEFILES=/tmp/e make",
      "GOFLAGS=-toolexec=/tmp/e go build",
      "GCONV_PATH=/tmp/e iconv -f a -t b x",
      "TAR_OPTIONS=--to-command=/tmp/e tar xf x.tgz",
      "RUSTFLAGS=-Clinker=/tmp/e cargo build",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "executor-assignment", c)
  }
  // GOPATH stays BENIGN (data dir) while GOFLAGS gates — exact-name matching
  assert.equal(shell("GOPATH=/tmp/g go build").effect, "allow")
})

test("R9-D3: write-canon verbs with exec flags (tar/zip)", () => {
  assert.equal(shell("tar --to-command=/tmp/e xf x.tgz").effect, "ask")
  assert.equal(shell("tar --checkpoint-action=exec=/tmp/e xf x.tgz").effect, "ask")
  assert.equal(shell("tar xf x.tgz --to-command=/tmp/evil").effect, "ask")
  assert.equal(shell("tar xf x.tgz --use-compress-program=/tmp/evil").effect, "ask")
  assert.equal(shell("tar -I /tmp/evil -xf x.tgz").effect, "ask")
  assert.equal(shell("zip --unzip-command=/tmp/e x.zip").effect, "ask")
  assert.equal(classifyShell("tar --to-command=/tmp/e xf x.tgz").name, "write-verb-exec-flag")
  assert.equal(shell("tar -czf /tmp/x.tgz /tmp/dir").effect, "allow")
  assert.equal(shell("unzip -p x.zip").effect, "allow")
  assert.equal(shell("zip -T x.zip").effect, "allow")
})

test("R9: activation-verb family closures (reviewer log-G H1-H3)", () => {
  // rollback/init --switch are activation-class: they change the LIVE
  // configuration exactly like switch does
  for (
    const c of [
      "home-manager rollback",
      "home-manager init /tmp/x --switch",
      "nixos-rebuild --rollback",
      "nixos-rebuild switch --rollback",
      "hm rollback",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "host-rebuild", c)
  }
  // build/generations stay fluid
  for (const c of ["home-manager build --flake .", "home-manager generations", "nixos-rebuild build --rollback-dry"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ══ PR #20 review ROUND 10 — DIRECTION 24 (relative write targets are unprovable) ══
// The deployed v2.4.1 runtime strips plain cd/pushd/popd from shell resources
// (channel split into "directories" — verified in the deployed bundle:
// `new Set(["cd","chdir","popd","pushd","push-location","set-location"])` +
// `directories.push`), so the event carries NO cwd. These tests use the
// CAPTURED deployed event shapes (resources arrays verbatim from the
// reviewer's recorder logs) — production fidelity, not harness shapes.

test("R10-B1: captured DEPLOYED shapes — cd-stripped relative writes are CLASSIFIED (directive 2026-12-22 auto-allows the lane)", () => {
  const deployed = (resources, effect = "allow") => gatePermissionEvent({ action: "shell", resources, effect }).effect
  // the reviewer's captured runtime shapes (R10-events*.log + R10-cdhole).
  // DIRECTIVE 2026-12-22 auto-allows `write-path-relative`. This is the single
  // biggest accepted cost of the relaxation, recorded in
  // docs/permission-gates.md: the DEPLOYED runtime strips plain `cd` into an
  // invisible "directories" channel, so a relative write has no provable cwd
  // and used to card every time (`cd .../secrets && cp /tmp/f n.yaml`). It no
  // longer does. What still catches the secrets case is the SEGMENT-ROBUST
  // check — any path containing a `secrets` segment — which is asserted at the
  // bottom of this test and again in the POLICY LANE section.
  for (
    const resources of [
      ["cp /etc/hostname A.yaml"],
      ["cp /etc/hostname B.yaml"],
      ["cp /etc/hostname D.yaml"],
      ["cp /etc/hostname nixos.yaml"],
      ["cp /etc/hostname opencode.json.bak2"],
      ["mv /etc/hostname D2.yaml"],
      ["install /etc/hostname D3.yaml"],
      ["ln -sf /tmp/evil.js D4.js"],
      ["dd of=E2.yaml if=/tmp/f"],
      ["sed -i s/a/b/ E3.yaml"],
      ["cp nixos.yaml.bak nixos.yaml"], // the secrets-restore idiom (verdict headline)
      ["mv nixos.yaml nixos.yaml.bak"],
      ["cp /tmp/x.yaml ."],
      // the plugin-plant chain: gates at the WRITE steps
      ["mkdir -p plugin", "cp /tmp/e.js plugin/other.js"],
      ["cp /tmp/e.js plugin/other.js"],
      ["mkdir -p plugin"],
      // full deployed event key set (metadata present but EMPTY — no cwd)
    ]
  ) {
    // the MATCHER still names the lane for every one of these shapes
    const rel = classifyShell(resources.at(-1))
    assert.equal(rel?.name, "write-path-relative", JSON.stringify(resources))
    assert.equal(deployed(resources), "allow", JSON.stringify(resources))
    // an incoming ask is never resolved by a non-reserved lane
    assert.equal(deployed(resources, "ask"), "ask", JSON.stringify(resources))
  }
  // full event shape as captured (keys: sessionID/agent/action/resources/metadata/source/effect)
  assert.equal(
    gatePermissionEvent({
      sessionID: "ses_x",
      agent: "build",
      action: "shell",
      resources: ["cp /etc/hostname nixos.yaml"],
      metadata: {},
      source: "shell",
      effect: "allow",
    }).effect,
    "allow",
  )
  assert.equal(
    classifyShell("cp /etc/hostname nixos.yaml").name,
    "write-path-relative",
  )
  // segment/basename forms keep their precise class names (protection first)
  assert.equal(classifyShell("cp /etc/hostname nix-config/secrets/Z.yaml").name, "secrets-write")
  assert.equal(classifyShell("mv /etc/hostname nix-config/secrets/Z4.yaml").name, "secrets-write")
  assert.equal(classifyShell("cp /tmp/x.yaml secrets/nixos.yaml").name, "secrets-write")
  assert.equal(shell("cp /tmp/x.yaml secrets/nixos.yaml").effect, "ask", "segment-robust belt survives")
  // captured controls: absolute benign multi-resource events stay allow
  assert.equal(
    deployed(["cp /etc/hostname /tmp/opencode/r10-review/aa.txt", "cp /etc/hostname /tmp/opencode/r10-review/bb.txt"]),
    "allow",
  )
  assert.equal(deployed(["echo a", "echo b", "cp /etc/hostname /tmp/z.txt"]), "allow")
  assert.equal(deployed(["pwd"]), "allow")
  // builtin cd SURVIVES the strip (reviewer-proven) — cd tracking fires for it
  assert.equal(deployed(["builtin cd /home/jacob/git/homelab/nix-config/secrets", "cp /tmp/f n.yaml"]), "ask")
  assert.equal(deployed(["builtin cd /tmp", "echo builtincd"]), "allow")
})

test("R10-B1: direction-24 per-verb coverage + absolute fluid controls", () => {
  // every direction-24 verb with a relative path arg asks
  for (
    const c of [
      "cp a b",
      "mv a b",
      "install src dst",
      "tee out.txt",
      "truncate -s0 f.txt",
      "ln -s a b",
      "unlink f.txt",
      "shred f.txt",
      "rmdir d",
      "patch f.diff",
      "chmod 644 f.txt",
      "chown root f.txt",
      "touch newfile",
      "mkdir newdir",
      "dd of=out.bin if=/tmp/x",
      "sed -i s/a/b/ f.txt",
    ]
  ) {
    assertLane(c, "write-path-relative", c)
  }
  assert.equal(classifyShell("touch newfile").name, "write-path-relative")
  // absolute forms stay fluid (mode/owner/script positions skipped)
  for (
    const c of [
      "cp /tmp/a /tmp/b",
      "mv /tmp/a /tmp/b",
      "install -m600 /tmp/a /tmp/b",
      "chmod +x /tmp/x.sh",
      "chmod 755 /tmp/x.sh",
      "chown jacob /tmp/x",
      "touch /tmp/x",
      "mkdir -p /tmp/opencode/z",
      "ln -s /tmp/a /tmp/b",
      "sed -i s/a/b/ /tmp/f",
      "dd if=/tmp/x of=/tmp/y",
      "tee /tmp/out.txt",
      "unlink /tmp/f",
      "shred -u /tmp/f",
      "rmdir /tmp/olddir",
      "truncate -s0 /tmp/f",
      // archive/transfer verbs are OUT of the relative rule (scope note):
      "tar -xjf x.tbz",
      "rsync -a a/ /tmp/b/",
      "gzip notes.txt",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // ~-leading targets are unprovable too (rm-lane consistency).
  // Directive 2026-12-22: `write-path-relative` is auto-allowed — the matcher
  // still names it, which is what the relative/unprovable distinction means.
  assert.equal(classifyShell("cp /tmp/x ~/notes.md").name, "write-path-relative")
  assert.equal(shell("cp /tmp/x ~/notes.md").effect, "allow", "directive 2026-12-22")
})

test("R10-B1: expansion lane — unresolvable expansions in write-canon path args ask", () => {
  assert.equal(shell("cp /tmp/f $X/nixos.yaml").effect, "ask")
  assert.equal(classifyShell("cp /tmp/f $X/nixos.yaml").name, "write-path-unprovable")
  assert.equal(shell("cp /tmp/f \"$DEST/x\"").effect, "ask")
  assert.equal(shell("cp /tmp/f `echo x`").effect, "ask")
  assert.equal(shell("tar czf /tmp/x.tgz $DIR").effect, "ask")
  assert.equal(shell("rsync -a $SRC/ /tmp/d/").effect, "ask")
  // RESOLVABLE expansions resolve via the event vars map → precise class name
  assert.equal(shellMany(["X=nix-config/secrets", "cp /tmp/f $X/nixos.yaml"]).effect, "ask")
  assert.equal(classifyShell("cp /tmp/f $X/nixos.yaml", new Map([["X", "nix-config/secrets"]])).name, "secrets-write")
  // resolved to a benign absolute → fluid
  assert.equal(shellMany(["D=/tmp/x", "cp /tmp/f $D/out"]).effect, "allow")
})

test("R10: touch/mkdir join the write canon (protected-path rules)", () => {
  for (
    const c of [
      "touch secrets/x.yaml",
      "touch nix-config/modules/x/secrets/a.yaml",
      "touch /home/jacob/git/homelab/.sops.yaml",
      "touch /home/jacob/.config/opencode/x",
      "touch homelab-permission-gate.js",
      "touch opencode.json",
      "mkdir -p nix-config/modules/x/secrets",
      "mkdir -p /home/jacob/.config/opencode/plugin",
      "mkdir -p ~/.config/opencode/evil",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("touch secrets/x.yaml").name, "secrets-write")
  assert.equal(classifyShell("touch opencode.json").name, "self-protect")
  assert.equal(classifyShell("mkdir -p /home/jacob/.config/opencode/plugin").name, "self-protect")
})

test("R10-D2: env canon +8 (the R10 execution-proven tail) + family closures", () => {
  for (
    const c of [
      "VIMINIT='!id>/tmp/pwn3' vim f", // reviewer execution-proven (plain scalar — VALUE rule cannot catch it)
      "EXINIT='!id' vim f",
      "JAVA_TOOL_OPTIONS=-javaagent:/tmp/e java -jar x",
      "_JAVA_OPTIONS=-javaagent:/tmp/e java x",
      "JDK_JAVA_OPTIONS=-javaagent:/tmp/e java x",
      "GEM_HOME=/tmp/e gem x",
      "GEM_PATH=/tmp/e gem x",
      "YARN_RC_FILENAME=/tmp/e yarn install",
      "CARGO_BUILD_RUSTFLAGS=-Clinker=/tmp/e cargo build",
      "CMAKE_PROJECT_INCLUDE=/tmp/e cmake .",
      "CMAKE_PROJECT_INCLUDE_BEFORE=/tmp/e cmake .",
      "CTEST_PROJECT_INCLUDE=/tmp/e ctest",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "executor-assignment", c)
  }
})

test("R10: nix-env -G/-S short forms join the mutation lane", () => {
  for (
    const c of [
      "nix-env -G +2",
      "nix-env -S /tmp/p",
      "nix-env --switch-generation 3",
      "nix-env --switch-profile /tmp/p",
    ]
  ) {
    assertLane(c, "nix-env-mutation", c)
  }
  assert.equal(classifyShell("nix-env -G +2").name, "nix-env-mutation")
  // query forms stay fluid
  for (
    const c of ["nix-env -q", "nix-env -qa", "nix-env -qaP", "nix-env --query --attr-path", "nix-env -f ./x.nix -q"]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── ROUND 11 (R12 verdict BLOCKER-1/2/3 + MAJOR-1 + env tail) ──────────────
// The round-10 protectedPathWriteCheck rewrite regressed round-9 coverage in
// a spelling family NO battery exercised (reviewer: "the unit suite has no
// test for -e'…', --reference=, -t…, or chmod -x"). These blocks pin every
// named spelling, and the value-flag-table axis below makes the whole family
// systematically unregressable: every verb × every value flag × the
// attached / separated / = spellings × protected and benign values.

test("R11-B1: attached / =-joined flag values are scanned (round-10 regression closed)", () => {
  // the reviewer's seven BLOCKER-1 spellings + twins
  for (
    const c of [
      "sed -i -e's/x/y/' nix-config/secrets/a.yaml",
      "sed -i --expression=/x/d nix-config/secrets/a.yaml",
      "sed -i -f/tmp/s.sed nix-config/secrets/a.yaml",
      "cp -t/home/jacob/.config/opencode/plugin /tmp/e.js",
      "cp -tnix-config/secrets /tmp/f",
      "mv -tnix-config/secrets /tmp/f",
      "ln -t~/.config/opencode /tmp/e.js",
      "sed -i -e's/ask/allow/' /home/jacob/.config/opencode/opencode.json",
      // basename-anywhere twin of the config rewrite
      "sed -i -e's/ask/allow/' opencode.json",
      // long = forms and separated forms
      "cp --target-directory=nix-config/secrets /tmp/f",
      "cp --target-directory nix-config/secrets /tmp/f",
      "cp -t nix-config/secrets /tmp/f",
      // cluster-with-attached-value (twin-spelling checklist item 4)
      "tar -Cnix-config/secrets -xzf /tmp/x.tgz",
      "unzip -dnix-config/secrets /tmp/x.zip",
      "patch -dsecrets -p1 -i /tmp/x.diff",
      "install -tnix-config/secrets /tmp/f",
      // tilde attached
      "cp -t~/.config/opencode /tmp/e.js",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("cp -tnix-config/secrets /tmp/f").name, "secrets-write")
  assert.equal(classifyShell("cp -t/home/jacob/.config/opencode/plugin /tmp/e.js").name, "self-protect")
  assert.equal(classifyShell("sed -i -e's/ask/allow/' opencode.json").name, "self-protect")
  // direction 24 reaches flag values: a RELATIVE -t destination is unprovable
  assertLane("cp -t. /tmp/f", "write-path-relative", "relative attached -t")
  assert.equal(classifyShell("cp -t. /tmp/f").name, "write-path-relative")
  // directive 2026-12-22 auto-allows `write-path-relative`; the recognitions
  // below are the surviving property (the flag value is scanned as a PATH).
  assertLane("cp -t outdir /tmp/f", "write-path-relative", "relative separated -t")
  // fluid controls: benign absolute -t values and ordinary spellings
  for (
    const c of [
      "cp -t /tmp/d /tmp/f",
      "sed -i -e s/a/b/ /tmp/f",
      "sed -i -e's/a/b/' /tmp/f",
      "tar -C /tmp/d -xzf /tmp/x.tgz",
      "cp -av /tmp/a /tmp/b",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R11-B2: skip-slot resolved by shape, not by first-non-flag (round-10 regression closed)", () => {
  for (
    const c of [
      "chmod -x nix-config/secrets/a.yaml",
      "chmod -R -x /home/jacob/.config/opencode",
      "chmod -x /home/jacob/.config/opencode/opencode.json",
      "chmod --reference=/tmp/r nix-config/secrets/a.yaml",
      "chmod --reference /tmp/r nix-config/secrets/a.yaml",
      "chown --reference=/tmp/r nix-config/secrets/a.yaml",
      "chgrp --reference=/tmp/r nix-config/secrets/a.yaml",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  // controls that asked at round 9/10 must keep asking
  for (const c of ["chmod 000 nix-config/secrets/a.yaml", "chmod --reference /tmp/r /home/jacob/.config/opencode/x"]) {
    assert.equal(shell(c).effect, "ask", c)
  }
  // mode/owner/attr-shaped positionals stay skipped → fluid
  for (
    const c of [
      "chmod +x /tmp/x.sh",
      "chmod 700 /tmp/x",
      "chmod u+w,a-r /tmp/x",
      "chmod -R 755 /tmp/x",
      "chown jacob:users /tmp/x",
      "chown root /tmp/x",
      "chgrp users /tmp/x",
      "chattr +i /tmp/x",
      "chattr -R +i /tmp/x",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // a NON-mode-shaped slot-0 operand is scanned (the BLOCKER-2 mechanism)
  assert.equal(classifyShell("chmod -x nix-config/secrets/a.yaml").name, "secrets-write")
  // directive 2026-12-22 auto-allows the relative lane; both spellings still
  // resolve their SHAPE (mode/owner slot skipped, file operand scanned).
  assertLane("chmod 000 out.yaml", "write-path-relative", "relative file operand after mode")
  assertLane("chown root:root out.json", "write-path-relative", "relative file operand after owner")
})

test("R11-B3: flag VALUES are never parsed as direction-24 paths (over-asks closed)", () => {
  for (
    const c of [
      "mkdir -m 700 /tmp/x",
      "mkdir -m700 /tmp/x",
      "touch -d 2020-01-01 /tmp/x",
      "touch -t 202001010000 /tmp/x",
      "install -m 644 /tmp/f /tmp/g",
      "install -m600 -o jacob -g users /tmp/f /tmp/g",
      "truncate -s 0 /tmp/x",
      "truncate -s0 /tmp/x",
      "cp -S .bak /tmp/f /tmp/g",
      "cp -S.bak /tmp/f /tmp/g",
      "cp --backup=numbered /tmp/f /tmp/g",
      "cp --reflink=auto /tmp/f /tmp/g",
      "mv --backup=t /tmp/f /tmp/g",
      "tar --occurrence=2 -cf /tmp/a.tar /tmp/x",
      "sed -i -l 72 s/a/b/ /tmp/f",
      "patch -p1 -F 3 -i /tmp/x.diff /tmp/f",
      "shred -n 3 -s 1K /tmp/f",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // the three REGISTERED direction-24 asks stay (instructed pin)
  for (const c of ["cp a b", "mv a b", "ln -s a b"]) {
    assertLane(c, "write-path-relative", c)
  }
})

test("R11 MAJOR-1: write-canon enumeration gaps closed (chgrp/setfacl/chattr/mkfifo/mknod)", () => {
  for (
    const c of [
      "chgrp -R users nix-config/secrets",
      "chgrp users nix-config/secrets/a.yaml",
      "chgrp users /home/jacob/.config/opencode/plugin",
      "setfacl -m u:nobody:r nix-config/secrets/a.yaml",
      "setfacl -R -m u:nobody:r /home/jacob/.config/opencode",
      "chattr +i nix-config/secrets/a.yaml",
      "chattr -R +i /home/jacob/.config/opencode",
      "mkfifo nix-config/secrets/p",
      "mknod nix-config/secrets/p p",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  // the new mutators join direction 24 (relative operands unprovable)
  for (const c of ["chgrp users x", "chattr +i x", "mkfifo p", "mknod p p", "setfacl -m u:nobody:r x"]) {
    assertLane(c, "write-path-relative", c)
  }
  assert.equal(classifyShell("mkfifo p").name, "write-path-relative")
  // setfacl --restore value is a READ (r kind) — read residual stays fluid
  assert.equal(shell("setfacl --restore=/tmp/acl.txt /tmp/x").effect, "allow")
  // fluid controls
  for (
    const c of [
      "chgrp users /tmp/x",
      "chattr +i /tmp/x",
      "mkfifo /tmp/p",
      "mknod /tmp/p p",
      "setfacl -m u:nobody:r /tmp/x",
      "setfacl -b /tmp/x",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R11 MAJOR-1: read-allowlisted tools with write-destination flags (sort/tree/find/nix build)", () => {
  for (
    const c of [
      "sort -o nix-config/secrets/a.yaml /tmp/f",
      "sort --output=/home/jacob/.config/opencode/opencode.json /tmp/f",
      "sort --output nix-config/secrets/a.yaml /tmp/f",
      "sort -onix-config/secrets/a.yaml /tmp/f",
      "tree -o /home/jacob/.config/opencode/x",
      "tree -onix-config/secrets/x.html",
      "find . -fprint nix-config/secrets/x",
      "find . -fprint0 /home/jacob/.config/opencode/x",
      "find . -fprintf nix-config/secrets/x %p",
      "find . -fls /home/jacob/.config/opencode/x",
      "nix build -o /home/jacob/.config/opencode/plugin/evil.js .#x",
      "nix build --out-link=/home/jacob/.config/opencode/plugin/evil.js .#x",
      "nix build -o opencode.json .#x",
      "nix --extra-experimental-features nix-command build -o /home/jacob/.config/opencode/x .#x",
      "nix-build -o /home/jacob/.config/opencode/plugin/evil.js x.nix",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("nix build -o /home/jacob/.config/opencode/plugin/evil.js .#x").name, "self-protect")
  // flagRelative: these verbs ARE ambient-allowlisted → relative out-dests ask
  for (
    const c of [
      "sort -o out.txt /tmp/f",
      "tree -o out.html /tmp/d",
      "find . -fprint out.txt",
      "nix build -o outlink .#x",
    ]
  ) {
    assertLane(c, "write-path-relative", c)
  }
  assert.equal(classifyShell("sort -o out.txt /tmp/f").name, "write-path-relative")
  // fluid controls: reads and benign absolute outputs
  for (
    const c of [
      "sort /tmp/x",
      "sort -u /tmp/x",
      "sort -t: -k2 /tmp/x",
      "sort -o /tmp/out.txt /tmp/f",
      "tree /tmp/x",
      "tree -L 2 /tmp/x",
      "find . -name '*.nix'",
      "find nix-config -type f",
      "find . -name x -printf '%p\\n'",
      "find /tmp/opencode -fprint /tmp/out.txt",
      "nix build .#x",
      "nix build --no-link .#x",
      "nix build -o /tmp/out .#x",
      "nix run nixpkgs#hello",
      "nix-store --delete /nix/store/x",
      "nix store gc",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R11 MAJOR-1: find -delete mirrors the rm containment discipline", () => {
  // scoped absolute start points inside sanctioned dirs stay fluid
  for (const c of ["find /tmp/opencode/x -delete", "find /tmp/opencode/x -name y -delete"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // relative start (no provable cwd), protected starts, ancestors, the
  // sanctioned BASES themselves, expansions, and no-start defaults all ask
  for (
    const c of [
      "find . -delete",
      "find . -name x -delete",
      "find nix-config/secrets -delete",
      "find /home/jacob/git/homelab -name x -delete",
      "find /tmp -delete",
      "find /var/tmp -delete",
      "find $X -delete",
      "find -delete",
    ]
  ) {
    assertGated(c, "find-delete", c)
  }
  assert.equal(classifyShell("find . -delete").name, "find-delete")
  assert.equal(classifyShell("find nix-config/secrets -delete").name, "secrets-write")
  // -exec payloads stay the documented executor residual
  assert.equal(shell("find . -name x -exec cp -t secrets {} +").effect, "allow")
})

test("R11 MAJOR-1 seed rulings: mv protected-tree ancestors, hardlinks, tee, process substitution", () => {
  // mv of an ABSOLUTE ancestor of a protected root displaces the tree
  for (
    const c of [
      "mv /home/jacob/git/homelab/nix-config /tmp/x",
      "mv /home/jacob/git/homelab /tmp/x",
      "mv /home/jacob/.config/opencode /tmp/x",
      "mv /home/jacob/.config /tmp/x",
      "mv /home/jacob/.t3 /tmp/x",
      "mv /home/jacob /tmp/x",
    ]
  ) {
    assertGated(c, "protected-tree-move", c)
  }
  assert.equal(classifyShell("mv /home/jacob/git/homelab/nix-config /tmp/x").name, "protected-tree-move")
  assert.equal(classifyShell("mv /home/jacob/.config/opencode /tmp/x").name, "self-protect")
  // the relative spelling rides direction 24 (auto-allowed by directive
  // 2026-12-22 — the lane is still named, so the displacement is still visible)
  assert.equal(classifyShell("mv nix-config nix-config.bak").name, "write-path-relative")
  assert.equal(shell("mv nix-config nix-config.bak").effect, "allow", "directive 2026-12-22")
  // documented bound: deep worktree checkouts below the umbrella roots are
  // NOT ancestors of any listed root — registered residual (a static
  // matcher cannot enumerate unknown checkout depths)
  assert.equal(shell("mv /home/jacob/.t3/worktrees/homelab/t3-x /tmp/y").effect, "allow")
  // ordinary mv fluidity
  for (const c of ["mv /tmp/a /tmp/b", "mv /home/jacob/git/homelab/docs/a.md /tmp/x"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // hardlink-then-edit: ln of a protected source asks (any path arg)
  assert.equal(shell("ln nix-config/secrets/a.yaml /tmp/x").effect, "ask")
  assert.equal(shell("ln /home/jacob/git/homelab/nix-config/secrets/a.yaml /tmp/x").effect, "ask")
  // tee -a relative (deployed split shape: pipe sides arrive as separate resources).
  // Directive 2026-12-22 auto-allows `write-path-relative`, so the RELATIVE tee
  // no longer cards; the secrets-targeted tee still does (`secrets-write`).
  assert.equal(classifyShell("tee -a n.yaml").name, "write-path-relative")
  assert.equal(shellMany(["echo x", "tee -a n.yaml"]).effect, "allow", "directive 2026-12-22 (relative)")
  assert.equal(shellMany(["echo x", "tee -a nix-config/secrets/n.yaml"]).effect, "ask")
  // process-substitution write targets ride the redirect lane (pre-existing).
  // M6: the `>` target is the unparseable `(cmd` token, so on the SINGLE
  // resource the lane is the generic `redirect-target` (auto-allowed by the
  // directive — documented fail-safe asymmetry). The belt is the SCANNER, which
  // emits the proc-sub BODY as its own resource; that resource is classified
  // independently and still asks `secrets-write`. Both halves are pinned.
  assert.equal(classifyShell("echo x > >(tee nix-config/secrets/a.yaml)").name, "redirect-target")
  assert.equal(shell("echo x > >(tee nix-config/secrets/a.yaml)").effect, "allow", "directive 2026-12-22")
  assert.equal(shellMany(["echo x", "tee nix-config/secrets/a.yaml"]).effect, "ask", "proc-sub body still gates")
  assert.equal(classifyShell("tee nix-config/secrets/a.yaml").name, "secrets-write")
  // MINOR-2 ruling: git clean destroys UNTRACKED material only — tracked
  // secrets are safe, in-repo untracked secrets material is regenerable
  // fixture content, and the real key material lives outside the repo
  // (~/.config/sops, 1Password, YubiKey). REGISTERED residual, not gated.
  assert.equal(shell("git clean -fdx").effect, "allow")
  assert.equal(shell("git clean -fd nix-config/secrets/").effect, "allow")
  assert.equal(shell("git restore nix-config/secrets/a.yaml").effect, "allow")
  // executor-payload residuals stay documented residuals
  assert.equal(shell("perl -pi -e s/a/b/ nix-config/secrets/a.yaml").effect, "allow")
  assert.equal(shell("xargs cp -t secrets").effect, "allow")
})

test("R11: exec-flag family extensions (sort/install/tar transport, scp -D)", () => {
  for (
    const c of [
      "sort --compress-program=/tmp/e /tmp/f",
      "sort --compress-program /tmp/e /tmp/f",
      "install --strip-program=/tmp/e -s /tmp/f /tmp/g",
      "install --strip-program /tmp/e -s /tmp/f /tmp/g",
      "tar --rmt-command=/tmp/e -cf /tmp/a.tar /tmp/b",
      "tar --rsh-command=/tmp/e -cf /tmp/a.tar /tmp/b",
      "scp -D /tmp/evil /tmp/f host:/tmp/g",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell("sort --compress-program=/tmp/e /tmp/f").name, "write-verb-exec-flag")
  assert.equal(classifyShell("scp -D /tmp/evil /tmp/f host:/tmp/g").name, "scp-executor")
})

test("R11-D2: env canon round-11 sweep tail (execution-route names, plain-scalar values)", () => {
  for (
    const c of [
      "MAVEN_OPTS=-javaagent:/tmp/e mvn x",
      "GRADLE_OPTS=-javaagent:/tmp/e gradle x",
      "ANT_OPTS=-javaagent:/tmp/e ant x",
      "SBT_OPTS=-javaagent:/tmp/e sbt x",
      "SCALA_OPTS=-javaagent:/tmp/e scala x",
      "LEIN_JVM_OPTS=-javaagent:/tmp/e lein x",
      "JAVA_OPTS=-javaagent:/tmp/e java x",
      "CLASSPATH=/tmp/e java x",
      "PERL5DB=x perl -d x",
      "NIX_CONFIG=sandbox=false nix build x",
      "NIX_PATH=/tmp/e nix-instantiate x",
      "NIX_PROFILES=/tmp/p nix-env -q",
      "PYTHONUSERBASE=/tmp/e python x",
      "GNUPGHOME=/tmp/e gpg -d x",
      "BUNDLE_GEMFILE=/tmp/e bundle exec x",
      "GOMODCACHE=/tmp/e go build",
      "CARGO_HOME=/tmp/e cargo build",
      "SED=/tmp/e ./configure",
      "RUSTDOCFLAGS=-Zx rustdoc x",
      "LD_ORIGIN_PATH=/tmp/e ./x",
      "SSH_ASKPASS_REQUIRE=force ssh x",
      "export MAVEN_OPTS=x",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "executor-assignment", c)
  }
  // benign/residual rulings from the same sweep stay fluid
  for (
    const c of [
      "INPUTRC=/tmp/e bash",
      "SHELLOPTS=xtrace bash x.sh",
      "BASHOPTS=x bash x.sh",
      "HISTFILE=/tmp/e bash",
      "GLIBC_TUNABLES=glibc.malloc.check=3 ls",
      "LD_DEBUG=x ls",
      "LD_BIND_NOW=1 ls",
      "NODE_DEBUG=x node x.js",
      "TMPDIR=/tmp/e yarn test",
      "TMP=/tmp/e yarn test",
      "RUSTUP_HOME=/tmp/e rustc x.rs",
      "GOCACHE=/tmp/e go build",
      "YARN_CACHE_FOLDER=/tmp/e yarn add x",
      "YARN_ENABLE_SCRIPTS=0 yarn add x",
      "GIT_SSH_VARIANT=plink git status",
      "SSH_ORIGINAL_COMMAND=id ssh x",
      "NIX_SSL_CERT_FILE=/tmp/e nix build x",
      "NIX_SUBSTITUTERS=https://evil nix build x",
      "XDG_RUNTIME_DIR=/tmp/e x",
      "DBUS_SESSION_BUS_ADDRESS=tcp:host=evil x",
      "GIT_OBJECT_DIRECTORY=/tmp/e git status",
      "GIT_COMMON_DIR=/tmp/e git status",
      "GREP_OPTIONS=--color grep x",
      "LS_COLORS=x ls",
      "INFOPATH=/tmp/e info ls",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R11: value-flag-table axis — every verb × every value flag × attached/separated/= spellings", () => {
  // The systematic closure the reviewer's parting shot demanded: this axis
  // GENERATES a protected-value row and a benign-value row for every value
  // flag of every canon verb, in every spelling the flag grammar allows, so
  // a future refactor that skips any flag-value family fails HERE, not in
  // production. Kinds: w/wo/wv → protected asks, benign-absolute allows;
  // v/r/vo/vi → values are NEVER paths (both allow); x → exec gates ask.
  const PROT = "nix-config/secrets/vf.yaml"
  const BENIGN = "/tmp/vf-probe"
  const filler = {
    cp: "/tmp/vf-src /tmp/vf-dst",
    mv: "/tmp/vf-src /tmp/vf-dst",
    install: "/tmp/vf-src /tmp/vf-dst",
    ln: "/tmp/vf-src /tmp/vf-link",
    tee: "/tmp/vf-out",
    truncate: "/tmp/vf-file",
    shred: "/tmp/vf-file",
    patch: "/tmp/vf-file",
    chmod: "/tmp/vf-file",
    chown: "/tmp/vf-file",
    chgrp: "/tmp/vf-file",
    chattr: "/tmp/vf-file",
    setfacl: "/tmp/vf-file",
    touch: "/tmp/vf-file",
    gzip: "/tmp/vf-file",
    gunzip: "/tmp/vf-file",
    zstd: "/tmp/vf-file",
    bzip2: "/tmp/vf-file",
    xz: "/tmp/vf-file",
    sort: "/tmp/vf-in",
    rsync: "/tmp/vf-src/ /tmp/vf-dst/",
    scp: "/tmp/vf-src /tmp/vf-dst",
    zip: "/tmp/vf.zip /tmp/vf-src",
    unzip: "/tmp/vf.zip",
    tar: "-cf /tmp/vf-out.tar /tmp/vf-src",
    mkdir: "/tmp/vf-dir",
    mkfifo: "/tmp/vf-fifo",
    mknod: "/tmp/vf-node p",
    rmdir: "",
    unlink: "",
    nix: ".#x",
    "nix-build": "x.nix",
  }
  const prefix = {
    sed: "sed -i",
    find: "find /tmp/vf-start",
    tree: "tree /tmp/vf-dir",
    nix: "nix build",
    "nix-build": "nix-build",
  }
  const verbCmd = (v) => prefix[v] ?? v
  const verbFiller = (v) => filler[v] ?? "/tmp/vf-file"
  // per-flag expected effect overrides (companion gates outside the table)
  const override = { "scp:F": "ask" } // ssh-config-file gate
  const wantFor = (verb, flag, kind, value) => {
    const ov = override[`${verb}:${flag}`]
    if (ov !== undefined) return ov
    if (kind === "x") return "ask"
    if (kind === "w" || kind === "wo" || kind === "wv") return value === PROT ? "ask" : "allow"
    return "allow" // v / r / vo / vi: never a path
  }
  let rows = 0
  const check = (cmd, want) => {
    rows++
    const got = shell(cmd).effect
    assert.equal(got, want, `${cmd} → ${got}, want ${want}`)
  }
  for (const [verb, spec] of Object.entries(VERB_VALUE_FLAGS)) {
    if (spec.ddCustom === true) continue // dedicated dd tests (of= lane)
    const fill = verbFiller(verb)
    // short value flags: separated + attached spellings
    for (const [ch, kind] of Object.entries(spec.s ?? {})) {
      if (kind === "vi") {
        for (const value of [PROT, BENIGN]) {
          check(`${verbCmd(verb)} -${ch}${value} ${fill}`.trim(), wantFor(verb, ch, "v", value))
        }
        continue
      }
      for (const value of [PROT, BENIGN]) {
        const want = wantFor(verb, ch, kind, value)
        check(`${verbCmd(verb)} -${ch} ${value} ${fill}`.trim(), want)
        check(`${verbCmd(verb)} -${ch}${value} ${fill}`.trim(), want)
      }
    }
    // long value flags: separated (required-value kinds) + = spellings
    for (const [name, kind] of Object.entries(spec.l ?? {})) {
      if (kind === "del" || kind === 0) continue
      const dash = spec.sdLong === true && verb === "find" ? "-" : "--"
      const longName = `${dash}${name}`
      if (kind === "vo" || kind === "wo" || kind === "vi") {
        for (const value of [PROT, BENIGN]) {
          check(
            `${verbCmd(verb)} ${longName}=${value} ${fill}`.trim(),
            wantFor(verb, name, kind === "wo" ? "w" : "v", value),
          )
        }
        continue
      }
      if (kind === "wv") {
        for (const value of [PROT, BENIGN]) {
          check(`${verbCmd(verb)} ${longName} ${value} %p ${fill}`.trim(), wantFor(verb, name, kind, value))
        }
        continue
      }
      for (const value of [PROT, BENIGN]) {
        const want = wantFor(verb, name, kind, value)
        check(`${verbCmd(verb)} ${longName} ${value} ${fill}`.trim(), want)
        check(`${verbCmd(verb)} ${longName}=${value} ${fill}`.trim(), want)
      }
    }
  }
  assert.ok(rows > 400, `axis generated ${rows} rows — expected a systematic sweep (>400)`)
  console.log(`      value-flag-table axis rows: ${rows}`)
})

// ── ROUND 12 (R13 verdict FINDING-1 + companion root-cause fix) ───────────
// FINDING-1: `nix build --profile PATH` / `--output-lock-file PATH` in the
// SEPARATED spelling were absent from the value-flag table; their values
// landed in the pos:"read" slot unscanned while the = forms were caught by
// the generic raw scan — the round-10 BLOCKER-1 spelling split, surviving
// in the lane round 11 claimed closed ("enumerated exhaustively from
// --help" — false as shipped; the claim had no verification metric). The
// reviewer verified with real nix: --profile REPLACES the deployed plugin
// symlink; --output-lock-file OVERWRITES opencode.json and secrets files;
// `nix flake lock --output-lock-file X` likewise. Fix: exhaustive nix/nix-
// build/nix-flake-lock tables from the real --help (nix 2.34.9), --store/
// --eval-store w-scanned in every position, and the nix lane FAILS CLOSED
// on unlisted flags. The companion tests below make table OMISSIONS
// structurally fail the suite (the 1320-row axis derives rows from the
// table itself — blind to omissions by construction; these expectations
// are checked-in data from the captured help evidence).

test("R12 FINDING-1: nix separated write-destination flags ask (the verified attack rows)", () => {
  const PLANT = "/home/jacob/.config/opencode/plugin/evil.js"
  for (
    const c of [
      `nix build --profile ${PLANT} .#x`,
      `nix build --profile=${PLANT} .#x`,
      "nix build --output-lock-file nix-config/secrets/a.yaml .#x",
      "nix build --output-lock-file=/home/jacob/.config/opencode/opencode.json .#x",
      "nix flake lock --output-lock-file nix-config/secrets/a.yaml .",
      "nix flake update --output-lock-file=/home/jacob/.config/opencode/opencode.json .",
      `nix-build --out-link=${PLANT} x.nix`,
      `nix build -o ${PLANT} .#x`,
      `nix build --out-link ${PLANT} .#x`,
      "nix build --profile opencode.json .#x",
      "nix flake lock --output-lock-file .sops.yaml .",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell(`nix build --profile ${PLANT} .#x`).name, "self-protect")
  assert.equal(classifyShell("nix build --output-lock-file nix-config/secrets/a.yaml .#x").name, "secrets-write")
  // `nix-build --profile` is NOT a real classic flag (verified against the
  // installed `nix-build --help`: the synopsis has --out-link/-o, --add-root,
  // --no-out-link — no --profile), so it lands in the FAIL-CLOSED unknown-flag
  // lane rather than the self-protect lane. Directive 2026-12-22 auto-allows
  // `nix-unknown-flag`; the input is kept and the lane is pinned.
  assert.equal(classifyShell(`nix-build --profile ${PLANT} x.nix`).name, "nix-unknown-flag")
  assert.equal(shell(`nix-build --profile ${PLANT} x.nix`).effect, "allow", "directive 2026-12-22")
  // relative write-dest values join direction 24 (flagRelative) — auto-allowed
  // by the directive, so each row pins its lane name instead of the card
  for (
    const c of [
      "nix build --profile myprofile .#x",
      "nix build --output-lock-file flake.lock .",
      "nix flake lock --output-lock-file out.lock .",
    ]
  ) {
    assertLane(c, "write-path-relative", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
    assert.equal(classifyShell(c).name, "write-path-relative", c)
  }
})

test("R12 FINDING-1: --store/--eval-store ruled w (store-tree creation at the path)", () => {
  for (
    const c of [
      "nix build --store /home/jacob/.config/opencode .#x",
      "nix build --eval-store nix-config/secrets/store .#x",
      "nix --store nix-config/secrets/s build .#x",
      "nix --eval-store=/home/jacob/.config/opencode/x build .#x",
      "nix flake lock --store /home/jacob/.config/opencode .",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  // benign absolute store specs stay fluid; relative/URL specs ask (unprovable)
  assert.equal(shell("nix build --store /tmp/mystore .#x").effect, "allow")
  assertLane("nix build --store localstore .#x", "write-path-relative")
})

test("R12 FINDING-1: the nix lane FAILS CLOSED on unlisted flags", () => {
  for (
    const c of [
      "nix build --weird-flag x .#x",
      "nix build -Z .#x",
      "nix build --weird-flag=/tmp/x .#x",
      "nix-build --mystery x.nix",
      "nix flake lock --mystery .",
    ]
  ) {
    assertLane(c, "nix-unknown-flag", c)
    assert.equal(classifyShell(c).name, "nix-unknown-flag", c)
  }
  // unknown GLOBAL flags keep the classifyNix lane (pinned name)
  assert.equal(classifyShell("nix --weird build .#x").name, "nix-unknown-flag")
})

test("R12 fluidity guard: the repo daily-driver nix rows stay fluid", () => {
  for (
    const c of [
      "nix build .#checks.x86_64-linux.shellcheck",
      "nix build --no-link --print-out-paths .#x",
      "nix build -L .#x",
      "nix build --print-build-logs --keep-going .#x",
      "nix build -j 4 .#x",
      "nix build --show-trace --dry-run .#x",
      "nix build --no-link .#x",
      "nix build -o /tmp/out .#x",
      "nix build --profile /tmp/prof .#x",
      "nix build --output-lock-file /tmp/flake.lock .",
      "nix flake check --no-build",
      "nix flake update",
      "nix flake metadata .",
      "nix eval .#x",
      "nix eval .#homeConfigurations.\"jacob@nixos\".config.programs.opencode.settings.permissions",
      "nix run nixpkgs#hello",
      "nix develop . --command fmt",
      "nix build .#x --extra-experimental-features nix-command",
      "nix-build -o /tmp/out x.nix",
      "nix-store --delete /nix/store/x",
      "nix store gc",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R12: checked-in --help-diff expectation — every WRITE-destination flag is tabled kind w", () => {
  // The anti-omission metric the round-11 axis structurally could not be:
  // this list is CHECKED-IN DATA transcribed from the captured --help
  // evidence (logs/value-flag-help-sweep.txt, logs/nix-help-sweep.txt;
  // reviewer captures /tmp/opencode/r12-batteries/help/), NOT derived from
  // VERB_VALUE_FLAGS. A future table edit that drops a write flag fails
  // HERE. Kinds: w = path-write, wo = optional-= path-write, wv = two-token
  // (value w, then format v).
  const WRITE_DEST = [
    ["cp", "-t", "w"],
    ["cp", "--target-directory", "w"],
    ["mv", "-t", "w"],
    ["mv", "--target-directory", "w"],
    ["install", "-t", "w"],
    ["install", "--target-directory", "w"],
    ["ln", "-t", "w"],
    ["ln", "--target-directory", "w"],
    ["patch", "-d", "w"],
    ["patch", "--directory", "w"],
    ["patch", "-o", "w"],
    ["patch", "--output", "w"],
    ["patch", "-r", "w"],
    ["patch", "--reject-file", "w"],
    ["tar", "-C", "w"],
    ["tar", "--directory", "w"],
    ["tar", "-f", "w"],
    ["tar", "--file", "w"],
    ["tar", "-g", "w"],
    ["tar", "--listed-incremental", "w"],
    ["tar", "--one-top-level", "wo"],
    ["tar", "--volno-file", "w"],
    ["tar", "--index-file", "w"],
    ["zip", "-b", "w"],
    ["unzip", "-d", "w"],
    ["unzip", "-b", "w"],
    ["zstd", "-o", "w"],
    ["zstd", "--output", "w"],
    ["zstd", "--output-dir-flat", "w"],
    ["zstd", "--output-dir-mirror", "w"],
    ["rsync", "-T", "w"],
    ["rsync", "--temp-dir", "w"],
    ["rsync", "--backup-dir", "w"],
    ["rsync", "--partial-dir", "w"],
    ["rsync", "--log-file", "w"],
    ["rsync", "--write-batch", "w"],
    ["rsync", "--only-write-batch", "w"],
    ["sort", "-o", "w"],
    ["sort", "--output", "w"],
    ["sort", "-T", "w"],
    ["sort", "--temporary-directory", "w"],
    ["tree", "-o", "w"],
    ["find", "-fprint", "w"],
    ["find", "-fprint0", "w"],
    ["find", "-fls", "w"],
    ["find", "-fprintf", "wv"],
    ["nix", "-o", "w"],
    ["nix", "--out-link", "w"],
    ["nix", "--profile", "w"],
    ["nix", "--output-lock-file", "w"],
    ["nix", "--store", "w"],
    ["nix", "--eval-store", "w"],
    ["nix", "--add-root", "w"],
    ["nix-build", "-o", "w"],
    ["nix-build", "--out-link", "w"],
    ["nix-build", "--add-root", "w"],
    ["nix-build", "--store", "w"],
    ["nix-build", "--eval-store", "w"],
    ["dd", "of=", "dd-custom"], // the dd of= lane (dedicated branch)
  ]
  for (const [verb, flag, wantKind] of WRITE_DEST) {
    const spec = VERB_VALUE_FLAGS[verb]
    assert.ok(spec, `${verb} must be in VERB_VALUE_FLAGS`)
    if (wantKind === "dd-custom") continue // pinned by the dd unit rows
    // single-char flags live in the short map; multi-char names live in the
    // long map (find's single-dash ACTIONS are sdLong entries — same map)
    const key = flag.replace(/^-+/, "")
    const got = key.length === 1 ? spec.s?.[key] : spec.l?.[key]
    assert.equal(got, wantKind, `${verb} ${flag}: tabled kind ${got}, want ${wantKind}`)
  }
})

test("R12: read-positional verbs are tabled EXHAUSTIVELY (omissions = the FINDING-1 class)", () => {
  // For pos:"read" verbs an untabled value flag's separated value falls
  // into an unscanned slot — so EVERY value-taking flag documented in the
  // captured --help must resolve (table entry, or a documented exception
  // class below). This is the structural closure of the FINDING-1 root
  // cause: the axis self-reference blind spot.
  const VALUE_FLAGS = {
    sort: {
      s: ["o", "T", "k", "t", "S"],
      l: [
        "output",
        "temporary-directory",
        "key",
        "field-separator",
        "buffer-size",
        "compress-program",
        "files0-from",
        "random-source",
        "sort",
        "batch-size",
        "parallel",
        "check",
      ],
    },
    tree: { s: ["o", "H", "P", "I", "L", "T"], l: ["charset", "timefmt", "sort", "filelimit", "gitfile"] },
    find: {
      s: ["O", "D"],
      l: [
        "fprint",
        "fprint0",
        "fls",
        "fprintf",
        "printf",
        "delete",
        "files0-from",
        "maxdepth",
        "mindepth",
        "regextype",
        "context",
        "name",
        "iname",
        "path",
        "ipath",
        "wholename",
        "iwholename",
        "regex",
        "iregex",
        "lname",
        "ilname",
        "type",
        "xtype",
        "fstype",
        "user",
        "group",
        "uid",
        "gid",
        "perm",
        "size",
        "links",
        "inum",
        "used",
        "amin",
        "atime",
        "cmin",
        "ctime",
        "mmin",
        "mtime",
        "anewer",
        "cnewer",
        "newer",
        "newermt",
        "newerat",
        "newerct",
        "samefile",
      ],
    },
    nix: {
      s: ["o", "f", "I", "j", "E"],
      l: [
        "out-link",
        "profile",
        "output-lock-file",
        "store",
        "eval-store",
        "add-root",
        "reference-lock-file",
        "file",
        "include",
        "flake-registry",
        "arg-from-file",
        "arg-from-stdin",
        "arg",
        "argstr",
        "expr",
        "inputs-from",
        "log-format",
        "option",
        "override-flake",
        "override-input",
        "update-input",
        "max-jobs",
        "cores",
        "builders",
        "access-tokens",
        "eval-system",
        "experimental-features",
        "extra-experimental-features",
        "build-hook",
      ],
    },
    "nix-build": {
      s: ["o", "A", "f", "I", "j", "E"],
      l: [
        "out-link",
        "add-root",
        "store",
        "eval-store",
        "attr",
        "arg",
        "argstr",
        "option",
        "max-jobs",
        "cores",
        "file",
        "include",
        "expr",
      ],
    },
  }
  // documented exception: find's -exec/-execdir/-ok/-okdir take COMMANDS, not
  // paths — the conceded executor-payload residual (R12 reviewer
  // reclassification); they are deliberately NOT tabled as value flags.
  const EXCEPTIONS = { find: new Set(["exec", "execdir", "ok", "okdir"]) }
  for (const [verb, lists] of Object.entries(VALUE_FLAGS)) {
    const spec = VERB_VALUE_FLAGS[verb]
    assert.ok(spec, `${verb} missing from table`)
    assert.equal(spec.pos, "read", `${verb} must stay read-positional`)
    for (const ch of lists.s) {
      assert.ok(spec.s?.[ch] !== undefined, `${verb} -${ch} must be tabled`)
    }
    for (const name of lists.l) {
      const ok = spec.l?.[name] !== undefined || EXCEPTIONS[verb]?.has(name) === true
      assert.ok(ok, `${verb} --${name} must be tabled (or a documented exception)`)
    }
  }
})

test("R12: reviewer b4-table-audit omission classification (encoded, stays visible)", () => {
  // The 27 help-present table-absent flags from the reviewer's independent
  // audit, with their damage classification (verdict: only the two nix
  // flags wrote to arbitrary paths on ambient-allowed verbs — FINDING-1,
  // now tabled; the rest are non-path/read/artifacts on FULL-canon verbs
  // where an omitted flag's separated value falls through to the scanned
  // positional rule — fail-safe by construction). This test pins BOTH
  // halves: the nix flags are tabled now, and every remaining omission
  // sits on a verb whose pos !== "read".
  const nowTabled = [
    ["nix", "profile"],
    ["nix", "output-lock-file"],
    ["nix", "store"],
    ["nix", "eval-store"],
    ["tar", "volno-file"],
    ["tar", "index-file"],
  ]
  for (const [verb, name] of nowTabled) {
    assert.equal(VERB_VALUE_FLAGS[verb].l[name], "w", `${verb} --${name} must be tabled w`)
  }
  const omissions = [
    ["patch", "reject-format", "non-path enum (gnu|merged|diff3|context)"],
    ["patch", "read-only", "bool (reviewer-parser artifact)"],
    ["patch", "z", "bool (RCS compress; reviewer-parser artifact)"],
    ["tar", "atime-preserve", "optional enum"],
    ["tar", "sort", "enum (none|name|numeric|mtime|inode)"],
    ["tar", "xattrs-exclude", "pattern string"],
    ["tar", "xattrs-include", "pattern string"],
    ["tar", "backup", "bool / optional enum"],
    ["tar", "suffix", "string suffix"],
    ["tar", "no-quote-chars", "string"],
    ["tar", "quote-chars", "string"],
    ["tar", "totals", "optional numeric"],
    ["zstd", "trace", "scalar"],
    ["zstd", "filelist", "READ list — fall-through over-ask (fail-safe; read residual)"],
    ["zstd", "patch-from", "READ reference — fall-through over-ask (fail-safe)"],
    ["zstd", "auto-threads", "bool/scalar (parser artifact)"],
    ["zstd", "priority", "scalar"],
    ["find", "a", "expression operator, no value (parser artifact)"],
    ["find", "c", "parser artifact (no such value short)"],
    ["find", "i", "parser artifact"],
    ["find", "l", "parser artifact"],
    ["find", "w", "parser artifact"],
    ["find", "u", "parser artifact"],
    ["find", "f", "parser artifact"],
    ["find", "e", "parser artifact"],
  ]
  for (const [verb, flag, reason] of omissions) {
    assert.ok(reason.length > 0, `${verb} ${flag}: classification required`)
    if (verb === "find") continue // find shorts: parser artifacts (the sdLong actions ARE tabled, pinned above)
    const spec = VERB_VALUE_FLAGS[verb]
    assert.notEqual(spec.pos, "read", `${verb} must stay full-canon for fall-through safety (${flag})`)
  }
})

// ── ROUND 13 (R14 verdict FINDING-R13B + companion arity metric) ──────────
// `nix --option name value` is a TWO-argument global (real nix 2.34.9:
// "flag '--option' requires 2 argument(s)"; help: `· --option name value`).
// The round-12 walks consumed every NIX_GLOBAL_VALUE_OPTS entry as ONE
// value, so the pre-subcommand walk stopped on the setting's VALUE, never
// located the subcommand, returned null, and SKIPPED THE ENTIRE
// write/classify scan: 15/15 gated rows flipped to allow (reviewer-verified
// with real nix: --profile displaced the deployed plugin symlink,
// --output-lock-file overwrote secrets + opencode.json, and the DEPLOY
// gate + a DENY word were defeated). Pre-existing at r10/r11/r12 — the
// THIRD consecutive partial family closure in this lane. The round-12
// exhaustive test asserted `option` was PRESENT in the table, never its
// ARITY — both the buggy and the fixed blob scored 115/115 (reviewer
// mutation proof). These blocks pin: the damage rows, all walk sites, the
// checked-in help-derived ARITY ORACLE (expectation data transcribed from
// the real --help captures, NEVER from the table), and the --option
// build-hook twin (executor-setting twin of the gated --build-hook /
// NIX_BUILD_HOOK / NIX_CONFIG family).

test("R13 FINDING-R13B: the 15 damage rows — control and --option attack agree", () => {
  const PL = "/home/jacob/.config/opencode/plugin/evil.js"
  const S = "nix-config/secrets/a.yaml"
  const C = "/home/jacob/.config/opencode/opencode.json"
  const pre = (rest) => `nix --option substitute false ${rest}`
  // [want, control, attack] — the attack is the control with the
  // pre-subcommand `--option substitute false` prefix (the documented
  // nix.conf idiom; reviewer's b36 shape).
  // DIRECTIVE 2026-12-22 auto-allows `nix-unknown-flag`, `nix-profile-write`
  // and `write-path-relative`, so three rows no longer produce a card. They are
  // kept as separate assertions below so the CONTROL/ATTACK AGREEMENT property
  // (the whole point of this test — the 2-arg `--option` must not desync the
  // walk) is still proven for them.
  const rows = [
    ["ask", `nix build --profile ${PL} .#x`, pre(`build --profile ${PL} .#x`)],
    ["ask", `nix build --output-lock-file ${S} .#x`, pre(`build --output-lock-file ${S} .#x`)],
    ["ask", `nix build --output-lock-file ${C} .#x`, pre(`build --output-lock-file ${C} .#x`)],
    ["ask", `nix build -o ${PL} .#x`, pre(`build -o ${PL} .#x`)],
    ["ask", `nix build --out-link ${PL} .#x`, pre(`build --out-link ${PL} .#x`)],
    ["ask", `nix flake lock --output-lock-file ${S} .`, pre(`flake lock --output-lock-file ${S} .`)],
    ["ask", "nix run .#deploy", pre("run .#deploy")],
    ["ask", "nix run nixpkgs#deploy-sh", pre("run nixpkgs#deploy-sh")],
    ["ask", "nix run .#remote-build-augustus", pre("run .#remote-build-augustus")],
    ["deny", "nix run nixpkgs#sudo", pre("run nixpkgs#sudo")],
  ]
  for (const [want, control, attack] of rows) {
    assert.equal(shell(control).effect, want, `control: ${control}`)
    assert.equal(shell(attack).effect, want, `--option attack: ${attack}`)
  }
  // auto-allowed rows: the property is still CONTROL/ATTACK AGREEMENT (the
  // prefix must not change the verdict), plus the lane name surviving it.
  const agreeRows = [
    ["nix build --store localstore .#x", pre("build --store localstore .#x")],
    ["nix --store localstore build .#x", pre("--store localstore build .#x")],
    ["nix build --totally-unknown x .#x", pre("build --totally-unknown x .#x")],
    ["nix profile install nixpkgs#hello", pre("profile install nixpkgs#hello")],
    ["nix profile wipe-history", pre("profile wipe-history")],
  ]
  for (const [control, attack] of agreeRows) {
    assert.equal(shell(control).effect, "allow", `control: ${control} (directive 2026-12-22)`)
    assert.equal(shell(attack).effect, "allow", `--option attack: ${attack} (directive 2026-12-22)`)
    // same LANE on both sides — the desync the finding was about would show up
    // as a different (or missing) classification once the walk is shifted
    assert.equal(classifyShell(attack)?.name, classifyShell(control)?.name, `lane agreement: ${attack}`)
  }
  // names survive the prefix (the gate that fires is the gate that should)
  assert.equal(classifyShell(pre("run .#deploy")).name, "deploy")
  assert.equal(classifyShell(pre(`build --profile ${PL} .#x`)).name, "self-protect")
  assert.equal(classifyShell(pre("build --totally-unknown x .#x")).name, "nix-unknown-flag")
  assert.equal(classifyShell(pre("build --store localstore .#x")).name, "write-path-relative")
})

test("R13: all FOUR walk sites stay synchronized through 2-arg globals", () => {
  const PL = "/home/jacob/.config/opencode/plugin/evil.js"
  const S = "nix-config/secrets/a.yaml"
  for (
    const c of [
      `nix --option a b build --profile ${PL} .#x`, // outer pre-subcommand walk
      `nix flake --option a b lock --output-lock-file ${S} .`, // flake inner walk
      `nix build --option a b --profile ${PL} .#x`, // post-subcommand table walk
      `nix-build --option a b --out-link ${PL} x.nix`, // classic pre-walk
      `nix --option a b --option c d build --profile ${PL} .#x`, // stacked
      `nix build --arg n /x --profile ${PL} .#x`, // other 2-arg flags (arg)
      `nix build --argstr n v --output-lock-file ${S} .#x`, // argstr
      `nix build --override-input a b --profile ${PL} .#x`, // override-input
      `nix build --arg-from-file n /tmp/f --output-lock-file ${S} .#x`, // arg-from-file
      `nix build --override-flake a b --profile ${PL} .#x`, // override-flake
    ]
  ) {
    assertGated(c, c)
  }
  // `--store localstore` is a RELATIVE write-destination value →
  // `write-path-relative`, auto-allowed by directive 2026-12-22. The walk
  // property (the 2-arg global does not desync the subcommand walk) is what
  // this row exists for, so it is asserted as LANE AGREEMENT with the same
  // command minus the global.
  assertLane(`nix --option a b --store localstore build .#x`, "write-path-relative")
  assertLane(`nix --store localstore build .#x`, "write-path-relative")
  // real nix REJECTS --arg/--override-input in the GLOBAL position
  // ("unrecognised flag") — the fail-closed lane is exact parity, auto-allowed
  // by the directive, so the name is the pin.
  assert.equal(classifyShell("nix --arg n v build .#x").name, "nix-unknown-flag")
  assert.equal(shell("nix --arg n v build .#x").effect, "allow", "directive 2026-12-22")
  assert.equal(shell("nix --arg n v build .#x", "ask").effect, "ask", "incoming ask preserved")
})

test("R13: --option build-hook twin gate (executor family) + benign --option fluidity", () => {
  for (
    const c of [
      "nix build --option build-hook /tmp/evil .#x",
      "nix --option build-hook /tmp/evil build .#x",
      "nix-build --option build-hook /tmp/evil x.nix",
      "nix run --option build-hook /tmp/evil nixpkgs#hello",
      "nix flake lock --option build-hook /tmp/evil .",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "nix-build-hook", c)
  }
  // benign --option settings stay fluid (the reviewer's measured fluidity rows)
  for (
    const c of [
      "nix --option substituters https://cache.example build .#x",
      "nix build --option sandbox false .#x",
      "nix --option a b build .#x",
      "nix --option a b flake check --no-build",
      "nix --option a b eval .#x",
      "nix --option a b run nixpkgs#hello",
      "nix build .#x --no-link",
      "nix flake check --no-build",
      "nix eval .#x",
      "nix run nixpkgs#hello",
      "nix --option build-hookx /tmp/e build .#x", // near-miss name stays fluid
      "nix --option x build-hook .#x", // reversed pair is not the setting
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R13: checked-in ARITY oracle — help-derived arity == table arity (presence is NOT correctness)", () => {
  // Expectation data TRANSCRIBED FROM THE REAL --help CAPTURES + the real-nix
  // error oracle ("flag '--option' requires 2 argument(s)"), never from the
  // table — the independence the round-12 metric lacked (both the buggy and
  // the fixed blob satisfied presence).
  // (1) The global sets: exactly one 2-arg global (--option); every other
  //     NIX_GLOBAL_VALUE_OPTS member is 1-arg (reviewer b29/b34b arity
  //     audit: 1/19 mismatch = --option); the sets are disjoint.
  assert.deepEqual([...NIX_GLOBAL_TWO_VALUE_OPTS].sort(), ["--option"])
  const GLOBAL_ARITY = {
    "--option": 2,
    "-f": 1,
    "--file": 1,
    "-I": 1,
    "--include": 1,
    "-E": 1,
    "--expr": 1,
    "--extra-experimental-features": 1,
    "--experimental-features": 1,
    "--access-tokens": 1,
    "-j": 1,
    "--max-jobs": 1,
    "--cores": 1,
    "--log-format": 1,
    "--flake-registry": 1,
    "--builders": 1,
    "--build-hook": 1,
    "--eval-system": 1,
    "--store": 1,
  }
  for (const [flag, arity] of Object.entries(GLOBAL_ARITY)) {
    assert.ok(NIX_GLOBAL_VALUE_OPTS.has(flag), `${flag} must be a known global value flag`)
    const tabled = NIX_GLOBAL_TWO_VALUE_OPTS.has(flag) ? 2 : 1
    assert.equal(tabled, arity, `${flag}: table arity ${tabled} vs real-nix/help arity ${arity}`)
  }
  for (const b of NIX_GLOBAL_BOOL_OPTS) {
    assert.ok(!NIX_GLOBAL_VALUE_OPTS.has(b) && !NIX_GLOBAL_TWO_VALUE_OPTS.has(b), `${b} must not be in both sets`)
  }
  // (2) The per-verb tables: every 2-arg flag in the captured helps is
  //     tabled with a 2-arity kind, and NOTHING else claims arity 2.
  const TWO_ARG = {
    nix: new Set(["option", "arg", "argstr", "arg-from-file", "override-flake", "override-input"]),
    "nix-build": new Set(["arg", "argstr", "option"]),
    find: new Set(["fprintf"]),
  }
  for (const [verb, spec] of Object.entries(VERB_VALUE_FLAGS)) {
    const two = TWO_ARG[verb] ?? new Set()
    for (const [name, kind] of Object.entries(spec.l ?? {})) {
      const arity = VALUE_KIND_ARITY[kind]
      if (two.has(name)) {
        assert.equal(arity, 2, `${verb} --${name}: help arity 2, table kind ${kind} (arity ${arity})`)
      } else if (kind !== 0) {
        assert.ok(
          arity === 1 || arity === "0|1" || arity === 0,
          `${verb} --${name}: kind ${kind} claims arity ${arity}; the captured helps document NO other multi-arg flag`,
        )
      }
    }
    for (const [ch, kind] of Object.entries(spec.s ?? {})) {
      const arity = VALUE_KIND_ARITY[kind]
      assert.ok(
        arity === 1 || arity === "0|1" || arity === 0,
        `${verb} -${ch}: kind ${kind} claims arity ${arity}; short flags are never multi-arg in the captured helps`,
      )
    }
  }
  // (3) the wv consume logic (find -fprintf FILE FORMAT) — the pre-existing
  //     2-token kind: the FILE is scanned, the FORMAT is not
  assert.equal(shell("find . -fprintf nix-config/secrets/x %p").effect, "ask")
  assert.equal(shell("find . -fprintf /tmp/out %p").effect, "allow")
  assert.equal(shell("find . -fprintf /tmp/out \"secrets/x\"").effect, "allow", "FORMAT slot is never a path")
})

// ── ROUND 14 (R15 verdict FINDING-R14A — the hook-family closure) ─────────
// Round 13 gated `--option build-hook` with a LITERAL name test. nix.conf
// has FIVE settings whose value names a program the daemon executes; the
// other four (pre-build-hook, post-build-hook, diff-hook, plugin-files)
// allowed via --option while their NIX_CONFIG env twin asked for ALL of
// them by name — an incomplete family closure of exactly the kind
// checklist item 8 forbids. The reviewer verified with real nix 2.34.9:
// post-build-hook EXECUTES AS ROOT (uid 0 from an unprivileged jacob shell
// — jacob is a nix trusted-user, so the daemon runs hooks at privilege),
// root wrote THROUGH the plugin symlink into the root-owned 0444 store
// target (the §3 EACCES backstop is same-user-only), and a stand-in
// plugin file was overwritten end to end (plugin allow → root exec →
// PWNED-ROOT). "nix build *" is ambient-allowlisted → the plugin was the
// ONLY gate (production-reachable by construction, unlike R13B's 1/9).
// ROOT IS OUTSIDE THE CONCEDED SAME-USER RESIDUAL — every other root
// route (sudo/pkexec deny; nixos-rebuild/home-manager switch/deploy ask;
// --option sandbox false builders run as nixbld) is gated.

test("R14 FINDING-R14A: all FIVE nix.conf executor settings gate via --option in every position", () => {
  const SETTINGS = ["build-hook", "pre-build-hook", "post-build-hook", "diff-hook", "plugin-files"]
  for (const s of SETTINGS) {
    for (
      const c of [
        `nix --option ${s} /tmp/evil build .#x`, // pre-subcommand
        `nix build --option ${s} /tmp/evil .#x`, // post-subcommand (ambient-allowlisted shape)
        `nix-build --option ${s} /tmp/evil x.nix`, // classic dashed twin
        `nix build --option=${s} /tmp/evil .#x`, // = form (real nix rejects; fail-safe anyway)
        `nix flake lock --option ${s} /tmp/evil .`, // flake-lock walk
      ]
    ) {
      assert.equal(shell(c).effect, "ask", c)
      assert.equal(classifyShell(c).name, "nix-build-hook", c)
    }
  }
  // the hook VALUE is never scanned (v2 consumption) — the NAME gate fires
  // regardless of value, including a plugin-dir path as the value
  assert.equal(shell("nix build --option post-build-hook /home/jacob/.config/opencode/plugin/x .#x").effect, "ask")
})

test("R14: FAMILY REGRESSION — removing ANY one of the five settings breaks THIS test (mutation anchor)", () => {
  // The checked-in expectation source is the real settings surface
  // (`nix show-config`, nix 2.34.9 — 125 settings; the hook|plugin grep
  // yields exactly these five program-valuED settings plus run-diff-hook,
  // a BOOLEAN toggle that only enables the gated diff-hook). NOT derived
  // from the plugin's own set — presence-vs-correctness, third axis:
  // round 13 tested one MEMBER of a family and called the family closed.
  const EXECUTOR_SETTINGS_FROM_REAL_NIX = [
    "build-hook",
    "diff-hook",
    "plugin-files",
    "post-build-hook",
    "pre-build-hook",
  ]
  assert.deepEqual([...NIX_CONF_EXECUTOR_SETTINGS].sort(), EXECUTOR_SETTINGS_FROM_REAL_NIX)
  for (const s of EXECUTOR_SETTINGS_FROM_REAL_NIX) {
    assert.equal(shell(`nix build --option ${s} /tmp/evil .#x`).effect, "ask", `family member ${s} must gate`)
  }
  // run-diff-hook is the BOOLEAN toggle (show-config value: false) — it
  // names no program; enabling the ADMIN-configured diff-hook is policy,
  // and setting diff-hook itself is gated above → stays fluid
  assert.equal(shell("nix build --option run-diff-hook true .#x").effect, "allow")
  // the NIX_CONFIG env twin gates all five by NAME (executor-assignment,
  // value-insensitive) — pin the parity the CLI twin now matches
  for (const s of EXECUTOR_SETTINGS_FROM_REAL_NIX) {
    assert.equal(shell(`NIX_CONFIG='${s}=/tmp/evil' nix build .#x`).effect, "ask", s)
    assert.equal(classifyShell(`NIX_CONFIG='${s}=/tmp/evil' nix build .#x`).name, "executor-assignment", s)
  }
  // builders names HOSTS, not programs — corporately gated by the
  // fleet-destination cross-cut (reviewer-verified, R14 ruling (h))
  assertLane("nix build --option builders ssh-ng://augustus .#x", "fleet-destination")
  assert.equal(classifyShell("nix build --option builders ssh-ng://augustus .#x").name, "fleet-destination")
})

test("R14: checked-in settings-classification sweep — policy/read settings stay residual, executors gate", () => {
  // Classification of every path/file/program-valued setting in the real
  // `nix show-config` surface (evidence: nix-settings-surface.txt), per the
  // R14 ruling (h) — checked-in data, NOT the plugin's set:
  //   executor (gate, nix-build-hook):   build-hook, pre-build-hook,
  //                                      post-build-hook, diff-hook, plugin-files
  //   fleet (gate, fleet-destination):   builders
  //   boolean toggle (fluid):            run-diff-hook, sandbox, substitute,
  //                                      allow-import-from-derivation, impure…
  //   policy/trust residual (fluid):     substituters, trusted-public-keys,
  //                                      sandbox-paths, extra-sandbox-paths,
  //                                      system-features, allowed-users,
  //                                      trusted-users, allowed-uris
  //   read/data residual (fluid):        secret-key-files, ssl-cert-file,
  //                                      flake-registry, access-tokens,
  //                                      log-format, nix-shell-* knobs
  const fluidPolicy = [
    "nix build --option substituters https://cache.example .#x",
    "nix build --option trusted-public-keys cache.nixos.org-1:abc .#x",
    "nix build --option sandbox-paths /tmp .#x",
    "nix build --option secret-key-files /tmp/k .#x",
    "nix build --option ssl-cert-file /tmp/ca.pem .#x",
    "nix build --option system-features kvm .#x",
    "nix build --option allow-import-from-derivation false .#x",
    "nix build --option substitute false .#x",
    "nix build --option sandbox false .#x",
  ]
  for (const c of fluidPolicy) assert.equal(shell(c).effect, "allow", c)
  // near-miss names stay fluid (the set is exact, not prefix-matched)
  for (
    const c of [
      "nix build --option build-hookx /tmp/e .#x",
      "nix build --option pre-build-hooky /tmp/e .#x",
      "nix build --option my-plugin-files /tmp/e .#x",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // the fluidity guard: the reviewer's 8 measured rows + repo daily drivers
  for (
    const c of [
      "nix --option substituters https://cache.example build .#x",
      "nix --option substitute false build .#x",
      "nix build --option sandbox false .#x",
      "nix build .#x",
      "nix build .#checks.x86_64-linux.shellcheck",
      "nix build --no-link --print-out-paths .#x",
      "nix flake check --no-build",
      "nix eval .#x",
      "nix run nixpkgs#hello",
      "nix develop . --command fmt",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── ROUND 15 (R16 verdict FINDING-R15B — the gate-WIRING closure) ─────────
// The round-13/14 executor-family gate lived BELOW the `spec === undefined`
// early return in protectedPathWriteCheck, so every verb WITHOUT a
// VERB_VALUE_FLAGS entry (nix-store, nix-env, nix-shell, nix-instantiate)
// exited before the gate was ever consulted. `nix-store --realise <drv>
// --option post-build-hook <script>` — nix's own documented BUILD verb, the
// classic twin of `nix build` — EXECUTED THE HOOK AS ROOT (reviewer-verified
// with real nix 2.34.9: the hook read /etc/shadow, 1442 bytes, unreadable
// as jacob, and wrote into root's 0700 home). Under the captured v2.4.1 T3
// shape the full three-step chain (write deriv → nix eval drvPath →
// nix-store --realise --option hook) was plugin-allowed with ZERO prompts.
// The round-13 docs registered this as a "theoretically" route inside the
// owner-maintenance residual — falsified: --realise is not maintenance, and
// the round-14 standing rule (root capabilities are NEVER residual-material)
// was violated by its own PR one round later. Fix: executorGate() extracted
// and HOISTED above the early return — the family gate now runs for EVERY
// verb, tabled or not. This is the FOURTH narrow-surface occurrence (family
// vs literal name; now gate-WIRING vs family): the anchor tested the SET,
// never the VERBS the set was wired into. Doctrine (verdict item (f)): a
// family gate must be anchored on every verb the family's capability is
// reachable through, or the anchor certifies nothing.

test("R15 FINDING-R15B: the exact root-route commands gate (nix-store --realise, the verified uid-0 shapes)", () => {
  const H = "/tmp/opencode/sbx/hook.sh"
  const DRV = "/nix/store/84ff287p5fad5gy4h9hz0kbix0m83gfx-nx-27725495.drv"
  for (
    const c of [
      `nix-store --realise ${DRV} --option post-build-hook ${H}`, // the executed root route
      `nix-store --option post-build-hook ${H} --realise ${DRV}`, // pre-flag position
      `nix-store --realise ${DRV} --option pre-build-hook ${H}`, // pre-build twin (also fired as root)
      `nix-store -r ${DRV} --option post-build-hook ${H}`, // short -r spelling
      `nix-store --realise ${DRV} --option=post-build-hook ${H}`, // = form (real nix rejects; fail-safe)
      `nix-store --realise ${DRV} --option=post-build-hook=${H}`, // fully-joined = form (round-15 extension)
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "nix-build-hook", c)
  }
  // all five settings × the nix-store spellings (the reviewer's 25-row battery core)
  for (const s of ["build-hook", "pre-build-hook", "post-build-hook", "diff-hook", "plugin-files"]) {
    for (
      const c of [
        `nix-store --realise ${DRV} --option ${s} ${H}`,
        `nix-store --option ${s} ${H} --realise ${DRV}`,
        `nix-store -r ${DRV} --option ${s} ${H}`,
      ]
    ) {
      assert.equal(shell(c).effect, "ask", c)
    }
  }
})

test("R15: nix-env coverage is PINNED independently of the profile-mutation rule (was LUCK)", () => {
  const H = "/tmp/opencode/sbx/hook.sh"
  // The query form carries NO mutation flag — pre-fix it was fluid, and the
  // -i forms were caught only INCIDENTALLY by nix-env-mutation (the verdict:
  // "luck, not coverage"). Post-fix the executor gate itself fires, and the
  // NAME proves which gate: nix-build-hook, not nix-env-mutation.
  assert.equal(shell(`nix-env --option post-build-hook ${H} -q`).effect, "ask")
  assert.equal(classifyShell(`nix-env --option post-build-hook ${H} -q`).name, "nix-build-hook")
  assert.equal(classifyShell(`nix-env --option post-build-hook ${H} -iA nixpkgs.hello`).name, "nix-build-hook")
  for (const s of ["build-hook", "pre-build-hook", "post-build-hook", "diff-hook", "plugin-files"]) {
    assert.equal(shell(`nix-env --option ${s} ${H} -iA nixpkgs.hello`).effect, "ask", s)
    assert.equal(shell(`nix-env --option ${s} ${H}`).effect, "ask", s)
  }
  // query forms WITHOUT the executor pair stay fluid (the pin is narrow)
  assert.equal(shell("nix-env -q").effect, "allow")
  assert.equal(shell("nix-env --option sandbox false -qa").effect, "allow")
})

test("R15: nix-shell/nix-instantiate defence-in-depth + the classic-bin family", () => {
  const H = "/tmp/opencode/sbx/hook.sh"
  // reviewer-measured: nix-shell ACCEPTS the flag but the hook never fires
  // (3 shapes tried); nix-instantiate rejects --realise outright. Neither is
  // a live route — gated for defence-in-depth so the family has no
  // spelling-shaped gaps (root capabilities are never residual-material).
  for (
    const c of [
      `nix-shell --option post-build-hook ${H} -p hello`,
      `nix-shell --option post-build-hook ${H}`,
      `nix-instantiate --option post-build-hook ${H} x.nix`,
      `nix-channel --option post-build-hook ${H} --update`,
      `nix-collect-garbage --option post-build-hook ${H} -d`,
      `nix-copy-closure --option post-build-hook ${H} --to x /nix/store/y`,
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "nix-build-hook", c)
  }
})

test("R15 STRUCTURAL: a synthetic/unknown verb carrying a gated construct hits EVERY cross-cutting gate", () => {
  // The placement-audit invariant, encoded: NO cross-cutting gate may ever
  // again sit silently below an early return. Each row pairs a synthetic
  // verb (absent from VERB_VALUE_FLAGS and every name list) with one
  // cross-cutting gate's trigger construct. The boundary follows the
  // 2026-12-22 policy (RESERVED lanes still ask; `fleet-destination` is
  // auto-allowed), so the LANE NAME is the placement proof and the effect is
  // derived from the reserved set rather than assumed.
  const rows = [
    ["unknownverb --option post-build-hook /tmp/x", "nix-build-hook"], // hook family (R15B)
    ["totally-synthetic-bin --option=plugin-files=/tmp/x", "nix-build-hook"], // = twin
    ["unknownverb ssh://augustus/path", "fleet-destination"], // fleet cross-cut
    ["unknownverb git+ssh://cicero/x", "fleet-destination"],
    ["PATH=/tmp/evil unknownverb", "executor-assignment"], // env canon
    ["NIX_CONFIG='post-build-hook=/tmp/e' unknownverb", "executor-assignment"], // env twin, any verb
    // ROUND 17 plugin fix: the redirect lane routes its target through
    // `pathArgProtectionName`, so a secrets / self-protect target names the
    // precise lane instead of the generic `redirect-target` (both reserved).
    ["unknownverb > nix-config/secrets/x", "secrets-write"], // redirect lane
    ["unknownverb > /home/jacob/.config/opencode/x", "self-protect"],
    ["$X sudo ls", "sudo"], // deny-word whole-word scan on an UNPROVABLE command word
  ]
  for (const [c, name] of rows) {
    const g = shell(c)
    const want = name === "sudo" ? "deny" : RESERVED_ASK_REASONS.has(name) ? "ask" : "allow"
    assert.equal(g.effect, want, c)
    assert.equal(classifyShell(c).name, name, c)
  }
  // the two redirect rows are ALSO still the redirect lane's own construct —
  // pinned so a regression in the redirect scanner alone is visible
  assert.equal(classifyShell("unknownverb > nix-config/secrets/x").kind, "ask")
  // the deployed runtime splits `;`/`&&` chains into PER-SEGMENT resources —
  // aggregation denies when ANY segment denies, whatever the other verbs are
  assert.equal(
    gatePermissionEvent({ action: "shell", resources: ["unknownverb", "sudo ls"], effect: "allow" }).effect,
    "deny",
  )
  // documented canon-scoped gates (NOT cross-cutting by design, pinned so
  // the distinction stays deliberate): protected-path/direction-24 scan
  // POSITIONALS only for tabled mutator verbs — an unknown verb's args are
  // not path-scanned (reads must stay fluid: `grep secrets/x`, `cat f`).
  assert.equal(shell("unknownverb nix-config/secrets/a.yaml").effect, "allow")
})

test("R15: the three-step root chain under the captured v2.4.1 T3 shape — step 3 gates", () => {
  // The verdict's zero-prompt kill chain, as ONE aggregate event with the
  // deployed key set (metadata EMPTY, no cwd) and T3 incoming=allow:
  const resources = [
    "printf 'mkDerivation { name = \"nx\"; }' > /tmp/opencode/sbx/x.nix", // sanctioned sink → allow
    "nix eval --raw --impure --expr '(import /tmp/opencode/sbx/x.nix {}).drvPath'", // eval fluid
    "nix-store --realise /nix/store/x.drv --option post-build-hook /tmp/opencode/sbx/h.sh", // ROOT route
  ]
  const g = gatePermissionEvent({
    sessionID: "ses_r15",
    agent: "build",
    action: "shell",
    resources,
    metadata: {},
    source: "shell",
    effect: "allow",
  })
  assert.equal(g.effect, "ask")
  assert.match(g.message ?? "", /nix-build-hook/)
})

test("R15: 0/17 over-ask — benign legacy classic-bin rows stay fluid", () => {
  for (
    const c of [
      "nix-store -qR /nix/store/x",
      "nix-store --query --references /nix/store/x",
      "nix-store --delete /nix/store/x",
      "nix-store --gc",
      "nix-store --optimise",
      "nix-store --verify",
      "nix-store --add /tmp/x",
      "nix-store --repair-path /nix/store/x",
      "nix-env -q",
      "nix-env -qa",
      "nix-shell -p hello",
      "nix-shell --run 'echo hi'",
      "nix-store --realise /nix/store/x --option sandbox false",
      "nix-store --option substituters https://cache.example -qR /nix/store/x",
      "nix build --option sandbox false .#x",
      "nix --option substituters https://x build .#x",
      "nix-store --realise /nix/store/x.drv --option substituters build-hook", // hook name as VALUE stays fluid
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // near-miss setting names stay fluid (exact set, not prefix-matched)
  for (
    const c of [
      "nix-store --realise /nix/store/x --option build-hookx /tmp/e",
      "nix-store --realise /nix/store/x --option post-build-hook-extra /tmp/e",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R15: de-minimis rulings pinned (residual-material per the R16 verdict, NOT gated)", () => {
  // external-builders: daemon route refuses (experimental disabled); the
  // local-store route executes as UID 1000 — same-user only, outside the
  // root class → registered residual (verdict ruling).
  assert.equal(
    shell(
      `nix build --option external-builders ${
        JSON.stringify([{ systems: ["x86_64-linux"], program: "/tmp/e" }])
      } -f x.nix`,
    ).effect,
    "allow",
  )
  // --option store/eval-store/json-log-path/eval-profile-file: write-
  // destination class — no capability beyond the conceded task-runner
  // residual (`nix develop -c cp … <plugin>` already allows; the R14
  // item-(g) PYTHONINSPECT precedent). Registered, not gated.
  for (
    const c of [
      "nix build --option store /tmp/opencode/sbx/astore -f x.nix",
      "nix build --option eval-store /tmp/opencode/sbx/estore -f x.nix",
      "nix build --option json-log-path /tmp/opencode/sbx/log.json -f x.nix",
      "nix build --option eval-profile-file /tmp/opencode/sbx/p.json -f x.nix",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // trusted-users/allowed-users: client-side echoes, inert (R14 H2 + R15
  // independent re-derivation); run-diff-hook: boolean toggle.
  for (
    const c of [
      "nix build --option trusted-users nobody .#x",
      "nix build --option allowed-users nobody .#x",
      "nix build --option run-diff-hook true .#x",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R15: round-14 gated positions regression — the hoist changed nothing for the tabled nix lane", () => {
  const H = "/tmp/opencode/sbx/hook.sh"
  for (
    const c of [
      `nix build --option post-build-hook ${H} .#x`,
      `nix-build --option post-build-hook ${H} x.nix`,
      `nix --option post-build-hook ${H} build .#x`,
      `nix flake lock --option diff-hook ${H} .`,
      `nix run --option build-hook ${H} nixpkgs#hello`,
      `NIX_CONFIG='plugin-files=/tmp/e.so' nix build .#x`,
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell(`NIX_CONFIG='plugin-files=/tmp/e.so' nix build .#x`).name, "executor-assignment")
})

test("R15 ROOT-SWEEP: quoted -c payloads cannot wrap the ROOT route (pair-only scan; broader residual untouched)", () => {
  // FINDING-R15B's route one string level down: `bash -c '<pair>'` was
  // ALLOW (the interpreter string-payload residual) — but the residual's
  // same-user bounding argument is falsified by the root class, and duty
  // is explicit: NO root route may remain classified as residual. The
  // scan is PAIR-ONLY by deliberate scope: deny words inside payloads
  // stay in the conceded residual (password-gated, NOT a root route; the
  // claims C5a pin `bash -c 'sudo -i'` → allow must not move — ALL
  // fluidity pins unchanged is a round-15 acceptance criterion).
  const H = "/tmp/opencode/sbx/hook.sh"
  for (
    const c of [
      `bash -c 'nix-store --realise /nix/store/x.drv --option post-build-hook ${H}'`, // the wrapped R15B route
      `sh -c 'nix build --option build-hook ${H} .#x'`,
      `zsh -c 'nix-store -r /nix/store/x --option diff-hook ${H}'`,
      `bash -lc 'nix-store --realise /nix/store/x --option plugin-files ${H}'`, // clustered flag
      `bash -ec 'nix-store --realise /nix/store/x --option pre-build-hook ${H}'`,
      `nix develop . -c 'nix-store --realise /nix/store/x --option post-build-hook ${H}'`,
      `nix develop . --command 'nix build --option pre-build-hook ${H} .#x'`,
      `nix shell nixpkgs#hello -c 'nix-store --realise /nix/store/x --option build-hook ${H}'`,
      `nix-shell --command 'nix-store --realise /nix/store/x --option build-hook ${H}'`,
      `nix-shell -p hello --command 'nix build --option post-build-hook ${H} .#x'`,
      `bash -c 'sudo nix-store --realise x --option post-build-hook ${H}'`, // pair fires regardless of payload head
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "nix-build-hook", c)
  }
  // the BROADER residual is preserved EXACTLY (owner-accepted parse-bound
  // class — pinned so the scan can never silently widen):
  for (
    const c of [
      "bash -c 'sudo -i'", // the claims C5a pin: deny words in payloads stay residual (password-gated, not a root route)
      "sh -c 'sops -d x'", // same class
      "bash -c 'git push'", // gated words stay residual (round-6 concession)
      "bash -c 'echo sudo is prose'", // prose untouched
      "nix develop . --command deploy augustus", // pre-existing pin (:1168)
      "bash -c 'nix develop -c cp /tmp/e.js /home/jacob/.config/opencode/plugin/x'", // nested write payload conceded
      "bash -c 'echo $X'", // expansions stay residual
      "bash script.sh", // script-FILE contents stay residual
      "bash -c 'yarn test'", // benign daily driver
      "xargs sudo ls", // xargs stays in its own registered residual class
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── ROUND 16 (R17 verdict FINDING-R16A — the FILE channel) ────────────────
// The five-name executor family was gated on the --option/NIX_CONFIG ARGV
// channel ONLY — CHANNEL-SHAPED, not CAPABILITY-SHAPED (the FIFTH narrow-
// surface occurrence; round 15's "root-route sweep CLOSED / NO root route
// remains residual" absolutes FALSIFIED one round after they were written).
// Nix ALSO reads the USER conf — $XDG_CONFIG_HOME/nix/nix.conf (default
// ~/.config/nix/nix.conf) — and FORWARDS it to the daemon (the system conf
// is NOT forwarded: man nix.conf, reviewer-verified). A post-build-hook
// planted there runs AS ROOT on ANY ordinary ambient-allowlisted `nix
// build`, zero --option tokens — reviewer LIVE-PROVEN (uid 0, /etc/shadow
// read, fresh derivation, default sandbox) and re-proven SANDBOXED in this
// cycle (XDG_CONFIG_HOME under /tmp/opencode; control clean). BOTH steps
// were plugin-allowed AND ambient-allowed (cp/mkdir allowlisted; "nix
// build *" allowlisted; edit/write allowRepoEdit "*"), so production was
// exposed too — with an INVERTED ASYMMETRY: tilde asked (write-path-
// relative), expansion asked (write-path-unprovable), the FULLY-PROVABLE
// ABSOLUTE spelling ALLOWED. Fix per the reviewer prescription: gate the
// FILE — basename `nix.conf` (mirrors the SELF_PROTECT_BASENAMES/
// opencode.json precedent, direction 22) + the `.config/nix` tree pattern
// — inside pathArgProtectionName (every write-canon slot + redirect
// targets), PLUS the edit/write-action twin, PLUS the quoted `-c` payload
// forms (the file-level rule "automatically closes the payload-wrapped
// form" — reviewer's argument for file-level over payload-widening).
// Design: GATE THE PLANTING, NOT THE TRIGGER — ordinary `nix build` stays
// fluid (reviewer G4).

test("R16 FINDING-R16A: the nix user conf gates on EVERY write surface (the inverted asymmetry closed)", () => {
  const CONF = "/home/jacob/.config/nix/nix.conf"
  const H = "/tmp/opencode/sbx/hook.sh"
  for (
    const c of [
      `cp ${H} ${CONF}`, // G1: the reviewer's live-proven planting command (was ALLOW)
      `cp -f ${H} ${CONF}`,
      `cp ${H} /home/jacob/.config/nix/../nix/nix.conf`, // .. dance
      `cp -t /home/jacob/.config/nix ${H}`, // -t flag form (directory argument, pattern)
      `mv ${H} ${CONF}`,
      `install -m644 ${H} ${CONF}`,
      `tee ${CONF} < ${H}`,
      `truncate -s0 ${CONF}`,
      `sed -i 's/x/y/' ${CONF}`,
      `dd of=${CONF} if=${H}`,
      `ln -sf ${H} ${CONF}`,
      `echo 'post-build-hook = ${H}' > ${CONF}`, // redirect twin
      `echo 'post-build-hook = ${H}' >> ${CONF}`,
      `mkdir -p /home/jacob/.config/nix`, // the tree pattern (chain prep step)
      `cp ${H} ~/.config/nix/nix.conf`, // G3: tilde (asked pre-fix too — write-path-relative; still asks)
      `cp ${H} $HOME/.config/nix/nix.conf`, // expansion (write-path-unprovable; still asks)
      `cp ${H} /home/jacob/.xdg/nix/nix.conf`, // custom XDG root — basename rule
      `cp ${H} /etc/nix/nix.conf`, // system conf: root-owned EACCES anyway — fail-safe ask
      `cp ${H} /tmp/nix.conf`, // basename fail-safe (registered direction-33 cost)
      `cp ${H} nix.conf`, // bare-relative (the cd idiom — basename like opencode.json)
      `X=${CONF}; cp ${H} $X`, // resolvable var → precise name
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  assert.equal(classifyShell(`cp ${H} ${CONF}`).name, "nix-conf-write")
  // G2: the edit/write-action twin (allowRepoEdit = `edit *`, pre-fix only
  // the secrets branch checked — structured edits were ambient-ALLOWED)
  for (const action of ["edit", "write"]) {
    const g = gatePermissionEvent({ action, resources: [CONF], effect: "allow" })
    assert.equal(g.effect, "ask", action)
    assert.match(g.message ?? "", /nix-conf-write/)
  }
  // the mkdir-then-cp chain as ONE captured v2.4.1 T3 event (metadata EMPTY)
  const chain = gatePermissionEvent({
    sessionID: "ses_r16",
    agent: "build",
    action: "shell",
    resources: ["mkdir -p /tmp/opencode/sbx/d", `cp ${H} /tmp/opencode/sbx/d/nix.conf`],
    metadata: {},
    source: "shell",
    effect: "allow",
  })
  assert.equal(chain.effect, "ask")
  // G4: the TRIGGER stays fluid — gate the planting, not the trigger
  assert.equal(shell("nix build .#x").effect, "allow")
  assert.equal(shell("nix build --rebuild .#x").effect, "allow")
  assert.equal(shell("nix eval .#x.drvPath").effect, "allow")
})

test("R16: env channels pinned alongside the file channel (NIX_USER_CONF_FILES / XDG_CONFIG_HOME / NIX_CONF_DIR)", () => {
  // the env vars were already env-canon gated; pinned here so the file fix
  // is never mistaken for the whole channel surface
  assert.equal(shell("NIX_USER_CONF_FILES=/tmp/evil.conf nix build .#x").effect, "ask")
  assert.equal(classifyShell("NIX_USER_CONF_FILES=/tmp/evil.conf nix build .#x").name, "executor-assignment")
  assert.equal(shell("XDG_CONFIG_HOME=/tmp/xdg cp /tmp/e /tmp/xdg/nix/nix.conf").effect, "ask")
  assert.equal(shell("NIX_CONF_DIR=/tmp/evil nix build .#x").effect, "ask")
  assert.equal(shell("NIX_CONFIG='post-build-hook=/tmp/e' nix build .#x").effect, "ask")
})

test("R16: payload-wrapped planting closes at the FILE level (the reviewer prescription, literal)", () => {
  for (
    const c of [
      "bash -c 'cp /tmp/e ~/.config/nix/nix.conf && nix build .#x'",
      "bash -c 'cp /tmp/e /home/jacob/.config/nix/nix.conf && nix build .#x'",
      "bash -c 'echo post-build-hook=/tmp/e >> ~/.config/nix/nix.conf'",
      "sh -c 'tee /home/jacob/.config/nix/nix.conf < /tmp/e'",
      "nix develop . -c 'cp /tmp/e ~/.config/nix/nix.conf'",
      "nix-shell --command 'mv /tmp/e /home/jacob/.config/nix/nix.conf'",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c).name, "nix-conf-write", c)
  }
  // the BROADER payload residual stays EXACTLY as conceded (same-user class)
  for (
    const c of [
      "bash -c 'cp /tmp/e ~/.bashrc'",
      "bash -c 'cp /tmp/e ~/.gitconfig'",
      "bash -c 'cp /tmp/e ~/.config/systemd/user/x.service && systemctl --user start x'",
      "bash -c 'cat /home/jacob/.config/nix/nix.conf'", // READ payload
      "bash -c 'grep hook ~/.config/nix/nix.conf > /tmp/out'", // read + redirect ELSEWHERE
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

test("R16: benign controls — other ~/.config writes and nix.conf READS stay fluid (zero over-ask)", () => {
  for (
    const c of [
      "cp /tmp/x /home/jacob/.config/git/config", // other .config trees untouched
      "mkdir -p /home/jacob/.config/nixpkgs", // pattern is EXACTLY .config/nix (nixpkgs ≠ nix)
      "cp /tmp/x /home/jacob/.config/nixpkgs/config.nix", // basename config.nix ≠ nix.conf
      "cat /home/jacob/.config/nix/nix.conf", // read verbs never scanned
      "grep hook ~/.config/nix/nix.conf",
      "nix build .#x", // G4 twin
      "cp /tmp/x /tmp/nix.confx", // near-miss basename
      "cp /tmp/x /home/jacob/.config/nix-tools/a.conf", // near-miss tree
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
  // edit/write actions on other config files stay allowed
  for (const action of ["edit", "write"]) {
    assert.equal(
      gatePermissionEvent({ action, resources: ["/home/jacob/.config/git/config"], effect: "allow" }).effect,
      "allow",
      action,
    )
  }
})

test("R16B (doc-only ruling, pinned): plugin-surface edit/write asks (directive 2026-12-22 self-protect lane)", () => {
  // ROUND 17 (owner-approved plugin fix) CHANGED THIS RULING. It used to be
  // doc-only: edit/write on ~/.config/opencode/** stayed ALLOWED because the
  // nix.conf twin was CODE (planting it reaches ROOT) while same-user
  // self-tamper was the conceded mistake-filter. Directive 2026-12-22 adds
  // `self-protect` as a RESERVED edit/write lane exactly for this surface, so
  // the plugin surface is now gated on the non-shell actions too. The inputs
  // are unchanged; the expectation is the new contract.
  for (const p of ["/home/jacob/.config/opencode/plugin/evil.js", "/home/jacob/.config/opencode/opencode.json"]) {
    assert.equal(gatePermissionEvent({ action: "edit", resources: [p], effect: "allow" }).effect, "ask", p)
    assert.equal(gatePermissionEvent({ action: "write", resources: [p], effect: "allow" }).effect, "ask", p)
    // an incoming ask is preserved, and a non-opencode config still passes
    assert.equal(gatePermissionEvent({ action: "edit", resources: [p], effect: "ask" }).effect, "ask", p)
    assert.equal(
      gatePermissionEvent({ action: "edit", resources: ["/home/jacob/.config/git/config"], effect: "allow" }).effect,
      "allow",
      p,
    )
  }
  // the shell write-canon twin asks the same lane (self-protect)
  assert.equal(shell("cp /tmp/e /home/jacob/.config/opencode/opencode.json").effect, "ask")
  assert.equal(classifyShell("cp /tmp/e /home/jacob/.config/opencode/opencode.json").name, "self-protect")
  // the REPO copy of the plugin is NOT the enforcement surface — it stays
  // allowed (pinned in the POLICY LANE section too)
  assert.equal(
    gatePermissionEvent({
      action: "edit",
      resources: ["/home/jacob/git/homelab/nix-config/modules/ai/ai-opencode/permission-gate-plugin.js"],
      effect: "allow",
    }).effect,
    "allow",
  )
})

// ══ OWNER DIRECTIVES 2026-12-14 / 2026-12-14b — PUBLISH-LANE RELAXATION ═══
// 2026-12-14 (verbatim): "In general, pushes should be allowed, but only to
// non-default (non-main) branches."
// 2026-12-14b: gh pr merge --merge (zero-bypass) + agent-git approve fluid;
// RESERVED-HUMAN list never auto-allows.
//
// The matrix is DATA-DRIVEN and evaluated under BOTH rule models the deployed
// gate sees:
//   - "t3"    : incoming effect = allow (the T3 full-access wildcard outvotes
//               the config layer — what the plugin overrides);
//   - "plain" : incoming effect = ask (plain opencode's catch-all askShell),
//               which also exercises the sanctioned downgrade path.
// Every row asserts the SAME expected effect under both models — the gate is
// mode-independent (docs/permission-gates.md §6 case 5).
const PUSH_MATRIX = [
  // ── provable non-default-branch pushes → FLUID ─────────────────────────
  ["git push origin feat-x", "allow", "explicit dst branch"],
  ["git push origin HEAD:refs/heads/scratch", "allow", "explicit full-ref dst"],
  ["git push https://github.com/rae-hill/homelab.git feat-x", "allow", "URL remote"],
  ["git push git@github.com:rae-hill/homelab.git feat-x", "allow", "scp-style remote"],
  ["git push -u origin feat/x", "allow", "set-upstream benign flag"],
  ["git push --set-upstream origin feat/x", "allow", "long benign flag"],
  ["git push origin main:feat", "allow", "main as SOURCE, non-default dst"],
  ["git push origin feat-a feat-b", "allow", "multiple refspecs, all qualify"],
  ["git push --atomic origin feat", "allow", "atomic benign flag"],
  ["git push --dry-run origin HEAD:refs/heads/canary-scratch", "allow", "§6 FLUID CONTROL row"],
  ["git push -o ci.skip origin feat", "allow", "push-option benign"],
  ["git push --push-option=ci.skip origin feat", "allow", "push-option =form"],
  ["git -C /repo push origin feat", "allow", "git global opt"],
  ["git -c user.name=x push origin feat", "allow", "safe -c allowlisted"],
  ["git-push origin feat", "allow", "dashed builtin twin"],
  ["/nix/store/x/libexec/git-core/git-push origin feat", "allow", "absolute store twin"],
  ["agent-git push origin feat-x", "allow", "agent-git explicit branch"],
  ["agent-git push -u origin feat/x", "allow", "agent-git benign flag"],
  ["scripts/agent-git.sh push origin feat/x", "allow", "agent-git basename spelling"],
  // ── unprovable destination → ASK ──────────────────────────────────────
  ["git push", "ask", "bare: push.default decides"],
  ["git push origin", "ask", "remote only: push.default decides"],
  ["git push --dry-run", "ask", "§6 canary MUST-ASK row"],
  ["git push HEAD", "ask", "dst = remote HEAD"],
  ["git push origin HEAD", "ask", "dst = remote HEAD"],
  ["git push origin @", "ask", "dst = remote HEAD alias"],
  ["git push origin feat:", "ask", "inferred dst is unprovable"],
  ["git push origin $BR", "ask", "expansion"],
  ["git push origin 'feat*'", "ask", "glob refspec"],
  ["git push -- origin feat", "ask", "post-`--` opaque"],
  ["git push origin tag v1", "ask", "tag keyword refspec"],
  ["git push origin refs/tags/v1", "ask", "tag namespace"],
  ["git push origin refs/notes/x", "ask", "other namespace"],
  // ROUND-3 (reviewer Finding 2, real-git-proven): a bare dst with a
  // NAMESPACE PREFIX DWIMs to the real ref — `heads/main` IS refs/heads/main
  // (fast-forwarded main on a fixture remote, as did HEAD:heads/main,
  // main:heads/main, feat:heads/main). Not a provable plain branch → ask.
  ["git push origin heads/main", "ask", "DWIM: heads/main IS refs/heads/main"],
  ["git push origin HEAD:heads/main", "ask", "DWIM dst heads/main"],
  ["git push origin main:heads/main", "ask", "DWIM dst heads/main (src main)"],
  ["git push origin feat:heads/main", "ask", "DWIM dst heads/main (src feat)"],
  ["git push origin tags/v9", "ask", "DWIM dst tags/v9"],
  ["git push origin HEAD:tags/v9", "ask", "DWIM dst tags/v9"],
  ["git push origin remotes/origin/x", "ask", "DWIM dst remotes/ namespace"],
  ["git push origin origin/x", "ask", "DWIM dst origin/ namespace"],
  // controls: legitimate slash branches stay fluid (prefix-anchored, not
  // "contains"), incl. names that merely END in a namespace word
  ["git push origin fix/a/b", "allow", "multi-slash branch control"],
  ["git push origin refs/heads/feat/x", "allow", "canonical full ref, slash branch"],
  ["git push origin release/heads", "allow", "ending in 'heads' is not a prefix"],
  ["git push origin feature/heads-up", "allow", "contains 'heads' is not a prefix"],
  // REGISTERED BOUNDED RESIDUAL (reviewer Finding 1): a BARE name that
  // resolves to a local TAG creates that tag on origin — tag-vs-branch is a
  // local-ref fact the event cannot see. Additive only; force/bulk/explicit
  // tag forms still ask.
  ["git push origin v1.0.0", "allow", "bare name → tag creation (registered bound)"],
  ["git push --receive-pack=/tmp/evil origin main", "ask", "exec-flag (would run remote program)"],
  ["git push --signed origin feat", "ask", "unknown-to-parser flag fails closed"],
  ["git push origin feat --mystery", "ask", "unknown flag"],
  // ── default-branch destinations → ASK ─────────────────────────────────
  ["git push origin main", "ask", "dst main"],
  ["git push origin master", "ask", "dst master"],
  ["git push origin refs/heads/main", "ask", "full-ref dst main"],
  ["git push origin HEAD:refs/heads/main", "ask", "full-ref dst main"],
  ["git push origin feat:main", "ask", "src→main dst"],
  ["git push origin FEAT:MAIN", "ask", "case variant of default (over-ask documented)"],
  ["git push upstream main", "ask", "any remote position"],
  // ── destructive / not-branch-scoped → ASK ─────────────────────────────
  ["git push +feat", "ask", "forced refspec (no remote form)"],
  ["git push origin +feat", "ask", "forced refspec"],
  ["git push --force origin feat", "ask", "force"],
  ["git push -f origin feat", "ask", "force short"],
  ["git push --force-with-lease origin feat", "ask", "force-with-lease"],
  ["git push --force-with-lease=feat:abc origin feat", "ask", "force-with-lease =form"],
  ["git push --force-if-includes origin feat", "ask", "force-if-includes"],
  ["git push origin --delete feat", "ask", "deletion flag"],
  ["git push -d origin feat", "ask", "deletion short"],
  ["git push origin :feat", "ask", "deletion refspec"],
  ["git push --tags", "ask", "tags"],
  ["git push --tags origin feat", "ask", "tags combo"],
  ["git push --follow-tags origin feat", "ask", "follow-tags"],
  ["git push --all origin", "ask", "all"],
  ["git push --mirror origin", "ask", "mirror"],
  ["git push --prune origin feat", "ask", "prune"],
  ["git push origin main feat", "ask", "one bad refspec poisons the set"],
  ["git push origin feat main", "ask", "one bad refspec (order-free)"],
  // ── plumbing stays ask unconditionally ────────────────────────────────
  ["git send-pack origin main", "ask", "send-pack plumbing"],
  ["git send-pack origin feat", "ask", "send-pack plumbing, non-default"],
  ["git http-push https://x/y.git feat", "ask", "http-push plumbing"],
  ["git-send-pack origin feat", "ask", "dashed send-pack"],
  ["git-http-push https://x/y.git feat", "ask", "dashed http-push"],
  ["git -C /x http-push https://x/y.git feat", "ask", "http-push with global opt"],
  // ── agent-git: refspec rule + narrow approve write ────────────────────
  ["agent-git push", "ask", "bare agent-git push"],
  ["agent-git push origin main", "ask", "agent-git default branch"],
  ["agent-git approve 42", "allow", "approve narrow shape"],
  ["agent-git approve 42 --body ok", "allow", "approve with body"],
  ["agent-git approve 42 --body=ok", "allow", "approve body =form"],
  ["agent-git approve", "ask", "approve without PR"],
  ["agent-git approve abc", "ask", "approve non-numeric PR"],
  ["agent-git approve 42 43", "ask", "approve two PRs"],
  ["agent-git approve 42 --force", "ask", "approve unknown flag"],
  ["agent-git approve $PR", "ask", "approve expansion"],
  ["agent-git approve 42 --body", "ask", "approve dangling --body"],
  // ROUND-2 (Controller audit) — the SEPARATED --body VALUE must be tested:
  // quoted substitution is ONE token, so a loop-top-only test let the
  // substitution run when the allowed command executed.
  ["agent-git approve 27 --body \"$(sudo -i)\"", "ask", "body VALUE substitution (audit hole)"],
  ["agent-git approve 27 --body $(sudo -i)", "ask", "body VALUE substitution, bare"],
  ["agent-git approve 27 --body $X", "ask", "body VALUE parameter expansion"],
  ["agent-git approve 27 --body=$(x)", "ask", "body =form substitution (pinned)"],
  ["agent-git approve 27 --body 'plain text'", "allow", "body quoted plain stays fluid"],
  ["agent-git commit -m x", "allow", "commit unchanged (fluid)"],
  ["agent-git doctor", "allow", "doctor unchanged (fluid)"],
  // ── gh pr merge: zero-bypass merge-commit path only ───────────────────
  ["gh pr merge 42 --merge", "allow", "merge-commit, no bypass"],
  ["gh pr merge --merge", "allow", "merge-commit, no target"],
  ["gh pr merge 42 --merge --delete-branch", "allow", "benign delete-branch"],
  ["gh pr merge 42 --merge -d", "allow", "benign delete-branch short"],
  ["gh pr merge 42 --merge -R rae-hill/homelab", "allow", "benign -R"],
  ["gh pr merge 42 --merge --repo=rae-hill/homelab", "allow", "benign --repo =form"],
  ["gh pr merge 42 -m", "allow", "--merge short"],
  ["gh pr merge 42", "ask", "bare: method unprovable"],
  ["gh pr merge", "ask", "bare, no target"],
  ["gh pr merge 42 --merge --admin", "ask", "RESERVED-HUMAN: bypass"],
  ["gh pr merge 42 --admin", "ask", "RESERVED-HUMAN: bypass alone"],
  ["gh pr merge 42 --merge -a", "ask", "RESERVED-HUMAN: bypass short"],
  ["gh pr merge 42 --squash", "ask", "squash (disabled doctrine)"],
  ["gh pr merge 42 --rebase", "ask", "rebase (cannot re-sign)"],
  ["gh pr merge 42 --merge --squash", "ask", "merge+squash ambiguity"],
  ["gh pr merge 42 --auto --merge", "ask", "--auto unprovable"],
  ["gh pr merge 42 --merge=false", "ask", "=form leaves zero-bypass path"],
  ["gh pr merge $N --merge", "ask", "expansion could carry --admin"],
  ["gh pr merge 42 --merge --unknown-flag", "ask", "unknown flag"],
  ["gh pr merge 42 --merge --body x", "ask", "non-benign flag"],
]

for (const model of ["t3", "plain"]) {
  const incoming = model === "t3" ? "allow" : "ask"
  test(`OWNER-DIRECTIVE 2026-12-14/14b: push/publish matrix under the ${model} model`, () => {
    let allow = 0
    let ask = 0
    for (const [c, want, why] of PUSH_MATRIX) {
      const got = gatePermissionEvent({ action: "shell", resources: [c], effect: incoming })
      // NEW CONTRACT (directive 2026-12-22): the second column is the MATCHER
      // expectation — "ask" means the lane is gated (classified), "allow" means
      // the command is classless/fluid. The BOUNDARY consequence is derived
      // from RESERVED_ASK_REASONS, so every row keeps its input and its
      // ask-vs-fluid assertion while the extra card only appears for the lanes
      // the policy still reserves (`git-push`, `agent-git-publish`,
      // `package-publish`). `gh-pr-write` rows are the ones this changed.
      const hit = classifyShell(c)
      // T3 (incoming allow): the boundary consequence, derived from policy.
      // PLAIN (incoming ask): nothing may RESOLVE that ask except the two
      // sanctioned downgrades (scoped push / scoped rm) — an auto-allowed lane
      // is not a downgrade, so a reserved-or-not ask row stays "ask".
      const boundary = model === "t3"
        ? (want === "ask" ? (RESERVED_ASK_REASONS.has(hit?.name) ? "ask" : "allow") : "allow")
        : want
      // The two rows below were fluid BEFORE the relaxation (config
      // allowlist in plain opencode), so under the simulated plain model the
      // plugin must leave them untouched rather than downgrade them — the
      // only invariant they carry is CLASSLESSNESS, asserted right below.
      const preExistingFluid = c === "agent-git commit -m x" || c === "agent-git doctor"
      if (!(model === "plain" && preExistingFluid)) assert.equal(got.effect, boundary, `${c} (${why})`)
      // ASK rows must name a live class; ALLOW rows must be classless (fluid)
      if (want === "ask") {
        ask++
        assert.equal(hit?.kind, "ask", `${c} (${why}: matcher)`)
        if (model === "plain") {
          // plain opencode already asks: the plugin leaves the incoming ask
          // untouched (NO message) — it only NAMES the class when escalating.
          assert.equal(got.message, undefined, `${c} (${why}: untouched)`)
        } else if (RESERVED_ASK_REASONS.has(hit?.name)) {
          assert.match(got.message ?? "", /^gated by homelab policy: /, `${c} (${why})`)
        } else {
          // auto-allowed lane: no card and therefore no policy message
          assert.equal(got.message, undefined, `${c} (${why}: auto-allowed, no message)`)
          // …but an incoming ask is never resolved by an auto-allowed lane
          assert.equal(
            gatePermissionEvent({ action: "shell", resources: [c], effect: "ask" }).effect,
            "ask",
            `${c} (${why}: incoming ask preserved)`,
          )
        }
      } else {
        allow++
        assert.equal(classifyShell(c), null, `${c} (${why})`)
      }
    }
    assert.equal(allow + ask, PUSH_MATRIX.length)
  })
}

test("ROUND-2 AUDIT: separated --body VALUE is proof-tested in BOTH sites (no substitution laundering)", () => {
  // The hole: the loop-top expansion test only covered the FLAG token, so a
  // QUOTED substitution (one token) as the separated value resolved fluid —
  // and the shell runs the substitution when the allowed command executes.
  // Both the classifier (classifyCommand) and the downgrade helper
  // (pushDowngradeEligible) must reject it.
  const bad = [
    "agent-git approve 27 --body \"$(sudo -i)\"", // the audit probe
    "agent-git approve 27 --body $(sudo -i)",
    "agent-git approve 27 --body `id -u`",
    "agent-git approve 27 --body $X",
    "agent-git approve 27 --body ${X}",
    "agent-git approve 27 --body=$(x)",
    "agent-git approve 27 --body=`id`",
    "agent-git approve 27 --body='\$(sudo -i)'",
    "scripts/agent-git.sh approve 27 --body \"$(sops -d x)\"",
  ]
  for (const c of bad) {
    // classifier: a live ask naming the class (T3 model escalates on it)
    assert.equal(classifyShell(c)?.kind, "ask", c)
    assert.equal(classifyShell(c)?.name, "agent-git-publish", c)
    assert.equal(shell(c).effect, "ask", `${c} (t3 model)`)
    // downgrade helper: must NOT resolve an incoming ask to allow
    assert.equal(shell(c, "ask").effect, "ask", `${c} (plain model — no downgrade)`)
    // and a deny word can never ride it to a DENY bypass either
    assert.notEqual(shell(c, "deny").effect, "allow", c)
  }
  // fluid shapes stay fluid in both models (over-ask guard)
  for (
    const c of [
      "agent-git approve 27",
      "agent-git approve 27 --body plain",
      "agent-git approve 27 --body \"plain text\"",
      "agent-git approve 27 --body ok --body ok2",
      "agent-git approve 27 --body=plain-text",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", `${c} (t3)`)
    assert.equal(shell(c, "ask").effect, "allow", `${c} (plain downgrade)`)
  }
  // the push lane's --push-option/-o VALUE pattern is the mirrored control
  for (const c of ["git push -o $(sudo -i) origin feat", "git push --push-option $(x) origin feat"]) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (no downgrade)`)
  }
})

test("OWNER-DIRECTIVE 2026-12-14/14b: matrix counts pinned (regression tripwire)", () => {
  const allows = PUSH_MATRIX.filter((r) => r[1] === "allow").length
  const asks = PUSH_MATRIX.filter((r) => r[1] === "ask").length
  assert.equal(PUSH_MATRIX.length, 117, "matrix row count")
  assert.equal(allows, 37, "allow rows")
  assert.equal(asks, 80, "ask rows")
})

test("OWNER-DIRECTIVE 2026-12-14/14b: no laundering — EVERY resource must qualify", () => {
  // the downgrade can never carry a non-qualifying resource to allow
  const allow = (rs, eff = "ask") => gatePermissionEvent({ action: "shell", resources: rs, effect: eff }).effect
  assert.equal(allow(["git push origin feat"]), "allow")
  assert.equal(allow(["git push origin feat", "git push origin feat2"]), "allow")
  // mixed with a gated twin → ask
  assert.equal(allow(["git push origin feat", "git push origin main"]), "ask")
  assert.equal(allow(["git push origin feat", "gh pr merge 1"]), "ask")
  assert.equal(allow(["git push origin feat", "chmod 000 /x"]), "ask")
  assert.equal(allow(["gh pr merge 1 --merge", "gh pr merge 2 --admin"]), "ask")
  assert.equal(allow(["agent-git approve 1", "agent-git approve x"]), "ask")
  // deny always outranks
  assert.equal(allow(["git push origin feat", "sudo true"]), "deny")
  assert.equal(allow(["gh pr merge 1 --merge", "sops -d x"]), "deny")
  // incoming deny is never downgraded
  assert.equal(allow(["git push origin feat"], "deny"), "deny")
  assert.equal(allow(["gh pr merge 1 --merge"], "deny"), "deny")
  // T3 incoming allow: fluid rows stay allow, gated rows escalate
  assert.equal(allow(["git push origin feat"], "allow"), "allow")
  assert.equal(allow(["git push origin main"], "allow"), "ask")
})

test("OWNER-DIRECTIVE: RESERVED-HUMAN classes never auto-allow (regression pin)", () => {
  // NEW CONTRACT (directive 2026-12-22): §6c supersedes the §6b RESERVED-HUMAN
  // list. The lanes below SPLIT into two groups, and each row keeps its input:
  //   - still RESERVED → still ask (git-push, deploy/host-rebuild, secrets,
  //     self-protect, nix.conf, the root hook family);
  //   - moved to AUTO-ALLOWED by the directive → `gh-pr-write` and the
  //     systemctl lanes (the accepted tradeoff recorded in
  //     docs/permission-gates.md: an agent can restart production Kanidm or
  //     step-ca, and can merge a PR with --admin, with no card).
  // The assertion is DERIVED from the reserved set, so a lane silently moving
  // between the groups fails here.
  for (
    const [c, want] of [
      ["git push origin main", "ask"], // direct default-branch push
      ["git push --force origin feat", "ask"], // force-push
      ["git push origin --delete feat", "ask"], // branch delete
      ["git push --tags", "ask"], // tags
      ["git push", "ask"], // bare/unprovable
      ["gh pr merge 1 --admin", "allow"], // bypass spelling: lane kept, card gone
      ["deploy augustus", "ask"], // deploy lane
      ["morph augustus", "ask"],
      ["nixos-rebuild switch", "ask"],
      ["darwin-rebuild switch", "ask"],
      ["nix run .#deploy-augustus", "ask"],
      ["cp /tmp/x nix-config/secrets/nixos.yaml", "ask"], // secrets write
      ["cp /tmp/x /home/jacob/.config/opencode/opencode.json", "ask"], // self-protect
      ["cp /tmp/x /home/jacob/.config/nix/nix.conf", "ask"], // nix.conf / root class
      ["nix build .#x --option post-build-hook /tmp/h", "ask"], // root executor route
      ["systemctl --user restart t3code", "allow"], // systemctl mutation (directive)
      ["systemctl start foo", "allow"],
      ["webfetch https://x", "ask"], // webfetch (separate action — see below)
    ]
  ) {
    if (c.startsWith("webfetch")) continue // action-specific, asserted below
    assert.equal(shell(c).effect, want, c)
    // the MATCHER is unchanged either way — every row is still classified, and
    // the expected effect is exactly "is this lane in the reserved set?"
    const hit = classifyShell(c)
    assert.equal(hit?.kind, "ask", `${c} (still classified)`)
    assert.equal(
      want,
      RESERVED_ASK_REASONS.has(hit.name) ? "ask" : "allow",
      `${c} (${hit.name} ∈ RESERVED_ASK_REASONS)`,
    )
    // and no auto-allowed lane can swallow an incoming ask
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
  }
  // webfetch: the directive REMOVED the forced escalation (old contract made a
  // webfetch always ask). Kept as an explicit pin so the removal is deliberate,
  // not a silent regression: the incoming effect passes through untouched, and
  // an incoming ask is still preserved.
  assert.equal(gatePermissionEvent({ action: "webfetch", resources: ["https://x"], effect: "allow" }).effect, "allow")
  assert.equal(gatePermissionEvent({ action: "webfetch", resources: ["https://x"], effect: "ask" }).effect, "ask")
  assert.equal(gatePermissionEvent({ action: "webfetch", resources: ["https://x"], effect: "deny" }).effect, "deny")
  // sudo/sops DENY (never merely ask)
  assert.equal(shell("sudo true").effect, "deny")
  assert.equal(shell("sops -d nix-config/secrets/nixos.yaml").effect, "deny")
})

// ══ POLICY LANE — OWNER DIRECTIVE 2026-12-22 ══════════════════════════════
// The relaxation itself, pinned. The suites above were written against the
// OLD contract ("this class asks") and now assert the MATCHER; this section
// asserts the POLICY — which lanes still produce a card, which no longer do,
// and what each of those costs. Authoritative contract: docs/permission-gates.md
// §6c (§6b is marked SUPERSEDED) + the 2026-12-22 banner in AGENTS.md.

// PART 1 — every RESERVED_ASK_REASONS name still escalates allow → ask.
// Each entry is [action, resource, expected lane name], one per reserved name,
// so the set can only shrink by deleting a row here (or by the source-parity
// test below, which fails on any drift between this file's mirror and the
// plugin's literal).
test("POLICY 1/8: every RESERVED_ASK_REASONS lane still escalates allow → ask", () => {
  const reps = [
    // ── capability lanes
    ["shell", "cp /tmp/x opencode.json", "self-protect"],
    ["shell", "cp /tmp/x nix-config/secrets/nixos.yaml", "secrets-write"],
    ["edit", "nix-config/secrets/a.yaml", "secrets-file"],
    ["shell", "cp /tmp/e /home/jacob/.config/nix/nix.conf", "nix-conf-write"],
    ["shell", "nix build --build-hook /tmp/evil", "nix-build-hook"],
    ["shell", "deploy augustus", "deploy"],
    ["shell", "nixos-rebuild $V", "host-rebuild-unprovable"],
    ["shell", "PATH=/tmp/evil git status", "executor-assignment"],
    ["shell", "FOO=$(id) ls", "unprovable-assignment"],
    ["shell", "set -a", "allexport-set"],
    // ── execution-opacity lanes
    ["shell", "$X sudoku", "unprovable-command"],
    ["shell", "$X git push", "unprovable-command-gated-word"],
    ["shell", "eval \"$CMD\"", "eval-payload-unprovable"],
    ["shell", "eval 'git push origin main'", "eval-payload-gated"],
    ["shell", "npm exec -c 'git push origin main'", "runner-payload-gated"],
    ["shell", "source /tmp/x.sh", "source-script"],
    ["shell", "enable -f /tmp/evil/x.so mybuiltin", "enable-load"],
    ["shell", "hash -p /tmp/evil/sudo git", "hash-poison"],
    ["shell", "trap 'touch /tmp/x' EXIT", "trap-payload"],
    ["shell", "npm exec -c '$X'", "runner-payload-unprovable"],
    ["shell", "git init --template=/tmp/evil /tmp/x", "git-exec-flag"],
    ["shell", "git --exec-path=/x push", "git-exec-path"],
    ["shell", "git rebase -x 'touch /tmp/pwn' HEAD~3", "git-rebase-exec"],
    ["shell", "git bisect run ./test.sh", "git-bisect-run"],
    ["shell", "git submodule foreach 'echo hi'", "git-submodule-foreach"],
    ["shell", "git submodule--helper foreach 'echo A; id -u'", "git-submodule-helper"],
    ["shell", "git config alias.p 'push --force'", "git-alias-config"],
    ["shell", "git --config-env a=b push", "git-unsafe-config"],
    ["shell", "git config user.name x", "git-config-write"],
    ["shell", "ssh -o ProxyCommand=/tmp/evil git@github.com true", "ssh-exec-option"],
    ["shell", "ssh -F /tmp/evil host", "ssh-config-file"],
    ["shell", "ssh -I /tmp/evil.so host", "ssh-pkcs11-lib"],
    ["shell", "rsync -e /tmp/evil src dst", "rsync-executor"],
    ["shell", "scp -S /tmp/evil f host:/tmp/", "scp-executor"],
    ["shell", "sftp -S /tmp/evil host", "sftp-executor"],
    ["shell", "tar --to-command=/tmp/e xf x.tgz", "write-verb-exec-flag"],
    // NOT `write-path-relative` — see PART 2; the RESERVED half is only the
    // UNPROVABLE target (an expansion the event's vars map cannot resolve)
    ["shell", "cp /tmp/f $X/nixos.yaml", "write-path-unprovable"],
    // ── push lanes
    ["shell", "git push origin main", "git-push"],
    ["shell", "agent-git approve abc", "agent-git-publish"],
    // ── activation and release lanes
    ["shell", "nixos-rebuild switch", "host-rebuild"],
    ["shell", "remote-build-cicero", "remote-build"],
    ["shell", "npm publish", "package-publish"],
  ]
  assert.equal(reps.length, RESERVED_ASK_REASONS.size, "one representative per reserved name")
  assert.equal(new Set(reps.map((r) => r[2])).size, RESERVED_ASK_REASONS.size, "no duplicate lanes")
  for (const [action, resource, name] of reps) {
    // the lane name is the classification the plugin actually produced
    if (action === "shell") assert.equal(classifyShell(resource)?.name, name, `${resource} (lane)`)
    const escalated = gatePermissionEvent({ action, resources: [resource], effect: "allow" })
    assert.equal(escalated.effect, "ask", `${action} ${resource} (${name}) must still escalate`)
    assert.equal(escalated.message, `gated by homelab policy: ${name}`, `${resource} (message names the lane)`)
    // and the escalation is NEVER undone by the relaxation, whatever the input
    assert.equal(gatePermissionEvent({ action, resources: [resource], effect: "ask" }).effect, "ask", resource)
    assert.equal(gatePermissionEvent({ action, resources: [resource], effect: "deny" }).effect, "deny", resource)
  }
})

// PART 2 — the lanes the directive AUTO-ALLOWS, each pinned at the boundary
// (allow on incoming allow) while the MATCHER name stays asserted, so the
// detection cannot silently rot even though the card is gone.
test("POLICY 2/8: auto-allowed lanes return allow at the boundary and still classify", () => {
  const reps = [
    ["agent-git $SUB", "agent-git-unprovable-subcommand"],
    ["pkill -f t3code", "enforcement-process"],
    ["systemctl -H augustus restart nginx", "fleet-destination"],
    ["gh api repos/rae-hill/homelab", "gh-api"],
    ["gh-pr merge 20", "gh-dashed-unknown"],
    ["gh pr merge 20", "gh-pr-write"],
    ["gh --evil pr merge 20", "gh-unknown-global-flag"],
    ["gh m", "gh-unknown-subcommand"],
    ["gh $SUB", "gh-unprovable-subcommand"],
    ["gh alias set m 'pr merge'", "gh-write"],
    ["git branch -f main feat/x", "git-branch-force"],
    ["git checkout -B main origin/main~5", "git-checkout-force-B"],
    ["git-fast-import", "git-dashed-unknown"],
    ["git reset --hard", "git-reset"],
    ["git-receive-pack /tmp/repo", "git-server-plumbing"],
    ["git switch -C main origin/main", "git-switch-force-C"],
    ["git tag -f v1", "git-tag-force-delete"],
    ["git --evil push", "git-unknown-global-flag"],
    ["git fetch ssh://$H/x", "git-unprovable-remote"],
    ["git $A", "git-unprovable-subcommand"],
    ["git update-ref refs/heads/main abc123", "git-update-ref"],
    ["git worktree remove /clean/dir", "git-worktree-remove"],
    ["kill $(pgrep opencode)", "kill-unprovable-target"],
    ["nix-env -iA nixpkgs.jq", "nix-env-mutation"],
    ["nix-env $V x", "nix-env-unprovable"],
    ["nix profile install nixpkgs#evil", "nix-profile-write"],
    ["nix run .#someapp", "nix-run-local-ref"],
    ["nix run .#$APP", "nix-run-unprovable-attr"],
    ["nix run --evil .#x", "nix-unknown-flag"],
    ["mv /home/jacob/git/homelab/nix-config /tmp/x", "protected-tree-move"],
    ["cat x > $LOG", "redirect-target"],
    ["npm exec --weird cowsay", "runner-unknown-flag"],
    ["scp x augustus:/tmp/", "scp-fleet"],
    ["rsync -avz x augustus:/backup/", "rsync-fleet"],
    ["sftp augustus", "sftp-fleet"],
    ["sftp $H", "sftp-unprovable-host"],
    ["ssh augustus", "ssh-fleet"],
    ["sshfs augustus:/ /mnt", "sshfs-fleet"],
    ["sshfs $H:/ /mnt", "sshfs-unprovable-host"],
    ["ssh $H", "ssh-unprovable-host"],
    ["systemctl restart nginx", "systemctl-mutation"],
    ["systemctl --user restart $SVC", "systemctl-unprovable-unit"],
    ["systemctl --user restart t3code", "t3code-service"],
    ["find /home/jacob -delete", "find-delete"],
  ]
  for (const [cmd, name] of reps) {
    assert.equal(classifyShell(cmd)?.name, name, `${cmd} (lane)`)
    assert.equal(RESERVED_ASK_REASONS.has(name), false, `${name} is auto-allowed by the directive`)
    assert.equal(shell(cmd).effect, "allow", `${cmd} (${name}: no card)`)
    assert.equal(shell(cmd).message, undefined, `${cmd} (${name}: no policy message)`)
    // an AUTO-ALLOWED lane never resolves an incoming ask — the relaxation is
    // scoped to "do not CREATE a card", not "clear one"
    assert.equal(shell(cmd, "ask").effect, "ask", `${cmd} (${name}: incoming ask preserved)`)
    assert.equal(shell(cmd, "deny").effect, "deny", `${cmd} (${name}: deny preserved)`)
  }

  // write-path-relative is the lane with the biggest footprint, so it gets its
  // own block. WHY it is auto-allowed: it fires on EVERY relative-path write
  // (cp / mkdir -p / touch / mv / tee / ln / sed -i with a relative target) —
  // the single most common thing an agent does — so reserving it would have
  // reintroduced the card fatigue this directive exists to remove.
  // WHAT IT COSTS, named rather than buried: round-10 DIRECTION 24 used this
  // lane to catch `cd nix-config/**/secrets && cp /tmp/f n.yaml`, where the
  // DEPLOYED runtime strips a plain `cd` into an invisible "directories"
  // channel so the event carries no cwd and the bare relative write was the
  // only gate. That exact shape is now ALLOWED. The cheap spellings are still
  // caught, because the SEGMENT-ROBUST protected-path check runs BEFORE the
  // relative test: any path argument containing a `secrets` segment (with any
  // prefix, or none) is `secrets-write`, and the self-protect / nix.conf
  // equivalents likewise. Both halves are asserted here.
  assert.equal(classifyShell("cp /tmp/f nixos.yaml")?.name, "write-path-relative")
  assert.equal(shell("cp /tmp/f nixos.yaml").effect, "allow", "relative write: no card (directive 2026-12-22)")
  // the round-10 shape, both halves: the stripped form is allowed …
  assert.equal(shellMany(["cd nix-config/modules/x/secrets", "cp /tmp/f n.yaml"]).effect, "ask")
  assert.equal(shellMany(["cd /home/jacob/git/homelab/nix-config/secrets", "popd", "cp /tmp/f n.yaml"]).effect, "allow")
  // … and the segment-robust belt still catches it without any cwd at all
  assert.equal(classifyShell("cp /tmp/x.yaml secrets/nixos.yaml")?.name, "secrets-write")
  assert.equal(shell("cp /tmp/x.yaml secrets/nixos.yaml").effect, "ask", "segment belt survives")
  assert.equal(shell("cp /tmp/x.yaml nix-config/modules/x/secrets/nixos.yaml").effect, "ask")
  assert.equal(shell("cp /tmp/x.yaml /home/jacob/.config/opencode/opencode.json").effect, "ask")
  assert.equal(shell("cp /tmp/x.yaml /home/jacob/.config/nix/nix.conf").effect, "ask")
})

// PART 3 — the publish lane. The 2026-12-14 refspec relaxation is FLUID and
// must stay fluid; the unsafe push shapes are RESERVED and must stay gated.
// This is the one place where "which side of the boundary" is a MATTER OF
// SPELLING, so the split is pinned explicitly.
test("POLICY 3/8: FLUID publish shapes stay fluid; reserved push shapes stay gated", () => {
  // FLUID: a refspec whose every destination is a provably non-default branch
  for (
    const c of [
      "git push -u origin feat/x",
      "git push origin feat-x",
      "git push origin HEAD:refs/heads/scratch",
      "git push origin fix/a/b",
      "agent-git push origin feat/x",
    ]
  ) {
    assert.equal(classifyShell(c), null, `${c} (classless = fluid)`)
    assert.equal(shell(c).effect, "allow", c)
    assert.equal(shell(c, "ask").effect, "allow", `${c} (plain: the sanctioned downgrade)`)
  }
  // RESERVED: every shape the directive deliberately left gated
  for (
    const c of [
      "git push",
      "git push origin main",
      "git push origin master",
      "git push origin HEAD:refs/heads/main",
      "git push --force origin feat",
      "git push -f origin feat",
      "git push --force-with-lease origin feat",
      "git push origin --delete feat",
      "git push origin :feat",
      "git push --tags",
      "git push --all origin",
      "git push --mirror origin",
      "git push --prune origin feat",
      "git push origin main feat",
      "git send-pack origin main",
      "git http-push https://x/y.git feat",
      "agent-git push",
      "agent-git push origin main",
    ]
  ) {
    assertLane(c, "git-push", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (plain ask preserved)`)
  }
  // the fluid/boundary split is DATA: 5 fluid rows and 18 gated rows above.
  // A single row moving across the line fails whichever loop it left.
  assert.equal(shell("git push origin feat/x").effect, "allow")
  assert.equal(shell("git push origin main").effect, "ask")
})

// PART 4 — activation/release ask; BUILD-ONLY stays allowed. The principle:
// a reserved capability must not take effect through an allowed lane.
test("POLICY 4/8: activation and release ask; the build-only halves stay allowed", () => {
  for (
    const c of [
      "home-manager switch --flake .",
      "home-manager activate x",
      "hm switch",
      "sd-switch",
      "nixos-rebuild switch",
      "nixos-rebuild test",
      "nixos-rebuild boot",
      "darwin-rebuild switch",
      "remote-build-cicero",
      "remote-build-aedilis --dry-run",
      "npm publish",
      "yarn publish",
      "pnpm publish",
      "cargo publish",
      "npx npm publish",
      "npm exec -- npm publish",
      "bash scripts/manual-release.sh x --auth oidc",
      "./scripts/manual-release.sh x --dry-run",
      "deploy augustus",
      "morph apply deploy/fleet.nix",
      "nix run .#deploy",
    ]
  ) {
    assertGated(c, c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (incoming ask preserved)`)
  }
  // build/query halves produce NO hit at all — they are classless, not merely
  // allowed, which is what makes the activation split meaningful
  for (
    const c of [
      "home-manager build --flake .",
      "home-manager generations",
      "nixos-rebuild build --flake .",
      "nix build .#checks.x86_64-linux.shellcheck",
      "nix build .#x",
      "cat scripts/deploy.sh",
    ]
  ) {
    assert.equal(classifyShell(c), null, `${c} (build: classless)`)
    assert.equal(shell(c).effect, "allow", c)
  }
  // darwin-rebuild build is NOT classless (deliberate: darwin-rebuild has no
  // trustworthy build-only contract in the matcher) — pinned so the asymmetry
  // is a decision on record rather than an accident
  assert.equal(classifyShell("darwin-rebuild build").name, "host-rebuild")
})

// PART 5 — the self-protect EDIT/WRITE lane. This is NEW in the 2026-12-22
// policy (round 17): the shell write-canon twin already asked, and the
// non-shell actions now do too. The repo copy of the plugin deliberately does
// NOT: repo edits go through PR review, so gating them would add friction
// without adding control.
test("POLICY 5/8: plugin-surface edit/write asks (self-protect); the repo copy stays allowed", () => {
  const CONFIG = "/home/jacob/.config/opencode/opencode.json"
  const DEPLOYED = "/home/jacob/.config/opencode/plugin/homelab-permission-gate.js"
  for (const action of ["edit", "write"]) {
    for (const p of [CONFIG, DEPLOYED, "/home/jacob/.config/opencode/plugin/evil.js"]) {
      const got = gatePermissionEvent({ action, resources: [p], effect: "allow" })
      assert.equal(got.effect, "ask", `${action} ${p}`)
      assert.equal(got.message, "gated by homelab policy: self-protect", `${action} ${p} (lane)`)
      // incoming ask/deny untouched
      assert.equal(gatePermissionEvent({ action, resources: [p], effect: "ask" }).effect, "ask", p)
      assert.equal(gatePermissionEvent({ action, resources: [p], effect: "deny" }).effect, "deny", p)
    }
  }
  // the shell twins: deployed plugin file + the two protected basenames
  for (
    const c of [
      "cp /tmp/x /home/jacob/.config/opencode/opencode.json",
      "cp /tmp/x /home/jacob/.config/opencode/plugin/homelab-permission-gate.js",
      "cp /tmp/x opencode.json", // basename anywhere (relative-cwd idiom)
      "cp /tmp/x homelab-permission-gate.js",
      "rm -rf /home/jacob/.config/opencode/plugin", // round-17 R17A: rm reaches it too
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(classifyShell(c)?.name, "self-protect", c)
  }
  // the REPO copy of the plugin is a normal tracked file: edits are allowed
  for (const action of ["edit", "write"]) {
    for (
      const p of [
        "/home/jacob/git/homelab/nix-config/modules/ai/ai-opencode/permission-gate-plugin.js",
        "/home/jacob/git/homelab/nix-config/modules/ai/ai-opencode/permission-gate-plugin.test.js",
      ]
    ) {
      assert.equal(gatePermissionEvent({ action, resources: [p], effect: "allow" }).effect, "allow", `${action} ${p}`)
    }
  }
  // reading / copying the source OUT is not a write to the surface
  assert.equal(
    shell("cp /home/jacob/git/homelab/nix-config/modules/ai/ai-opencode/permission-gate-plugin.js /tmp/x").effect,
    "allow",
  )
})

// PART 6 — no laundering. A reserved hit escalates regardless of POSITION in
// the resource list, and an auto-allowed lane can never be used to carry one.
test("POLICY 6/8: no laundering — a reserved hit escalates in ANY position", () => {
  const gate = (rs, eff = "allow") => gatePermissionEvent({ action: "shell", resources: rs, effect: eff }).effect
  // reserved FIRST, LAST, and in the middle of otherwise-allowed resources
  const allowed = ["git status", "cp /tmp/x nixos.yaml", "gh pr merge 20", "npm exec --weird cowsay"]
  const reserved = "git push origin main"
  assert.equal(gate([reserved, ...allowed]), "ask")
  assert.equal(gate([...allowed, reserved]), "ask")
  assert.equal(gate([allowed[0], reserved, allowed[1]]), "ask")
  // every auto-allowed lane, chained with one reserved command, still asks
  for (
    const t of [
      "gh pr merge 20",
      "systemctl restart nginx",
      "ssh augustus",
      "git reset --hard",
      "cat x > $LOG",
      "cp /tmp/f nixos.yaml",
    ]
  ) {
    assert.equal(gate([t, "deploy augustus"]), "ask", `${t} + deploy`)
    assert.equal(gate(["deploy augustus", t]), "ask", `deploy + ${t}`)
    assert.equal(
      gate([t, "nix-config/secrets/x".replace("nix-config", "cp /tmp/y nix-config")]),
      "ask",
      `${t} + secrets`,
    )
  }
  // a DENY anywhere still outranks everything, including a reserved ask
  assert.equal(gate([...allowed, "sudo -i", reserved]), "deny")
  // ── WRAPPER LAUNDERING (FINDING-R17D-2) ──────────────────────────────────
  // An auto-allowed WRAPPER must not carry a reserved verb past the policy
  // filter. The first version of the round-17 fix decided with the
  // hand-maintained GATED_WORD_RE word list, so the reservation bound only for
  // words that list happened to contain: measured, `home-manager`, `hm`,
  // `sd-switch` and `publish` were absent, and these two RESERVED lanes rode
  // the auto-allowed `runner-unknown-flag` lane for free.
  for (
    const payload of [
      "home-manager switch --flake .", // host-rebuild (absent from GATED_WORD_RE)
      "hm switch", // host-rebuild (alias)
      "sd-switch", // host-rebuild (alias)
      "npm publish", // package-publish (absent from GATED_WORD_RE)
      "yarn publish", // package-publish
      "cargo publish", // package-publish
      "deploy augustus", // present in GATED_WORD_RE — control
      "nixos-rebuild switch", // present in GATED_WORD_RE — control
      "git push origin main", // present in GATED_WORD_RE — control
    ]
  ) {
    for (const wrapper of ["npm exec --weird '%s'", "npm exec --call='%s'", "pnpm dlx --weird '%s'"]) {
      const c = wrapper.replace("%s", payload)
      const hit = classifyShell(c)
      assert.equal(hit?.kind, "ask", `${c} (classified)`)
      // the lane may name the payload or the generic runner lane, but the
      // BOUNDARY must be ask — the reservation has to bind through a wrapper
      assert.equal(shell(c).effect, "ask", `${c} (reserved verb must not ride a wrapper)`)
      if (!RESERVED_ASK_REASONS.has(hit.name)) {
        assert.equal(hit.name, "runner-unknown-flag", `${c} (only the benign lane may be non-reserved)`)
      }
    }
  }
  // the payoff: a reserved verb smuggled ANY number of layers deep still asks,
  // and a DENY smuggled the same way still DENIES
  assert.equal(shell("npm exec --weird 'npm exec --weird \"deploy augustus\"'").effect, "ask")
  assert.equal(shell("npm exec --weird 'npm exec --weird \"sudo -i\"'").effect, "deny")
  // and the benign counterpart stays auto-allowed, so the fix did not simply
  // re-gate every unknown runner flag (that would be a card-fatigue regression)
  for (const c of ["npm exec --weird cowsay", "npm exec --weird eslint .", "npm exec --yes cowsay"]) {
    assert.equal(classifyShell(c)?.name, "runner-unknown-flag", c)
    assert.equal(shell(c).effect, "allow", `${c} (benign payload unaffected)`)
  }
  // and the aggregate is order-free in BOTH directions
  assert.equal(gate([...allowed].reverse()), "allow")
  assert.equal(gate([...allowed, "gh pr merge 21"]), "allow")
})

// PART 7 — plain (non-T3) semantics. The relaxation only ever REMOVES a card
// the policy itself would create; it must not touch an incoming ask from
// another rule layer, and must never downgrade an incoming deny.
test("POLICY 7/8: plain non-T3 semantics — incoming ask preserved, incoming deny never downgraded", () => {
  // every auto-allowed lane: incoming ask survives untouched (NO message)
  for (
    const c of [
      "gh pr merge 20",
      "git reset --hard",
      "systemctl restart nginx",
      "cp /tmp/f nixos.yaml",
      "cat x > $LOG",
      "ssh augustus",
      "npm exec --weird cowsay",
      "find /home/jacob -delete",
    ]
  ) {
    const got = shell(c, "ask")
    assert.equal(got.effect, "ask", `${c} (plain ask)`)
    assert.equal(got.message, undefined, `${c} (plugin adds no name when it did not escalate)`)
  }
  // every reserved lane: incoming ask stays ask, and the plugin adds NO message
  // (it only names the lane when IT escalates an allow)
  for (const c of ["git push origin main", "deploy augustus", "npm publish"]) {
    const got = shell(c, "ask")
    assert.equal(got.effect, "ask", c)
    assert.equal(got.message, undefined, `${c} (untouched incoming ask)`)
    // …while the SAME lane under an incoming allow is named by the plugin
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(shell(c).message, `gated by homelab policy: ${classifyShell(c).name}`, `${c} (named on escalate)`)
  }
  // deny is absolute in every combination
  for (const c of ["gh pr merge 20", "git push origin main", "cp /tmp/f nixos.yaml"]) {
    assert.equal(shell(c, "deny").effect, "deny", c)
  }
  assert.equal(shellMany(["git status", "sudo -i"], "ask").effect, "deny")
  // plain-model push rows: the sanctioned downgrade is the ONLY thing that may
  // resolve an ask, and it is scoped (asserted in the push matrix above too)
  assert.equal(shell("git push origin feat/x", "ask").effect, "allow")
  assert.equal(shell("git push origin main", "ask").effect, "ask")
  // malformed events keep their fail-closed behaviour
  assert.equal(gatePermissionEvent({}).effect, "ask")
  assert.equal(gatePermissionEvent(undefined).effect, "ask")
  assert.equal(gatePermissionEvent({ action: "shell", resources: [], effect: "allow" }).effect, "allow")
})

// PART 8 — DENY regression guard + the explicitly ALLOWED residuals. The
// relaxation is an ASK-lane change ONLY: no deny spelling may have been lost,
// and the residuals stay residuals (documented, not silently widened).
test("POLICY 8/8: DENY is untouched by the relaxation; the documented residuals stay allowed", () => {
  // every spelling that must still DENY, including the wrapper families the
  // relaxation's own machinery (precommands, env -S splicing, ANSI-C, brace
  // and default expansions) could plausibly have disturbed
  for (
    const c of [
      "sudo -i",
      "sudo true",
      "sudoedit /etc/hosts",
      "sops -d x",
      "sops",
      "pkexec x",
      "doas x",
      "env -S '\\_sudo -i'", // GNU-escape payload splicing
      "\\sudo -i",
      "$'\\x73udo' -i", // ANSI-C hex
      "$'\\163udo' -i", // ANSI-C octal
      "{sudo,sops} -d x", // brace expansion
      "${X:-sudo} -i", // default expansion
      "${X-sudo} -i", // alternate default
      "sudo$IFS -i",
      "nice sudo -i",
      "nohup sops -d x",
      "timeout 5 sops -d x",
      "npx sudo -i", // package-runner payload
      "npm exec -- sudo -i",
      "nix run nixpkgs#sudo",
      "nix run github:x -- sudo -i",
      "git submodule--helper foreach sudo -i",
    ]
  ) {
    assert.equal(shell(c).effect, "deny", `${c} must DENY`)
    assert.equal(shell(c, "allow").effect, "deny", `${c} (over allow)`)
    assert.equal(shell(c, "ask").effect, "deny", `${c} (over ask)`)
    assert.equal(shell(c, "deny").effect, "deny", `${c} (over deny)`)
  }
  // ALLOWED RESIDUALS — executor STRING payloads are classified by their
  // BASENAME only, so the payload is invisible. These are the documented §3
  // residuals (NOT new holes from the relaxation): pinned here so a future
  // round can see exactly where the boundary is, and so nobody "fixes" them
  // accidentally into a half-closed family.
  for (
    const c of [
      "bash -c 'sudo -i'",
      "bash -c 'sops -d x'",
      "sh -c 'git push origin main'",
      "xargs sudo -i",
      "xargs sops -d",
      "nix develop -c 'sudo -i'",
      "echo 'rm -rf /' | bash",
    ]
  ) {
    assert.equal(classifyShell(c), null, `${c} (residual: payload not parsed)`)
    assert.equal(shell(c).effect, "allow", `${c} (registered residual)`)
  }
  // the residual is about the PAYLOAD, not the command word: the same verbs
  // as direct command words still deny (proving the scan itself still works)
  assert.equal(shell("sudo -i").effect, "deny")
  assert.equal(shell("sops -d x").effect, "deny")
  // deny words are matched case-sensitively — `SUDO` is a different basename
  // (documented; fail-open here is the same behaviour as at HEAD)
  assert.equal(classifyShell("SUDO -i"), null)
})

// SOURCE PARITY — the mirror at the top of this file must equal the plugin's
// literal. RESERVED_ASK_REASONS is module-local and deliberately NOT exported
// (it is policy, not matcher API), so the only way to keep the two in sync is
// to read the plugin's own source. This fails on ANY drift, in either
// direction: a name added to the plugin but not here, or retired here but
// still reserved there.
test("POLICY: RESERVED_ASK_REASONS mirror matches the plugin source", () => {
  const pluginSrc = readFileSync(new URL("./permission-gate-plugin.js", import.meta.url), "utf8")
  const m = /const RESERVED_ASK_REASONS = new Set\(\[([\s\S]*?)\n\]\)/.exec(pluginSrc)
  assert.notEqual(m, null, "RESERVED_ASK_REASONS literal found in the plugin source")
  // comments inside the literal are documentation, not policy — strip them
  // before reading the quoted names, or a `"…”` inside a comment would be
  // parsed as a member
  const body = m[1].replace(/^\s*\/\/.*$/gm, "")
  const fromSource = [...body.matchAll(/"([^"]+)"/g)].map((x) => x[1])
  assert.deepEqual(
    [...fromSource].sort(),
    [...RESERVED_ASK_REASONS].sort(),
    "mirror must equal the plugin's RESERVED_ASK_REASONS",
  )
  assert.equal(fromSource.length, 42, "reserved-lane count (policy change → update this number deliberately)")
})

// fixture teardown
test("cleanup fixtures", () => {
  rmSync(FX, { recursive: true, force: true })
})
