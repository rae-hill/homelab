{
  config,
  inputs,
  lib,
  ...
}:
let
  allow = action: resource: {
    inherit action resource;
    effect = "allow";
  };
  ask = action: resource: {
    inherit action resource;
    effect = "ask";
  };
  deny = action: resource: {
    inherit action resource;
    effect = "deny";
  };

  allowShellCmd = map (cmd: allow "shell" "${cmd} *");

  # Review m1: re-gate the destructive argument forms the prefix-glob
  # allowlist cannot exclude (opencode wildcard patterns cannot express
  # negation). MUST sit after allowShellPrograms in the rules list — rules
  # are ordered and last match wins (AGENTS.md → Harness). Not exhaustive:
  # a glob cannot match a flag in arbitrary position with one pattern, so
  # both the flag-first and the flag-after-path positions are listed; forms
  # that match no allow pattern at all fall to the catch-all ask anyway, and
  # the skills forbid these flags outright.
  askGitDestructive = [
    (ask "shell" "git switch -c * --discard-changes*")
    (ask "shell" "git switch -c * --force*")
    (ask "shell" "git switch -c * -f*")
    (ask "shell" "git worktree remove --force *")
    (ask "shell" "git worktree remove -f *")
    (ask "shell" "git worktree remove * --force*")
    (ask "shell" "git worktree remove * -f*")
  ];

  allowRepoEdit = allow "edit" "*";
  askExternalDir = ask "external_directory" "*";
  askWebfetch = ask "webfetch" "*";
  askShell = ask "shell" "*";
  denySops = deny "shell" "sops *";
  denySudo = deny "shell" "sudo *";
  allowShellPrograms = allowShellCmd [
    # read-only inspection
    "cat"
    "cut"
    "date"
    "df"
    "diff"
    "du"
    "echo"
    "fd"
    "file"
    "find"
    "grep"
    "head"
    "hostname"
    "jq"
    "ls"
    "ps"
    "pwd"
    "rg"
    "sort"
    "stat"
    "tail"
    "tr"
    "tree"
    "uname"
    "uniq"
    "wc"
    "which"
    # non-destructive file ops (rm/chmod/chown still ask)
    "cp"
    "ln"
    "mkdir"
    "mv"
    "touch"
    # git inspection + the repo's agent commit convention, plus the
    # worktree/PR-flow plumbing (git switch, ff-only sync of local main)
    # (plain `git commit`/`git push` still ask)
    "git add"
    "git branch"
    "git commit --no-verify"
    "git diff"
    "git fetch"
    "git log"
    "git merge --ff-only"
    "git show"
    "git stash list"
    "git status"
    # Narrowed to the create form (review m1): "git switch -c *" cannot
    # clobber a branch (the destructive -C form does not match and falls to
    # the catch-all ask), and plain `git switch <branch>` now asks. The
    # remaining flag-smuggling forms are re-gated by askGitDestructive below.
    "git switch -c"
    # git worktree plumbing for Controller/reviewer throwaway checkouts
    # (--detach cannot clobber a checked-out branch; remove/prune clean up).
    # CAVEAT (review m1): allowShellCmd expands "<cmd>" to "<cmd> *", which
    # opencode's Wildcard.match compiles to a regex matching ANY trailing
    # args — an allow entry cannot exclude flags by itself ("git worktree
    # remove *" also matches "git worktree remove --force <dir>", destroying
    # a dirty worktree without an ask). The destructive forms are re-gated
    # to ask by askGitDestructive below; agents must never pass --force/-f
    # or --discard-changes regardless (controller-workflow /
    # reviewing-pull-requests skills).
    "git worktree add --detach"
    "git worktree list"
    "git worktree prune"
    "git worktree remove"
    # read-only gh inspection for the PR flow
    # (gh writes — pr create/merge/review — and git push still ask;
    #  sops/sudo remain denied below)
    "gh pr checks"
    "gh pr diff"
    "gh pr list"
    "gh pr view"
    "gh repo view"
    "gh run list"
    "gh run view"
    # headless agent git lane (scripts/agent-git.sh; runbook + threat model:
    # docs/agent-git-1password.md). ONLY the commit subcommand is allowlisted
    # — `agent-git push` and `agent-git approve` (publish-lane writes: branch
    # publication / formal PR approval) deliberately fall through to askShell
    # below, so they stay human gates (same doctrine as plain `git push` /
    # `gh pr review`).
    # Matcher caveats apply as for every entry here (V2 shell rules match the
    # whole command string; the trailing " *" also matches anything appended,
    # including `&&` chains — see the askGitDestructive block below, landed
    # via PR #13): keep
    # this list narrow, and re-verify the final rule ORDER whenever a
    # broader rule is added.
    "agent-git commit"
    "scripts/agent-git.sh commit"
    "./scripts/agent-git.sh commit"
    # nix / node / devshell project tooling
    "dprint check"
    "dprint fmt"
    "nix build"
    "nix develop"
    "nix eval"
    "nix flake check"
    "nix flake metadata"
    "nix fmt"
    "nix run"
    "nixos-rebuild"
    "update-missing-hashes"
    "yarn"
  ];
in
{
  flake.modules.homeManager.opencode-permissions =
    { ... }:
    {
      # FLAT list — REQUIRED: opencode's config normalizer decodes each
      # top-level item against the flat Permission.Rule struct and SILENTLY
      # SKIPS nested arrays (config/normalize.ts, identical in vendored
      # v2.1.4 and deployed v2.4.1; live proof 2026-12-11: 1194
      # "skipped malformed recognized value" warnings at $.permissions.1 in
      # the opencode server log — every nested group below was inert and the
      # whole shell allowlist fell to the catch-all ask). Splice the groups
      # with ++ instead of nesting them. ORDER IS THE SEMANTICS: rules are
      # ordered and last match wins (AGENTS.md → Harness), so
      # askGitDestructive must stay after allowShellPrograms, and the
      # catch-all ask/deny block last.
      programs.opencode.settings.permissions = [
        allowRepoEdit
      ]
      ++ allowShellPrograms
      ++ askGitDestructive
      ++ [
        askExternalDir
        askShell
        askWebfetch

        denySops
        denySudo
      ];
    };
}
