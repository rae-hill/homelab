---
name: adding-openclaw-skills
description: Workflow for adding or editing OpenClaw agent skills in the top-level openclaw-skills/ directory, which Nix packages and deploys to mini via skills.load.extraDirs. Covers SKILL.md format and gating, env-var wiring in nix-config/modules/ai/ai-openclaw/service.nix, validation, and deploy. Use when creating a new openclaw skill, editing openclaw-skills/*/SKILL.md, adding skill env vars (JELLYFIN_* etc.), or deploying skills to mini.
---

# Adding OpenClaw Skills

OpenClaw agent skills (the ones the gateway on **mini** loads — distinct from this repo's
`.opencode/skills/`, which are for coding agents working on this repo) are declarative:
markdown lives in the repo, Nix packages it, the gateway discovers it. Adding a skill
should never require editing mini by hand.

## Pipeline

```
openclaw-skills/<name>/SKILL.md          (repo root, git-tracked — one dir per skill)
  └─ openclawSkills derivation           (nix-config/modules/ai/ai-openclaw/service.nix,
                                          runCommand copies the dir into the store)
      └─ skills.load.extraDirs: ["<store path>"]   (rendered into the Nix base skills section,
          └─ skills.entries."<name>".env: { … }     synced by the gateway wrapper into
             (non-secret runtime env,               ~/.openclaw/base/skills.json5; the
              injected per run)                     user-owned ~/.openclaw/openclaw.json pulls
                                                    it in via relative $include — sibling
                                                    keys there override)
              └─ gateway restart tie: the wrapper exports OPENCLAW_NIX_CONFIG_BASE=<openclawBase
                 store path>, and openclawBase embeds openclawSkills — so any skills change
                 changes the launchd command → nix-darwin reloads the agent → the wrapper
                 re-syncs ~/.openclaw/base, which the gateway re-reads at startup
```

`extraDirs` is the **lowest precedence** skill source: a bundled or workspace skill with
the same `name` wins. Check `openclaw skills list` on mini for provenance after deploy.
Discovery finds `SKILL.md` up to 6 levels under the root, but our convention is exactly
`openclaw-skills/<skill-name>/SKILL.md` (flat, directory name = frontmatter `name`).

## SKILL.md format (openclaw v2026.10.5)

```markdown
---
name: my-skill-name
description: What it does + when to use it. This is what the model sees in the prompt catalog.
metadata:
  {
    "openclaw": {
      "emoji": "🛠️",
      "requires": {
        "bins": ["rsync"],
        "env": ["MY_ENV_VAR"],
        "config": ["some.cfg.path"],
      },
    },
  }
---

# Title

Instructions for the agent … use {baseDir} to reference this skill's folder.
```

- Frontmatter is YAML; the `metadata` block is flattened and re-parsed as **JSON5** —
  keep it a single JSON5 object as shown. Only `name` + `description` are required.
- Other optional frontmatter keys: `user-invocable`, `disable-model-invocation`,
  `command-dispatch`, `homepage`.
- **Gating** (`requires.*`) controls _readiness_: missing bins/env/config silently hide
  the skill. `requires.env` IS satisfied by `skills.entries.<name>.env` in the config
  (verified: `repos/openclaw/src/skills/loading/config.ts` →
  `isSkillEnvRequirementSatisfied`). Gate only on what the skill truly cannot run
  without; prefer graceful in-body handling for optional vars so failures are visible.
- The body is injected into the system prompt for eligible skills — **token budget**.
  Keep it tight and imperative; tables over prose.

Authoritative references (prefer over web docs — pinned to the deployed version):

- `repos/openclaw/docs/tools/skills.md`, `creating-skills.md`, `skills-config.md`
- `repos/openclaw/docs/cli/skills.md` (`openclaw skills list/info/check`)
- Schema: `repos/openclaw/src/config/zod-schema.root-shape.ts` (skills section) and
  `zod-schema.root-support.ts` (`SkillEntrySchema`)

## Checklist: adding a new skill

1. `mkdir openclaw-skills/<skill-name>` + write `SKILL.md` (frontmatter `name` must
   match the directory name — our convention; also the key used in `skills.entries`).
2. If the skill needs env vars, add them to the `skillEnv` attrset in
   `nix-config/modules/ai/ai-openclaw/service.nix` (let block) and add a
   `skills.entries."<skill-name>"` block (the jellyfin-media-organizer entry is the
   template). **Non-secret values only** — the config JSON is world-readable-ish state;
   secrets flow through the sops → wrapper-export → `${VAR}` substitution pattern like
   `KAGI_API_KEY`.
3. `git add` the new files **before any Nix evaluation** (flake evaluates the git tree;
   the `openclawSkills` derivation references `../../../../openclaw-skills` by path).
4. Validate:
   ```sh
   # whole mini config still evaluates (catches Nix errors + strict-schema typos in let)
   nix eval .#darwinConfigurations.mini.config.system.build.toplevel.drvPath

   # rendered base sections are valid JSON5 (schema is STRICT — unknown keys = exit 78
   # crash-loop; JSON5 allows only // and /* */ comments, never #). The base is a darwin
   # derivation (can't build on Linux) — extract its buildCommand and run it locally:
   nix derivation show '.#darwinConfigurations.mini.config.environment.etc."openclaw/base".source' \
     | nix shell nixpkgs#jq --command sh -c 'jq -r ".derivations[].env.buildCommand"' > /tmp/opencode/openclaw-base.sh
   mkdir -p /tmp/opencode/openclaw-base && out=/tmp/opencode/openclaw-base bash /tmp/opencode/openclaw-base.sh
   # then parse /tmp/opencode/openclaw-base/*.json5 with any JSON5 parser (e.g. json5 via npm)
   ```
   No hash refreshing needed (the skills derivation is a local copy, not a fetch).
5. Deploy: on mini, `darwin-rebuild switch --flake ~/git/homelab#mini` (the aedilis-first
   DNS ordering rule only applies to new vhosts — not needed for skill changes). The
   gateway restarts automatically when the skills derivation changed (skills → openclawBase
   → wrapper hash → plist reload). If you edited ONLY an existing SKILL.md's body without
   a Nix change… that still changes the store path, so the same tie applies.
6. Verify on mini:
   ```sh
   openclaw skills check          # readiness/gating diagnostics
   openclaw skills list           # provenance (extra dirs source, collisions)
   ```
   or the Control UI (`https://openclaw.plato-splunk.media`) → `$` picker in a new
   session. Gateway log: `~/Library/Logs/openclaw/gateway.log`.

## Gotchas

- `~/.openclaw/openclaw.json` on mini is **user-owned** (seeded once by the wrapper):
  hand edits, `openclaw config set`, and Control UI writes all land there, and sibling
  keys next to a section's `$include` deep-merge OVER the Nix base (arrays concatenate,
  not replace). The base files live at `~/.openclaw/base/*.json5` and are **wrapper-synced
  from Nix at every gateway start** — treat them as read-only (the copies keep the store's
  0444 mode, so writes fail; an edit that did slip through would be overwritten on the
  next start). Writes on Nix-owned keys go through the relative include now (the old
  "would flatten $include-owned config" refusal only covered exterior
  `OPENCLAW_INCLUDE_ROOTS`), so skills wiring changes still flow through nix-config only.
  `OPENCLAW_NIX_MODE` is NOT set anymore. `/etc/openclaw/base` is still rendered
  (other tooling/docs use it) but is NOT the include target — on nix-darwin it is a
  double symlink chain the guarded include reader rejects.
- openclaw persists config writes as plain JSON — JSON5 comments in the user file are
  stripped by the first `config set`/UI save. Base files keep their comments (never
  written). Same for the store copy of the skills: never hand-edit.
- `skills.load.watch` rescans roots on file events, but store paths are immutable, so
  watching buys nothing here — the restart tie is what deploys changes.
- A skill whose `requires.env` you gate on MUST have the matching `skills.entries` env
  (or wrapper export) on every host that loads it, or it silently disappears.
- Name collisions with bundled skills are silent precedence losses, not errors — check
  discovery summaries in the gateway log ("one summary per winning/losing discovery
  root").
- Skill content is model-visible: no credentials, no secrets, no private host details
  beyond what the operator accepts (treat like prompt text).
