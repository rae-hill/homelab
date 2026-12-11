// Unit tests for the homelab permission-gate plugin matcher.
// Run: `permission-gate-test` (devshell) | `node --test` in this directory |
//      nix check: `nix build .#checks.x86_64-linux.permission-gate`
// Plain node:test — no workspace entanglement (package.json here sets
// type:module so both files load as ESM).
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  classifyRm,
  classifyShell,
  gatePermissionEvent,
  isSecretsPath,
  normalizeAbsPath,
  stripGitGlobalOpts,
  tokenizeShellWords,
  withinAllowedPrefixes,
} from "./permission-gate-plugin.js"
import plugin from "./permission-gate-plugin.js"

const shell = (resource, effect = "allow") => gatePermissionEvent({ action: "shell", resources: [resource], effect })
const shellMany = (resources, effect = "allow") => gatePermissionEvent({ action: "shell", resources, effect })

test("plugin entry shape (loader contract: default {id, setup})", () => {
  assert.equal(typeof plugin.id, "string")
  assert.equal(plugin.id, "homelab-permission-gate")
  assert.equal(typeof plugin.setup, "function")
})

// ── git-push class (all force variants by prefix) ──────────────────────────
test("git-push: positives", () => {
  for (
    const c of [
      "git push",
      "git push origin main",
      "git push -u origin feat/x",
      "git push --force",
      "git push --force-with-lease origin feat/x",
      "git push -f origin main",
      "git push origin --delete feat/x",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.match(shell(c).message, /^gated by homelab policy: git-push$/)
  }
})
test("git-push: look-alikes stay allowed", () => {
  for (const c of ["git pushx", "git pushpin origin", "git status", "git pull origin main"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── git global-option normalization (saved-rules audit found `git -C *`) ───
test("stripGitGlobalOpts normalizes global flags", () => {
  assert.equal(stripGitGlobalOpts("git -C /repo push origin main"), "git push origin main")
  assert.equal(stripGitGlobalOpts("git -c user.name=x commit -m y"), "git commit -m y")
  assert.equal(stripGitGlobalOpts("git --git-dir=/x --work-tree /y push"), "git push")
  assert.equal(stripGitGlobalOpts("git --git-dir=/x push"), "git push")
  assert.equal(stripGitGlobalOpts("git push"), "git push")
  assert.equal(stripGitGlobalOpts("echo git push"), "echo git push") // not a git command
})
test("git -C/-c wrappers still gate", () => {
  assert.equal(shell("git -C /repo push origin main").effect, "ask")
  assert.equal(shell("git -c core.askpass=x push --force").effect, "ask")
  assert.equal(shell("git -C /repo reset --hard HEAD~1").effect, "ask")
})

// ── agent-git publish lane ─────────────────────────────────────────────────
test("agent-git push/approve gate in every spelling; commit/doctor do not", () => {
  for (
    const c of [
      "agent-git push -u origin feat/x",
      "agent-git approve 42",
      "agent-git approve 42 --body x",
      "scripts/agent-git.sh push origin x",
      "./scripts/agent-git.sh approve 7",
      "bash scripts/agent-git.sh push origin x",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  for (const c of ["agent-git commit -m x", "agent-git doctor", "scripts/agent-git.sh commit -a"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── history-rewrite classes ────────────────────────────────────────────────
test("git reset (ANY form — owner decision 2026-12-11b) / branch -f / update-ref gate", () => {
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
      "git branch -f main feat/x",
      "git branch --force main",
      "git branch main -f",
      "git update-ref refs/heads/main abc123",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  for (
    const c of [
      "git resetx",
      "git restore x",
      "git branch -d feat/x",
      "git branch -D feat/x",
      "git branch feature-x",
      "git update-index x",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── gh lifecycle ───────────────────────────────────────────────────────────
test("gh pr writes + gh api gate; read-only gh does not", () => {
  for (
    const c of [
      "gh pr create --title x",
      "gh pr merge --merge",
      "gh pr review 3 --approve",
      "gh pr close 3",
      "gh pr edit 3 --body x",
      "gh api repos/rae-hill/homelab",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  for (const c of ["gh pr view 3", "gh pr list", "gh pr checks", "gh pr diff 3", "gh repo view", "gh run list"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── rm: directory-scoped allowance (owner decision 2026-12-11b) ────────────
test("rm look-alikes are not rm", () => {
  assert.equal(shell("rmdir x").effect, "allow")
  assert.equal(shell("rmagic x").effect, "allow")
})
test("rm scoped: every path inside sanctioned prefixes → sanctioned allow (even over incoming ask)", () => {
  for (
    const c of [
      "rm /tmp/x",
      "rm -rf /tmp/opencode/stale-dir",
      "rm -rf /tmp/x /tmp/y /var/tmp/z",
      "rm /var/tmp/build-cache",
      "rm -rf /home/jacob/.t3/worktrees/homelab/t3-deadbeef",
      "rm -r /home/jacob/.local/share/opencode/worktree/old",
      "rm /home/jacob/git/homelab/scratch.txt",
      "rm -rf /home/jacob/git/homelab/packages/foo/dist",
      "rm -rf /tmp/trailing/",
      "rm -f -- /tmp/x",
      "rm /tmp/*",
      "rm \"/tmp/opencode/foo bar\"",
      "rm '/tmp/opencode/foo bar'",
    ]
  ) {
    assert.equal(shell(c).effect, "allow", `${c} (incoming allow)`)
    assert.equal(shell(c, "ask").effect, "allow", `${c} (downgrade over ask)`)
  }
})
test("rm adversarial: ANY unprovable/outside path → ask", () => {
  for (
    const c of [
      "rm -rf /home/jacob/secrets",
      "rm -rf /tmp/x /home/jacob/y", // mixed inside/outside
      "rm -rf /home/jacob/y /tmp/x", // order flipped
      "rm foo", // relative (no cwd in event → unprovable)
      "rm -rf .",
      "rm -rf ..",
      "rm ~/x", // tilde
      "rm $TMP/x", // env var
      "rm", // no args
      "rm -rf", // flags only, no paths
      "rm -", // bare dash is a filename → relative
      "rm /tmp/../home/jacob/x", // lexical traversal escapes
      "rm /tmp/*/../../home/x", // glob traversal escapes
      "rm /home/jacob/git/homelab-secrets/x", // prefix look-alike
      "rm -rf /home/jacob/.t3/worktrees-evil", // prefix look-alike
      "rm /tmp-evil/x", // prefix look-alike (/tmp base)
      "rm /etc/passwd",
      "rm /home/jacob/git/homelab/.git/objects/x", // .git guard
      "rm -rf /home/jacob/git/homelab/.git", // .git guard
      "rm /tmp/repo/.git", // .git guard anywhere
      "rm \"/tmp/x", // unbalanced quote → fail closed
      "rm /tmp/a\\ b", // backslash escape not interpreted → relative token → fail closed
      "rm -- -weird /tmp/x", // post-"--" relative filename
      "rm $(echo /tmp/x)", // command substitution → unprovable tokens
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (stays ask)`)
  }
})
test("rm downgrade never beats other gated classes in the same event", () => {
  // scoped rm + ask-class → ask wins
  assert.equal(shellMany(["rm -rf /tmp/x", "git push origin y"]).effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "git push origin y"], "ask").effect, "ask")
  // scoped rm + deny-class → deny wins (denies can NEVER be downgraded)
  assert.equal(shellMany(["rm -rf /tmp/x", "sops edit y"]).effect, "deny")
  assert.equal(shellMany(["rm -rf /tmp/x", "sudo true"], "ask").effect, "deny")
  // scoped + unscoped rm together → ask
  assert.equal(shellMany(["rm -rf /tmp/x", "rm -rf /home/jacob/y"]).effect, "ask")
})
test("rm downgrade never applies to incoming deny, and non-rm asks are untouched", () => {
  assert.equal(shell("rm -rf /tmp/x", "deny").effect, "deny")
  assert.equal(shell("git status", "ask").effect, "ask")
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

// ── deploys ────────────────────────────────────────────────────────────────
test("deploy/morph/nixos-rebuild switch/darwin-rebuild/remote-build gate", () => {
  for (
    const c of [
      "deploy augustus",
      "deploy all",
      "morph apply deploy/fleet.nix",
      "nixos-rebuild switch --flake .#nixos",
      "nixos-rebuild --flake .#nixos switch",
      "darwin-rebuild switch --flake .#mini",
      "remote-build-cicero",
      "remote-build-aedilis --dry-run",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  for (const c of ["deployx", "morphx", "nixos-rebuild build --flake .", "remote-buildx", "systemctl status t3code"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── t3code service ─────────────────────────────────────────────────────────
test("systemctl start/stop/restart *t3code* gates; other units/status don't", () => {
  for (
    const c of [
      "systemctl --user restart t3code",
      "systemctl --user restart t3code.service",
      "systemctl --user stop t3code",
      "systemctl start t3code",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  for (const c of ["systemctl --user status t3code", "systemctl --user restart opencode", "systemctl list-units"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── ssh fleet ──────────────────────────────────────────────────────────────
test("ssh to fleet hosts gates (bare + FQDN forms); github/other don't", () => {
  for (
    const c of [
      "ssh jacob@augustus.plato-splunk.media",
      "ssh admin@aedilis.neko-bicolor.ts.net",
      "ssh mini",
      "ssh cicero",
      "ssh praeconinus",
      "ssh nixos",
      "ssh jacob@mini.plato-splunk.media 'cmd'",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  for (const c of ["ssh -T git@github.com", "ssh git@github.com", "ssh someone@example.com", "sshx foo"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── DENY classes (absolute) ────────────────────────────────────────────────
test("sops/sudo/sudoedit DENY — even over an incoming ask", () => {
  for (const c of ["sops nix-config/x.yaml", "sops", "sudo -i", "sudo true", "sudoedit /etc/hosts"]) {
    assert.equal(shell(c).effect, "deny", c)
    assert.match(shell(c).message, /^gated by homelab policy: (sops|sudo)$/)
    assert.equal(shell(c, "ask").effect, "deny", `${c} (over ask)`)
  }
  for (const c of ["sudokebab", "sopsy", "sudoku x"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── escalation-only semantics ──────────────────────────────────────────────
test("never downgrades: incoming ask stays ask, incoming deny stays deny", () => {
  assert.equal(shell("git add x", "ask").effect, "ask") // unmatched + ask → ask untouched
  assert.equal(shell("git add x", "deny").effect, "deny")
  assert.equal(shell("git push x", "ask").effect, "ask") // matched + already ask → ask
  assert.equal(shell("git add x").effect, "allow") // unmatched + allow → allow
})

// ── aggregate / multi-resource semantics (hook receives the aggregate) ─────
test("multi-resource: any deny → deny; else any ask → ask; else passthrough", () => {
  // the audit's canonical chain case, as the runtime delivers it: split into
  // per-command resources, aggregate effect from the rule layers
  assert.equal(shellMany(["agent-git commit -m x", "agent-git push origin x"]).effect, "ask")
  assert.equal(shellMany(["git add x", "sops edit y"]).effect, "deny")
  assert.equal(shellMany(["git add x", "rm -rf /home/jacob/y"]).effect, "ask") // unscoped rm
  assert.equal(shellMany(["git add x", "rm -rf /tmp/y"]).effect, "allow") // scoped rm (2026-12-11b)
  assert.equal(shellMany(["git add x", "git status"]).effect, "allow")
  assert.equal(shellMany(["git push x"], "ask").effect, "ask")
})

// ── webfetch ───────────────────────────────────────────────────────────────
test("webfetch escalates allow → ask (restores AGENTS.md claim)", () => {
  const ev = gatePermissionEvent({ action: "webfetch", resources: ["https://example.com"], effect: "allow" })
  assert.equal(ev.effect, "ask")
  assert.equal(ev.message, "gated by homelab policy: webfetch")
  assert.equal(gatePermissionEvent({ action: "webfetch", resources: ["x"], effect: "ask" }).effect, "ask")
})

// ── secrets-file edits ─────────────────────────────────────────────────────
test("edit of sops secrets / .sops.yaml gates; ordinary files don't", () => {
  for (
    const p of [
      "nix-config/modules/ai/ai-opencode/secrets/nixos.yaml",
      "/home/jacob/git/homelab/nix-config/system-configs/nixos/secrets/ssh-sk.yaml",
      "nix-config/modules/identity/identity-step-ca/secrets/augustus.yaml",
      ".sops.yaml",
      "/home/jacob/git/homelab/.sops.yaml",
    ]
  ) {
    assert.ok(isSecretsPath(p), p)
    assert.equal(gatePermissionEvent({ action: "edit", resources: [p], effect: "allow" }).effect, "ask", p)
  }
  for (
    const p of [
      "packages/foo/src/bar.ts",
      "docs/secretspec-migration-plan.md",
      "nix-config/modules/ai/ai-opencode/permissions.nix",
      "secrets-notes.md",
    ]
  ) {
    assert.ok(!isSecretsPath(p), p)
    assert.equal(gatePermissionEvent({ action: "edit", resources: [p], effect: "allow" }).effect, "allow", p)
  }
  // escalation-only for edits too
  assert.equal(gatePermissionEvent({ action: "edit", resources: [".sops.yaml"], effect: "ask" }).effect, "ask")
})

// ── robustness ─────────────────────────────────────────────────────────────
test("malformed events do not throw; default to passthrough/ask", () => {
  assert.equal(gatePermissionEvent({}).effect, "ask") // no effect → treated as ask
  assert.equal(gatePermissionEvent({ action: "shell", effect: "allow" }).effect, "allow") // no resources
  assert.equal(gatePermissionEvent({ action: "unknown-action", resources: ["x"], effect: "allow" }).effect, "allow")
  assert.equal(gatePermissionEvent(undefined).effect, "ask")
})
