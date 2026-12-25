# Nix store corruption from `system.autoUpgrade` (2026-12-23/24)

Status: **writer removed** (PR #53), **legacy damage partly cleaned** (2026-12-24 run deleted 8
dead paths; 98 remain, held alive by gc roots), deploys unblocked by re-ingestion.

## Symptom

A CI fleet deploy fails during `nix copy` to a host:

```
error: hash mismatch importing path '/nix/store/<hash>-source';
         specified: sha256:<A>
         got:       sha256:<B>
error (ignored): unexpected end-of-file
```

The trailing `unexpected end-of-file` and `interrupted by the user` lines are cascade from the
aborted transfer, not separate faults. morph fails during the **push** phase, so nothing activates
and the fleet stays healthy on the previous revision — the failure is loud and safe, which is the
one good property here.

`nix-store --verify-path <path>` confirms it: `path ... was modified! expected hash ..., got ...`.

## Root cause

`system.autoUpgrade` on the workstation was configured as:

```nix
system.autoUpgrade = {
  dates = "04:00";
  flake = inputs.self.outPath;            # a READ-ONLY /nix/store path
  flags = [ "--update-input" "nixpkgs" ]; # an operation that WRITES flake.lock
};
```

`inputs.self.outPath` _is_ the ingested flake source in `/nix/store`, and `--update-input`
regenerates `flake.lock`. The job ran as root at 04:00 daily, so the write into the store
**succeeded** instead of failing, leaving a path whose contents no longer hash to its own name.
Removed in PR #53; see the comment left in `system-configs/nixos/system.nix`.

## Why it spread, and why it outlived the fix

Nix's store deduplicates identical files by hardlinking them to `/nix/store/.links/<hash>`.
`flake.lock` changes rarely, so dozens of commits' source paths shared **one inode**. Writing an
updated lock _in place_ into one of them modified that shared inode — so every path deduped
against it changed content simultaneously, and all of them became invalid at once.

Measured 2026-12-24 via `find /nix/store -maxdepth 2 -name flake.lock -newermt 2000-01-01`:

- **106 corrupt `flake.lock` files**, all under `*-source` paths, spread over **4 poisoned inodes**
  — 96 paths on inode `2252950`, 8 on `49206469`, 1 each on `40662122` and `51388767`. (An earlier
  count of 99 used a different criterion; the store moves between measurements.)
- Every inode's link count is exactly **paths + 1** — `links=97` for 96 paths, `links=9` for 8,
  `links=2` for 1. The extra link is the `/nix/store/.links/<hash>` dedup entry.
- That entry is keyed by a hash its content **no longer matches**. Proof: the `.links` entry named
  by the _corrupt content's own_ hash (`sha256:e7f481cc…` → nix32
  `1rv4459hfdmgv183qqdf0k12fhpav54sf71v20v8izym1v683x77`) is **absent**, so each poisoned inode's
  extra link must be registered under the _original_ pre-write hash — a dedup entry whose name lies
  about its content.
- The largest group's content hashed to `e7f481cc0ed5ff8836103b1c…`; the legitimate committed lock
  hashes to `2bb5314a993d4227473d32bd…`.
- The modification was a single node: nixpkgs `64ac961a07ffd23b52f06ae9f6e6fc84dad7906e` →
  `d2459b10f99a84d4807eb2be29a0bb2ff2330323`, i.e. the value `--update-input` resolved to.
- The corrupt file carried `size=10907` and `mtime=2026-12-23 04:00:15` — the job's scheduled time.
- The four poisoned `.links` entries carry mtimes at **04:00 on four different days** —
  `2025-04-23 04:00:24`, `2026-10-30 04:00:12`, `2026-11-30 04:00:07` and `2026-12-23 04:00:15` —
  so the job corrupted the store on four separate occasions over about eight months, not once.
- Every other file in the affected paths kept nix's normalized `1970-01-01 00:00:01` epoch; only
  `flake.lock` carried a real mtime. **That is the tell**: a file written after ingestion keeps a
  real mtime, ingested files do not.

This is why removing the job did not immediately fix deploys. The writer was gone, but the paths
already damaged stayed damaged, and current `main`'s source path was among them.

## Why new commits are clean (verified, not assumed)

A probe commit was made in a throwaway worktree and ingested. Its source path:

- `nix-store --verify-path` → silent (valid)
- `flake.lock` content hash → `2bb5314a993d4227473d32bd…`, the **legitimate** value
- zero occurrences of the poisoned `d2459b10…` revision
- `links=1` and mtime `1969-12-31 17:00:01` (nix's normalized epoch)

The `.links` entry keyed by the legitimate hash no longer exists, so dedup cannot reintroduce the
corrupt content. **Consequence: any new commit produces a clean source path**, which is how deploys
were unblocked without root access or store surgery.

## What remains (state after the 2026-12-24 cleanup run)

A cleanup script ran on 2026-12-24 via `systemd-run`:

| item                             | count                                 |
| -------------------------------- | ------------------------------------- |
| corrupt `flake.lock` files found | 106                                   |
| deleted (dead)                   | 8                                     |
| alive, left alone                | 98                                    |
| poisoned `.links` entries        | 4 — survived the first run, see below |

The 98 remaining paths are **alive**: held by gc roots, mostly the flake registrations of the
worktrees under `~/.local/share/opencode/worktree/*` (79 at the time) and
`/nix/var/nix/gcroots/auto/*`. Nothing live in a deployed toplevel references them (checked: zero
overlap with the shipped closures), so they are harmless — but they will fail `nix copy` if
anything ever needs to ship them again, and they become deletable as the worktrees are cleaned up.
Re-running the script then collects them.

### Why the four `.links` entries survived — the store is mounted read-only

NixOS mounts `/nix/store` **read-only** by default (`boot.readOnlyNixStore`, applied in
`stage-2-init.sh`), and only the `nix-daemon` holds a writable view, in its own mount namespace.
The script's direct `find -delete` on `.links` hit **EROFS** even as root. It looked successful
because `find -print -delete` prints _before_ attempting the delete and the error had been
redirected to `2>/dev/null`. Remove the entries through the daemon's namespace instead:

```sh
sudo nsenter -t "$(pgrep -xo nix-daemon)" -m -- rm -f \
  /nix/store/.links/<each poisoned name>
```

The script now detects the read-only store, deletes via that namespace, and verifies by re-running
the inode search rather than trusting the print.

### The re-ingestion hazard, corrected

Nix hardlinks to `.links/<hash>` on ingestion _without re-reading the target_, so a poisoned entry
would hand corrupt content to any future file that hashes to its name. What is **not** supported is
the trigger named in the first version of this document — checking out or bisecting an older commit
whose `flake.lock` is one of those four versions. Only 31 commits in this repo have ever touched
`flake.lock`, all 31 were hashed, and **none** matches any of the four poisoned entry names. Those
names therefore correspond to a lock state that never reached a commit on `main` — most likely a
transient `--update-input` output or a branch outside `main`'s history. The mechanism is proven
(all four entries: name ≠ content); that trigger is not, and should not be repeated as fact.

### Still not fixed

- The 98 alive paths — dead weight until their gc roots go away.
- The four poisoned `.links` entries, until the `nsenter` command above is run.
- No `--repair`: a `-source` path has no upstream to re-fetch from. Do not hand-write a
  "corrected" `flake.lock` into a shared inode — the four inode groups hold four different
  originals, and one write fixes one group while corrupting the others. (And because none of the
  names matches a commit, the original content is not necessarily recoverable from git at all.)

## Diagnosis traps recorded so the next person does not repeat them

1. **`nix hash path` and `nix-store --verify-path` disagree in useful ways.** The former hashes
   what is on disk; the latter compares against what the store DB records. Both are needed to tell
   "content changed" from "DB is wrong".
2. **Do not test file presence with `cat f | tr -d '\n' && echo PRESENT`.** `tr` succeeds even when
   `cat` fails, so it always prints PRESENT. This produced a false result mid-investigation. Test
   with `[ -e "$f" ]`.
3. **A file's mtime inside a store path is diagnostic.** Ingested files are normalized to
   `1970-01-01 00:00:01`; anything with a real mtime was written after ingestion.
4. **`links=N` above 1 means the file is deduplicated**, so an in-place write to it is not local to
   one path. Check this before reasoning about "which path got modified". Note the off-by-one:
   `links` counts the `.links` entry too, so `links = (affected store paths) + 1`. Reading `97`
   as "97 corrupt paths" overcounts by one and, worse, hides the fact that a poisoned **dedup
   entry** exists — which is the part with lasting consequences.
5. **`--impure` resolves inputs from `/etc/nix/registry.json`, not `flake.lock`.** On this host the
   registry's nixpkgs was `d2459b10…`, the same revision the corruption wrote, which made an
   unrelated measurement artefact look like evidence of the bug. Never compare locally computed
   hashes to CI-produced ones without pinning the input.
6. **A green CI does not mean the deploy is correct, and a red deploy does not mean the fleet is
   broken.** This failure happened in the push phase, before any activation.
7. **Do not conclude "inert" from "nothing live references it".** A corrupt store path is dead
   weight; a corrupt `.links` entry is a **trap that fires on future ingestion**, because nix
   hardlinks to it by name without verifying content. Always ask what would happen if the same hash
   were ingested again, not only what references the path today.
8. **A timestamp earlier than the tree containing it is impossible — so it was linked, not
   written.** The corrupt lock's mtime predated the commit whose source path held it by 13 hours.
   That contradiction, not the hash mismatch, is what revealed hardlink sharing.
9. **`/nix/store` is mounted read-only on NixOS; only `nix-daemon` has a writable view.** So a
   direct `rm`/`find -delete` fails with EROFS even as root, while `nix-store --delete` works (it
   goes through the daemon). `findmnt -T /nix/store` shows `ro` on the host and `nix-daemon`'s
   `/proc/<pid>/mountinfo` shows `rw` in its own namespace. To delete store files directly, use
   `nsenter -t "$(pgrep -xo nix-daemon)" -m -- rm -f …`.
10. **`find -print -delete` prints before deleting, and `2>/dev/null` hides the failure.** The
    first cleanup run reported "deleted:" for all four `.links` entries while none were actually
    removed. Verify the post-condition with a second lookup; never trust a print. And do not
    redirect stderr away on a destructive step.

## Related

- `docs/permission-gates.md` §6c — the ask-lane policy in force when this was diagnosed.
- The `26.05pre-git` versus `26.05.20261204.64ac961` toplevel-naming divergence is a separate,
  benign effect (nixpkgs' `versionSuffix` reads a `.version-suffix` file absent from GitHub
  tarballs). It is **not** this corruption, and it means toplevel store paths must never be used to
  identify a revision — use `system.configurationRevision`, exposed as
  `homelab_configuration_revision_info`.
