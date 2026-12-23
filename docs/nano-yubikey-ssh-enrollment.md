# YubiKey 5C Nano — FIDO2 SSH + Git Commit Signing Enrollment Runbook

> Status: **READY FOR LIVE ENROLLMENT** — all nix wiring is on branch
> `t3/fido2-ssh-git-signing` (askpass script, env vars, sops/secretspec
> declaration, ssh/git config). Executed by the **T3 supervisor together with
> the owner** (steps 2, 5, and every touch/PIN interaction need a human).
> Coding agents must NOT run any step here that mutates the key or creates
> secrets (`sops`/`sudo` are denied to agents by policy anyway).
>
> **2026-12 doctrine update:** GitHub git auth stays **SSH + YubiKey
> primary** (owner decision 2026-12-10, re-affirmed 2026-12-11 —
> `docs/triage/README.md` item 1): pushes/fetches ride the touch-required
> auth key's **15-minute ControlMaster warm window** (§7–§8, `~/.ssh/config`
> `controlPersist 15m`); the owner re-warms with `ssh -T git@github.com`
> (touch) ahead of a publish batch. The `gh` CLI / GitHub-MCP API lane uses
> its own token and never changes the git transport; HTTPS + PAT is at most
> an owner-authorized fallback
> (`.opencode/skills/controller-workflow/SKILL.md` → GitHub auth). Commit
> signing with the no-touch key (§4) is unchanged and remains the daily path.

## 0. Facts this runbook is built on

Hardware (verified live via read-only `ykman`, 2026-12-06):

| Item                 | Value                                                                                                                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Key                  | YubiKey 5C Nano, serial **34699974**, firmware 5.7.4, OTP+FIDO+CCID, plugged into workstation `nixos`                                                                                                                                                                    |
| FIDO2 PIN            | **set but value UNKNOWN — 8 attempts remaining.** NEVER guess/try values: FIDO2 PIN lockout after 8 failures is permanent until `ykman fido reset` (which wipes credentials). This is why step 2 resets before setting the new PIN                                       |
| FIDO2 storage        | `Credential storage remaining: 100` → no resident credentials exist → **`ykman fido reset` loses nothing**                                                                                                                                                               |
| FIDO2 min PIN length | 4 (our new PIN is 8 digits)                                                                                                                                                                                                                                              |
| PIV                  | PIN locked (0/3), management key + PUK factory default, slot 9C holds a dead personal PKI key (owner confirmed dead, full PIV reset approved) — **out of scope for this runbook**; PIV reset belongs to the CA/client-cert workstream, do NOT run `ykman piv reset` here |
| Retired key          | YubiKey 5C NFC FIPS (27193970) removed from service; its sk key files (`~/.ssh/yk_ssh_keys/id_ed25519_sk{,_yk3_backup}`) are stale references elsewhere in the ssh config — untouched here                                                                               |
| Workstation ssh      | OpenSSH **10.6p2** (nixpkgs-unstable), built `--with-security-key-builtin=yes` + libfido2 1.17.0 (sk ops run in the sandboxed `ssh-sk-helper`, `libexec/ssh-sk-helper` links libfido2). `ssh -Q key` lists `sk-ssh-ed25519@openssh.com`                                  |
| Agent shell env      | opencode/T3 spawn `$SHELL` = zsh with `-c`; `~/.zshenv` sources HM `hm-session-vars.sh`, so `home.sessionVariables` reach **every** agent shell (verified live: `CA_URL`, `SSH_AUTH_SOCK` present)                                                                       |

Design decisions (owner-approved):

- **Key type** `sk-ssh-ed25519@openssh.com`, **non-resident**: the key-handle
  file lives on disk (`~/.ssh/yk_ssh_keys/id_ed25519_sk_nano`, restic-backed),
  the token is still required for EVERY private-key operation, and no
  on-token credential slot is consumed. Resident mode was rejected: it buys
  multi-computer roaming (single-workstation setup — not needed) at the cost
  of storing both key halves on the token (theft surface) and consuming
  credential slots.
- **`-O no-touch-required`** (no user-presence for signatures) **+
  `-O verify-required`** (PIN for every signature). PIN delivered
  non-interactively by `SSH_ASKPASS` → `ssh-sk-askpass` →
  `/run/user/1000/secrets/ssh_sk_pin` (sops-nix, `SSH_ASKPASS_REQUIRE=force`
  so it works on TTY and TTY-less agent shells alike; the script only answers
  prompts containing "PIN" and exits non-zero otherwise — unrelated ssh
  passphrase prompts fall back to the terminal and never see the FIDO PIN).
- **One key for GitHub auth AND commit signing** (registered twice on
  GitHub, once per key type). ⚠️ Known risk: GitHub has historically
  **rejected sk auth signatures without the user-presence flag** — see §7.
  The runbook tests this explicitly and §8 is the pre-written fallback.
- **Git signing**: `gpg.format=ssh`, `user.signingkey` = absolute sk key
  path, `commit.gpgsign=true` (matches the augustus convention). gpg is not
  installed; the previous hand-edited `gpg.format=openpgp` + no
  `user.signingkey` (the broken state) is replaced by HM-managed config.

Nix files that must already be in place (this branch):

- `nix-config/modules/shell/shell-ssh-sk.nix` — askpass script
  (`ssh-sk-askpass`), `SSH_ASKPASS`/`SSH_ASKPASS_REQUIRE`/`SSH_SK_PIN_FILE`
  session vars, pathExists-gated `sops.secrets.ssh_sk_pin` declaration.
- `nix-config/home-configs/jacob-nixos.nix` — github.com ssh host block
  (nano key + ControlMaster multiplexing) and `programs.git` signing block.
- `nix-config/system-configs/nixos/secretspec.toml` — `ssh_sk_pin`
  declaration (profile `nixos`, scope `ssh-sk-nixos`, LIFELINE: sops-only
  chain, no 1Password provider).
- `nix-config/system-configs/nixos/sops.nix` — comment pointer.

## 1. Prerequisites

- Supervisor + owner at the workstation, nano plugged in: `ykman list`
  shows serial 34699974.
- `ssh -V` ≥ 8.4 (verify-required support; workstation has 10.6p2).
- ykman 5.x (`ykman --version` → 5.9.1 on the workstation).
- This branch's nix changes need NOT be activated yet — steps 2–5 work on
  the live system as-is. Activation is step 6.

## 2. FIDO2 reset + new random 8-digit PIN

> ⚠️ `ykman fido reset` wipes **ALL** FIDO2/WebAuthn credentials AND the PIN
> on this key — irreversible. Safe here because `ykman fido info` shows
> `Credential storage remaining: 100` (nothing stored). Re-verify that number
> immediately before resetting; if it is NOT 100, STOP and inventory the
> credentials with the owner first (`ykman fido credentials list` needs the
> current PIN — which is unknown — so a non-empty store here means a policy
> decision, not a reset).

The current PIN is unknown, and changing a FIDO2 PIN requires the old one —
hence the reset. ykman 5.x may ask to remove and re-insert the key during
reset; follow its prompt.

```sh
ykman fido info                      # confirm: 100 slots remaining, serial matches
ykman fido reset                     # wipes FIDO applet (see warning)
```

Generate the new PIN into a protected temp file — **never** into shell
history, a transcript, or an agent-visible log:

```sh
umask 077
PINFILE=$(mktemp /tmp/nano-fido-pin.XXXXXX)
shuf -i 10000000-99999999 -n 1 > "$PINFILE"   # random 8 digits, no leading zero
```

Set it (the owner reads the value from `$PINFILE` **in a private terminal**
— `cat "$PINFILE"` — and types it into the prompts; the supervisor should not
record the value):

```sh
ykman fido access change-pin         # fresh token: sets the PIN; enter the 8 digits twice
ykman fido info                      # expect: PIN: 8 attempt(s) remaining
```

## 3. Directories

```sh
mkdir -p ~/.ssh/yk_ssh_keys ~/.ssh/sockets
chmod 700 ~/.ssh/yk_ssh_keys ~/.ssh/sockets
```

(`~/.ssh/sockets` is the ControlMaster socket dir referenced by the
github.com block in `home-configs/jacob-nixos.nix`.)

## 4. Enroll the sk key (non-resident, no-touch + PIN-verify)

```sh
ssh-keygen -t ed25519-sk -O no-touch-required -O verify-required \
  -C "violet@rae-hill.dev nano-34699974" \
  -f ~/.ssh/yk_ssh_keys/id_ed25519_sk_nano
```

- Prompts: **touch the key** (enrollment always requires a touch, even for
  no-touch-required keys), then `Enter PIN for authenticator:` (new 8-digit
  PIN; asked once or twice depending on the flow).
- **Passphrase: press Enter twice (empty).** A key-file passphrase would add
  a second prompt (`Enter passphrase for key …`) that the askpass script
  deliberately does NOT answer (no "PIN" in the prompt) — a passphrase would
  break headless signing. The PIN + token possession is the protection here.
- Sanity: `ssh-keygen -l -f ~/.ssh/yk_ssh_keys/id_ed25519_sk_nano` prints
  `256 SHA256:… (ED25519-SK)`.

### 4b. PIN → sops secret (+ 1Password backup)

Owner/supervisor only (`sops` is denied to coding agents):

```sh
cd ~/git/homelab        # PRIMARY checkout
sops nix-config/system-configs/nixos/secrets/ssh-sk.yaml
```

New file — sops picks recipients from `.sops.yaml` (creation rule
`secrets/([^/]+/)?[^/]+\.(yaml|json|env|ini)$` matches this path; all six age
keys). Add exactly one key with the PIN value from `$PINFILE`:

```yaml
ssh_sk_pin: <the 8-digit PIN>
```

Save, then **commit the encrypted file** (ciphertext is safe in git):

```sh
git add nix-config/system-configs/nixos/secrets/ssh-sk.yaml
git commit --no-verify -m "chore(secrets): add nano FIDO2 ssh_sk_pin (encrypted)"
```

Committing the file flips the `builtins.pathExists` gates in
`shell-ssh-sk.nix` — the sops declaration becomes active on the next eval.

**1Password backup** (per `docs/1password-agent-integration.md` and
`docs/secretspec-migration-plan.md` §4.4 conventions): create a Secure Note
titled `secretspec/homelab/nixos/ssh_sk_pin` in the owner's vault with the
PIN in the notes field. This is a **human backup only** — the secretspec
chain stays sops-only (LIFELINE: git auth/signing must work with 1Password
down).

Then destroy the temp file: `shred -u "$PINFILE"` (or `rm -P`).

## 5. Register on GitHub (owner, web UI — `gh` is NOT logged in)

`cat ~/.ssh/yk_ssh_keys/id_ed25519_sk_nano.pub` and register the SAME public
key twice under **Settings → SSH and GPG keys → New SSH key**:

1. Key type **Authentication Key**, title `YubiKey 5C Nano (34699974)`.
2. Key type **Signing Key**, title `YubiKey 5C Nano (34699974) signing`.

(Paste the plain `sk-ssh-ed25519@openssh.com AAAA…` blob; do NOT prefix it
with option words like `no-touch-required` — GitHub's API rejects that
authorized_keys-style syntax, github/ssh_data#70.)

## 6. Land + activate the nix config (supervisor)

1. Land this branch onto local `main` through the PR flow (AGENTS.md →
   Shared-repo git safety, currency bullet: branch from current
   `origin/main`, never rebase a published branch — the merge-commit method
   lands it with signatures intact).
2. On the workstation, rebuild host `nixos` (carries the HM config for
   jacob) per the usual deploy flow, e.g.
   `nixos-rebuild switch --flake .#nixos` (or `home-manager switch` for a
   jacob-only HM activation).
3. Verify activation:

```sh
ls -l /run/user/1000/secrets/ssh_sk_pin        # -r-------- jacob (0400)
zsh -c 'echo $SSH_ASKPASS $SSH_ASKPASS_REQUIRE $SSH_SK_PIN_FILE'
#  → /nix/store/…-ssh-sk-askpass/bin/ssh-sk-askpass force /run/user/1000/secrets/ssh_sk_pin
git config --get gpg.format                    # ssh
git config --get user.signingkey               # /home/jacob/.ssh/yk_ssh_keys/id_ed25519_sk_nano
git config --get commit.gpgsign                # true
```

4. secretspec: `secrets-check nixos --scope ssh-sk-nixos` resolves
   `ssh_sk_pin` (only works after 4b committed the encrypted file).

## 7. Test GitHub auth — ⚠️ known user-presence risk

```sh
ssh -T git@github.com        # interactive; touch the key IF prompted
```

Expected on success: `Hi rae-hill! You've successfully authenticated, but
GitHub does not provide shell access.`

**Known risk (researched 2026-12-06):** GitHub requires a **touch
(user presence) for every sk-key authentication** and has rejected
`no-touch-required` since launch (GitHub security blog 2021-05-10: "we
determined our current approach to require presence and intention is the
best balance"; community discussion
`orgs/community#10593` still open with failure reports through Nov 2026 —
symptom: auth hangs/timeouts or `Permission denied (publickey)` even though
the PIN was supplied; `github/ssh_data#70` closed not-planned). Our key is
no-touch-required, so its auth signatures carry the UV (PIN) flag but NOT
the UP (touch) flag — GitHub may refuse them. **Signing is NOT affected**
(commit-signature verification is a separate path and community reports
confirm no-touch signatures verify fine).

If `ssh -T git@github.com` fails/hangs while the PIN was demonstrably fed
(askpass works — see §9 test), GitHub is enforcing presence → go to §8.

## 8. Plan B (only if §7 shows GitHub rejects no-touch auth)

Keep `id_ed25519_sk_nano` as the **signing** key (unchanged) and add a
touch-required **auth** key:

```sh
ssh-keygen -t ed25519-sk -O verify-required \
  -C "violet@rae-hill.dev nano-34699974 auth" \
  -f ~/.ssh/yk_ssh_keys/id_ed25519_sk_nano_auth      # touch-required = default
```

- Register `id_ed25519_sk_nano_auth.pub` on GitHub as an **Authentication
  Key** (the nano key's Authentication-Key registration may be deleted).
- One-line nix change in `home-configs/jacob-nixos.nix`: github.com
  `identityFile` → `~/.ssh/yk_ssh_keys/id_ed25519_sk_nano_auth`. Rebuild +
  reactivate. `user.signingkey` stays on the no-touch key, so **agent
  commit signing remains fully non-interactive**.
- Operating model for pushes: GitHub auth needs a physical touch per NEW
  connection, amortized by the ControlMaster window (15 min `ControlPersist`
  in the github.com block). The Controller's push flow already has the owner
  in the loop (opencode's `git push` ask-prompt): owner approves → owner
  touches the nano when ssh prompts `Confirm user presence` → push proceeds.
  Warm the window ahead of a batch of agent operations with
  `ssh -T git@github.com`.
- A cold `git fetch` by an agent with no master connection will **hang
  waiting for a touch** — agents must surface that to the Controller
  (timeout + report), never retry-loop.
- Alternative to a second key: flip the existing key's flags in place —
  OpenSSH ≥ 10.5 supports `ssh-keygen -p -O touch-required -f <keyfile>`
  (10.5 release notes: "set or clear the touch-required and verify-required
  flags … when resetting a private key's passphrase"). NOT recommended as
  primary: it changes the public blob (GitHub re-registration required) and
  would make every commit signature require a touch too, breaking
  non-interactive agent signing.

## 9. Test git SSH signing (non-interactive path)

```sh
# allowed_signers for local verification (once):
echo "violet@rae-hill.dev $(cat ~/.ssh/yk_ssh_keys/id_ed25519_sk_nano.pub)" \
  > ~/.ssh/allowed_signers
chmod 600 ~/.ssh/allowed_signers

# scratch repo, signed commit with NO tty (agent-shaped):
cd "$(mktemp -d)" && git init -q sign-test && cd sign-test
echo ok > f && git add f
zsh -c 'git commit --no-verify -q -m "ssh signing smoke test" < /dev/null'
git log --show-signature -1     # expect: Good "git" signature for violet@rae-hill.dev
```

- The commit must succeed with no touch and no visible PIN prompt (askpass
  feeds the PIN). If it fails with `ssh-keygen -Y sign failed`, check in
  order: nano plugged in (`ykman list`), `/run/user/1000/secrets/ssh_sk_pin`
  exists and is jacob-readable, `zsh -c 'echo $SSH_ASKPASS'` points at the
  nix store script (NOT seahorse), `ssh-keygen -Y sign -n git -f
  ~/.ssh/yk_ssh_keys/id_ed25519_sk_nano` run manually for the real error.
- Final check (supervisor + owner): push a scratch branch containing the
  signed commit and confirm the **Verified** badge on GitHub, then delete
  the branch.

## 10. Post-enrollment checklist

- [ ] `ykman fido info`: PIN 8 attempts remaining (fresh), storage 99/100
      or 100/100 (non-resident keys do not consume slots).
- [ ] `ssh-sk-askpass "Enter PIN for authenticator: "` prints the PIN
      (owner terminal only); `ssh-sk-askpass "Enter passphrase for key x:"`
      exits 1 silently.
- [ ] `ssh -T git@github.com` → success (§7) or Plan B executed (§8).
- [ ] Signed scratch commit verifies locally (§9) and shows **Verified** on
      GitHub.
- [ ] `secrets-check nixos --scope ssh-sk-nixos` green.
- [ ] `shred -u "$PINFILE"` done; PIN saved in 1Password (4b); encrypted
      yaml committed.
- [ ] AGENTS.md/`.opencode/skills/controller-workflow` understood by the
      Controller (push authorization + checklist).
- [ ] Old yk1 references (`id_ed25519_sk` in other host blocks of
      `jacob-nixos.nix`, remote `authorized_keys`) tracked as a SEPARATE
      migration task — this runbook only re-points github.com.

## Failure-mode quick reference

| Symptom                                                                                           | Cause / fix                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git commit` fails: `error: ssh-keygen -Y sign failed`                                            | nano unplugged, PIN secret missing, or HM not activated. Emergency escape (surface to owner, do not make habitual): `git -c commit.gpgsign=false commit --no-verify …`                                                                                                                                                        |
| PIN file error from askpass (`PIN file not readable`)                                             | step 4b/6 not done: no `~/.config/sops-nix/secrets/ssh_sk_pin` (sops-nix HM default dir; check `$SSH_SK_PIN_FILE`). Never type PINs by hand into agent shells                                                                                                                                                                 |
| Agent shell shows seahorse `SSH_ASKPASS`                                                          | shell isn't zsh or `.zshenv` not sourced — check `zsh -c 'echo $SSH_ASKPASS'` vs the ambient env                                                                                                                                                                                                                              |
| `ssh -T git@github.com` hangs / publickey denied although PIN fed                                 | GitHub user-presence enforcement → §8 Plan B                                                                                                                                                                                                                                                                                  |
| `Confirm user presence` prompt seen                                                               | touch-required key in use (Plan B auth key) — owner touches; this never appears for the no-touch signing key                                                                                                                                                                                                                  |
| FIDO PIN locked (0 attempts)                                                                      | do NOT retry; `ykman fido reset` (wipes credentials) → redo §2, rotate the sops secret + 1Password note                                                                                                                                                                                                                       |
| Headless sign/auth fails: `device not found`, or `agent refused operation` with the token present | **Multiple security keys plugged in** — with >1 token, `ssh-sk-helper` enters "select sk by touch" mode and headless contexts have nobody to touch. Steady state: only the nano stays plugged in; break-glass keys are inserted only for explicit bridge work. Verified 2026-12-08.                                           |
| `(signer): agent refused operation` with exactly one token                                        | git delegated signing to `ssh-agent` (key was loaded there — `step ssh certificate` does this by default; pass `--no-agent`) and the agent's sk op failed. Fix: `ssh-add -d <keyfile>`, or sign with `SSH_AUTH_SOCK=` emptied **inside** the shell (`.zshenv` re-exports it): `zsh -c 'export SSH_AUTH_SOCK=; git commit …'`. |
