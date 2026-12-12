// Unit tests for the homelab permission-gate plugin matcher.
// Run: `permission-gate-test` (devshell) | `node --test` in this directory |
//      nix check: `nix build .#checks.x86_64-linux.permission-gate`
// Plain node:test — no workspace entanglement (package.json here sets
// type:module so both files load as ESM).
//
// Regression coverage: PR #20 review round 1 — Blockers 1-6 + Majors 7-9
// (each block below annotated with its finding).
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { test } from "node:test"
import {
  classifyRm,
  classifyShell,
  gatePermissionEvent,
  isSecretsPath,
  normalizeAbsPath,
  normalizeCommandTokens,
  pathTouchesSymlink,
  stripGitGlobalOpts,
  tokenizeShellWords,
  withinAllowedPrefixes,
} from "./permission-gate-plugin.js"
import plugin from "./permission-gate-plugin.js"

const shell = (resource, effect = "allow") => gatePermissionEvent({ action: "shell", resources: [resource], effect })
const shellMany = (resources, effect = "allow") => gatePermissionEvent({ action: "shell", resources, effect })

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
      "\"gh\" pr merge 20",
      "\"deploy\" augustus",
      "\"systemctl\" --user restart t3code",
      "\"ssh\" augustus",
      "/bin/rm -rf /home/jacob/x",
      "\\rm -rf /home/jacob/x",
      "env rm -rf /home/jacob/x",
      "busybox rm -rf /home/jacob/x",
      "ssh AUGUSTUS",
      "ssh jacob@AUGUSTUS.plato-splunk.media",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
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
  assert.equal(shell("git --evil push").effect, "ask")
  assert.equal(classifyShell("git --evil push").name, "git-unknown-global-flag")
  assert.equal(shell("git --version").effect, "allow")
  assert.equal(shell("git --help").effect, "allow")
})
test("B2: global opts + gated subcommands combine", () => {
  assert.equal(shell("git --no-pager reset --hard").effect, "ask")
  assert.equal(shell("env git -C \"/my dir\" branch -f main x").effect, "ask")
})

// ── git-push class (unchanged core) ────────────────────────────────────────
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

// ── agent-git publish lane (Major 8: basename matching) ────────────────────
test("M8: agent-git push/approve gate in EVERY spelling; commit/doctor fluid", () => {
  for (
    const c of [
      "agent-git push -u origin feat/x",
      "agent-git approve 42",
      "agent-git approve 42 --body x",
      "scripts/agent-git.sh push origin x",
      "./scripts/agent-git.sh approve 7",
      "bash scripts/agent-git.sh push origin x",
      "sh scripts/agent-git.sh push",
      "/home/jacob/git/homelab/scripts/agent-git.sh push",
      "/nix/store/abc123-opencode/bin/../../scripts/agent-git.sh approve 3",
      "\"agent-git\" push",
      "\\agent-git push",
      "env agent-git push",
    ]
  ) {
    assert.equal(shell(c).effect, "ask", c)
  }
  for (const c of ["agent-git commit -m x", "agent-git doctor", "scripts/agent-git.sh commit -a"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── history/ref classes (Change 2 + Major 9) ───────────────────────────────
test("git reset (ANY form) / branch -f|-D / update-ref / symbolic-ref / worktree remove gate", () => {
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
    assert.equal(shell(c).effect, "ask", c)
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
test("M7: ALL gh pr write verbs gate; read verbs stay fluid", () => {
  for (
    const c of [
      "gh pr create --title x",
      "gh pr merge --merge",
      "gh pr merge 20 --merge --admin",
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
    assert.equal(shell(c).effect, "ask", c)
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
test("systemctl start/stop/restart *t3code* gates; other units/status don't", () => {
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
    assert.equal(shell(c).effect, "ask", c)
  }
  for (const c of ["systemctl --user status t3code", "systemctl --user restart opencode", "systemctl list-units"]) {
    assert.equal(shell(c).effect, "allow", c)
  }
})

// ── ssh fleet ──────────────────────────────────────────────────────────────
test("ssh to fleet hosts gates (bare/FQDN/case); github/other don't", () => {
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
    assert.equal(shell(c).effect, "ask", c)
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
test("B3/B4: rm expansions in path tokens are unprovable → ask", () => {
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
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (stays ask)`)
  }
})
test("B5: symlink components reject (real-symlink fixture)", () => {
  // intermediate symlink → kernel follows into victim
  assert.equal(shell(`rm -rf ${FX}/link/f.txt`).effect, "ask")
  // trailing slash on symlinked dir → rm follows
  assert.equal(shell(`rm -rf ${FX}/link/`).effect, "ask")
  // recursive form on symlinked final component
  assert.equal(shell(`rm -rf ${FX}/link`).effect, "ask")
  // ".." after a symlink resolves against the TARGET's parent (kernel),
  // lexical collapse is unsound — the raw component walk catches it
  assert.ok(pathTouchesSymlink(`${FX}/link/../victim/f.txt`, true))
  assert.equal(shell(`rm -rf ${FX}/link/../victim/f.txt`).effect, "ask")
  // no symlink → still fine
  assert.equal(shell(`rm -rf ${FX}/victim/f.txt`).effect, "allow")
})
test("B6: sanctioned bases, umbrella dirs, and checkout roots never auto-allow", () => {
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
    assert.equal(shell(c).effect, "ask", c)
  }
  // depth ≥ 2 under the umbrella stays fluid (content INSIDE a worktree)
  assert.equal(shell("rm -rf /home/jacob/.t3/worktrees/homelab/t3-fake/scratch-dir").effect, "allow")
})
test("rm adversarial: every unprovable form → ask", () => {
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
    assert.equal(shell(c).effect, "ask", c)
    assert.equal(shell(c, "ask").effect, "ask", `${c} (stays ask)`)
  }
})
test("rm precedence: downgrade never beats other gated classes", () => {
  assert.equal(shellMany(["rm -rf /tmp/x", "git push origin y"]).effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "git push origin y"], "ask").effect, "ask")
  assert.equal(shellMany(["rm -rf /tmp/x", "sops edit y"]).effect, "deny")
  assert.equal(shellMany(["rm -rf /tmp/x", "\"sudo\" true"]).effect, "deny")
  assert.equal(shellMany(["rm -rf /tmp/x", "sudo true"], "ask").effect, "deny")
  assert.equal(shellMany(["rm -rf /tmp/x", "rm -rf /home/jacob/y"]).effect, "ask")
  assert.equal(shell("rm -rf /tmp/x", "deny").effect, "deny") // never downgrade deny
  assert.equal(shellMany(["git add x", "rm -rf /tmp/y"]).effect, "allow")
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
test("multi-resource: any deny → deny; else any ask → ask; else passthrough", () => {
  assert.equal(shellMany(["agent-git commit -m x", "agent-git push origin x"]).effect, "ask")
  assert.equal(shellMany(["git add x", "sops edit y"]).effect, "deny")
  assert.equal(shellMany(["git add x", "rm -rf /home/jacob/y"]).effect, "ask")
  assert.equal(shellMany(["git add x", "rm -rf /tmp/y"]).effect, "allow") // scoped rm (2026-12-11b)
  assert.equal(shellMany(["git add x", "git status"]).effect, "allow")
  assert.equal(shellMany(["git push x"], "ask").effect, "ask")
  // scanner splits chains per command; each resource classified separately:
  assert.equal(shellMany(["X=../../home/jacob", "rm -rf /tmp/$X"]).effect, "ask")
})

// ── webfetch / secrets-file edits ──────────────────────────────────────────
test("webfetch escalates allow → ask", () => {
  const ev = gatePermissionEvent({ action: "webfetch", resources: ["https://example.com"], effect: "allow" })
  assert.equal(ev.effect, "ask")
  assert.equal(ev.message, "gated by homelab policy: webfetch")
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

// fixture teardown
test("cleanup fixtures", () => {
  rmSync(FX, { recursive: true, force: true })
})
