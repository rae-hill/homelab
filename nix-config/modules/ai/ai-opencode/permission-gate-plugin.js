// homelab permission gate — opencode plugin (runbook: docs/permission-gates.md).
//
// WHY THIS EXISTS: every T3 thread runs runtimeMode "full-access", and T3's
// OpenCode adapter injects a session rule { action: "*", resource: "*",
// effect: "allow" } (repos/t3code packages/provider-opencode/src/server/v2/
// adapter.ts sessionRules(), ~:375-393, pushed via session.create/update
// ~:2841-2851/:3470-3482). opencode evaluates permission rules with findLast
// over [agent/config rules …, session rules …, savedRules …] (vendored v2.1.4
// packages/core/src/permission.ts: evaluate() :74-84, configured() :145-150,
// evaluateInput :160-177; identical findLast in the deployed v2.4.1 binary,
// minified HU/Og), so that wildcard — injected LAST — outvotes EVERYTHING in
// the HM-managed config: the allowlist, the catch-all asks, even the
// sops/sudo denies. Under T3, config permissions are decoration.
//
// THE LEVER: the `permission.evaluate` plugin hook fires AFTER all rule
// layers and its return event's `effect`/`message` are what the caller uses
// (permission.ts :166-177 — `return { effect: event.effect, message:
// event.message, … }`; deployed v2.4.1 binary: `Y=yield*
// d.trigger("permission","evaluate",{…effect:W})` then `{effect:Y.effect,
// message:Y.message,…}`). One HM-deployed plugin therefore gates the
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
// So this plugin iterates event.resources itself and escalates the aggregate.
// Note: config-level DENY short-circuits BEFORE the hook (denied() at :153,
// evaluateInput :162) — but under the T3 wildcard that path never fires
// (findLast picks the wildcard allow), which is exactly why the hook must
// re-enforce the absolute bans.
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
// command or the `permission-gate` flake check). Escalation only: the hook
// can turn allow→ask, allow/ask→deny (absolute bans); it NEVER relaxes.
// Known limitation (documented, by design): single-command EXECUTOR WRAPPERS
// ("bash -c '…'", "nix develop -c …") are ONE resource and ride their own
// prefix — same conceded same-user trust model as the rest of the doctrine.

export const PLUGIN_ID = "homelab-permission-gate"

const norm = (value) => String(value ?? "").trim()

// git GLOBAL options (-C <dir>, -c <k=v>, --git-dir[= <dir>], --work-tree…)
// can sit between `git` and the subcommand. The saved-rules audit found live
// `git -C *` / `git -c *` allows, so normalize them away before classifying:
// "git -C /repo push" must gate exactly like "git push".
export function stripGitGlobalOpts(resource) {
  const tokens = norm(resource).split(/\s+/)
  if (tokens[0] !== "git") return tokens.join(" ")
  let i = 1
  while (i < tokens.length) {
    const t = tokens[i]
    if (t === "-C" || t === "-c" || t === "--git-dir" || t === "--work-tree") {
      i += 2
      continue
    }
    if (t.startsWith("--git-dir=") || t.startsWith("--work-tree=")) {
      i += 1
      continue
    }
    break
  }
  return ["git", ...tokens.slice(i)].join(" ")
}

// ── DENY classes (absolute bans — enforced even over an existing ask) ──────
export const SHELL_DENY_CLASSES = [
  // sops: agents never touch secret material (AGENTS.md; deploying-hosts).
  { name: "sops", re: /^sops(?:\s|$)/ },
  // sudo: no NOPASSWD anywhere; deploys/sudo go through T3 request_secret
  // (deliverable: deploying-hosts skill). sudoedit is the same escalation.
  { name: "sudo", re: /^(?:sudo|sudoedit)(?:\s|$)/ },
]

// ── ASK classes (human gate — escalate allow → ask) ────────────────────────
// Each prefix form covers ALL its flag variants by construction (e.g.
// "git push" matches --force, --force-with-lease, -f, --delete alike).
export const SHELL_ASK_CLASSES = [
  // publish: branch pushes (all force variants explicitly included)
  { name: "git-push", re: /^git\s+push(?:\s|$)/ },
  // publish: the agent-git lane's own push/approve subcommands (AGENTS.md
  // doctrine: ask-gated there too; config rule is overridden under T3)
  {
    name: "agent-git-publish",
    re: /^(?:agent-git|(?:bash\s+)?(?:\.\/)?scripts\/agent-git\.sh)\s+(?:push|approve)(?:\s|$)/,
  },
  // history rewrite / ref mutation (AGENTS.md "Rewinding is not debugging",
  // "never move a branch another worktree has checked out")
  { name: "git-reset-hard", re: /^git\s+reset\s+(?:\S+\s+)*--hard(?:\s|$)/ },
  { name: "git-branch-force", re: /^git\s+branch\s+(?:\S+\s+)*-\S*[fF]\S*(?:\s|$)/ },
  { name: "git-update-ref", re: /^git\s+update-ref(?:\s|$)/ },
  // GitHub write lifecycle (PR creation/merge/review/close/edit + raw API)
  { name: "gh-pr-write", re: /^gh\s+pr\s+(?:create|merge|review|close|edit)(?:\s|$)/ },
  { name: "gh-api", re: /^gh\s+api(?:\s|$)/ },
  // destructive fs (config policy: rm asks; saved-rules audit found `rm *`)
  { name: "rm", re: /^rm(?:\s|$)/ },
  // fleet deploys (deploying-hosts: owner + Controller only, sudo-gated)
  { name: "deploy", re: /^(?:deploy|morph)(?:\s|$)/ },
  { name: "host-rebuild", re: /^nixos-rebuild\s+(?:\S+\s+)*switch(?:\s|$)|^darwin-rebuild(?:\s|$)/ },
  { name: "remote-build", re: /^remote-build-[\w.-]+(?:\s|$)/ },
  // the T3 service itself (a restart kills every live thread's server)
  { name: "t3code-service", re: /^systemctl\s.*\b(?:start|stop|restart)\b.*t3code/ },
  // ssh into fleet hosts (bare names + plato-splunk.media/neko-bicolor.ts.net
  // FQDNs both contain the host token; names mirror nix-config/constants.nix
  // + service-registry.nix — update here if the fleet changes)
  { name: "ssh-fleet", re: /^ssh\s.*\b(?:augustus|cicero|praeconinus|aedilis|mini|nixos)\b/ },
]

// ── non-shell gates ────────────────────────────────────────────────────────
// webfetch: AGENTS.md has always claimed "webfetch asks" — make it true even
// under the T3 wildcard.
// secrets files: edits to sops-encrypted material or the sops config are
// owner-lane operations (sops execution is denied; ciphertext edits should
// still surface a human card).
export const SECRETS_PATH_PATTERNS = [
  /(?:^|\/)nix-config\/.*\/secrets\//,
  /(?:^|\/)\.sops\.yaml$/,
]

export function isSecretsPath(resource) {
  const r = norm(resource)
  return SECRETS_PATH_PATTERNS.some((re) => re.test(r))
}

export function classifyShell(resource) {
  const r = stripGitGlobalOpts(resource)
  for (const c of SHELL_DENY_CLASSES) if (c.re.test(r)) return { kind: "deny", name: c.name }
  for (const c of SHELL_ASK_CLASSES) if (c.re.test(r)) return { kind: "ask", name: c.name }
  return null
}

// Pure decision function — unit-testable without the plugin host.
// Input: the hook event ({ action, resources, effect }). Output:
// { effect, message? } the hook should apply. Rules:
//   - DENY classes win over ANY incoming effect (absolute bans);
//   - ASK classes / webfetch / secrets-file edits escalate allow → ask
//     (an incoming ask is left untouched — already gated);
//   - never downgrade; never invent an effect for unmatched resources.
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
    for (const resource of resources) {
      const hit = classifyShell(resource)
      if (hit?.kind === "ask") {
        if (current === "allow") {
          return { effect: "ask", message: `gated by homelab policy: ${hit.name}` }
        }
        return { effect: current }
      }
    }
    return { effect: current }
  }

  if (action === "webfetch" && current === "allow") {
    return { effect: "ask", message: "gated by homelab policy: webfetch" }
  }

  if (action === "edit" && current === "allow") {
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
