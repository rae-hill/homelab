# Fleet Deploy Runbook — Browserless SSH Certs + morph (Live Provisioning)

> Companion to `docs/morph-deploy-plan.md` (design + vendored-source citations)
> and `.opencode/skills/deploying-hosts/SKILL.md` (who may deploy, checklists).
> Every step that touches secrets or production is **owner/Controller only** —
> `sops`/`sudo` are denied to coding agents by permission policy, and
> augustus/cicero are LIVE production.
>
> Order matters: phases are dependency-ordered (Kanidm client → step-ca
> provisioner → workstation broker → first issuance → test host → fleet).

## Phase 0 — Prerequisites

- [ ] The deploy work is merged to `origin/main` (PR flow —
      `.opencode/skills/controller-workflow/SKILL.md`) and validation is green
      on the merged tree.
- [ ] **Nano enrollment complete** — `docs/nano-yubikey-ssh-enrollment.md`
      steps 1–6 executed: `~/.ssh/yk_ssh_keys/id_ed25519_sk_nano{,.pub}`
      exists, `ssh_sk_pin` sops secret provisioned and activated (askpass
      feeds the PIN), and `ssh -T git@github.com` / commit signing verified.
      Everything below authenticates SSH with this key; without it, deploys
      cannot proceed.
- [ ] Workstation home-manager generation with the new ssh host entries is
      activated (`deploy nixos` covers it, or `home-manager switch`). Note:
      a missing cert file is tolerated by ssh (plain key offered, cert-only
      servers refuse) — nothing breaks before Phase 5.

## Phase 1 — Generate + provision the M2M client secret (owner/Controller)

ONE secret, ONE sops file, two consumers (augustus `basicSecretFile`,
workstation broker). `.sops.yaml`'s single key group (all six host age keys)
makes the shared file decryptable on both hosts.

```sh
cd ~/git/homelab                                   # PRIMARY checkout
umask 077
TMP=$(mktemp /tmp/step-deploy-secret.XXXXXX)
head -c 48 /dev/random | base64 | tr -d '\n=/' | head -c 64 > "$TMP"   # random 64-char secret
sops nix-config/modules/identity/identity-kanidm/secrets/step-deploy-m2m.yaml
#   add exactly one key, value from `cat $TMP` (read it in YOUR terminal):
#     step_deploy_oidc_client_secret: <value>
shred -u "$TMP"
git add nix-config/modules/identity/identity-kanidm/secrets/step-deploy-m2m.yaml
git commit -m "chore(secrets): add step-deploy M2M client secret (encrypted)"
```

Committing the file flips the `builtins.pathExists` gates in
`identity-kanidm/deploy-client.nix` and `system-configs/nixos/deploy.nix` —
both declarations become active on the next eval.

- Optional human backup (1Password Secure Note titled
  `secretspec/homelab/step_deploy_oidc_client_secret`), mirroring the
  `ssh_sk_pin` convention. The secretspec chain is **sops-only** (no 1Password
  provider): deploys must keep working with 1Password down.
- Verify resolution after both profiles are wired:
  `secrets-check augustus --scope step-deploy-m2m` and
  `secrets-check nixos --scope deploy-broker-nixos`.
- **Rotation later** = same file, new value, then deploy augustus + nixos.

## Phase 2 — Deploy augustus (creates the Kanidm M2M client) — OWNER APPROVAL

The nixpkgs kanidm secret-provisioning creates oauth2 client `step-deploy`
and sets its basic secret from the sops file. **Must precede cicero**: the
step-ca provisioner's `Init` fetches this client's well-known document at
startup; a missing client leaves the provisioner disabled until restart
(`repos/step-ca/authority/authority.go:270-282`).

```sh
deploy augustus          # TTY → morph adds --passwd; or remote-build-augustus (legacy)
```

Verify (as an idm admin):

```sh
kanidm system oauth2 show-basic-secret step-deploy   # matches the sops value
```

(The client is declarative; nothing to create by hand. Manual equivalent, if
ever needed: `kanidm system oauth2 create-basic step-deploy "Step SSH Deploy (M2M)" http://127.0.0.1:10001`.)

## Phase 3 — Deploy cicero (activates the step-ca `kanidm-deploy` provisioner) — OWNER APPROVAL

```sh
deploy cicero            # or remote-build-cicero (legacy)
```

Verify:

```sh
step ca provisioner list --ca-url https://ca.plato-splunk.media \
  --root certs/alford-root.crt | jq -r '.[].name'    # expect: kanidm-deploy present
journalctl -u step-ca -n 50 | grep -i "failed to initialize" || true
#   a "failed to initialize OIDC provisioner kanidm-deploy" line here means
#   Phase 2 didn't land — fix, then `systemctl restart step-ca` on cicero.
```

Optional template sandbox (recommended before trusting principals): spin a
throwaway CA per the `adding-client-certs` skill and confirm the custom SSH
template renders `principals: [jacob admin]` and certType user only.

## Phase 4 — Deploy the workstation (broker socket + `deploy-ssh-cert`)

```sh
deploy nixos             # local nixos-rebuild switch (sudo prompt is local)
```

Verify:

```sh
systemctl status deploy-token-broker.socket          # active (listening)
ls -l /run/deploy-token-broker/token.sock            # srw-rw---- deploy-token-broker
getent group deploy-token-broker                     # members: jacob
command -v deploy-ssh-cert                           # on PATH
```

⚠️ **Group membership needs a fresh login**: jacob's existing sessions
(including the T3/opencode service session and agent shells) do NOT carry the
new `deploy-token-broker` supplementary group until re-login/reboot.
Interim one-liner: `sg deploy-token-broker -c "deploy-ssh-cert"`. If the
broker returns "Permission denied" on the socket, this is why.

## Phase 5 — First issuance (the live claim verification)

```sh
# 1. Broker smoke test — prints a JWT (ey…) with no trailing newline:
socat - UNIX-CONNECT:/run/deploy-token-broker/token.sock | head -c 40; echo

# 2. VERIFY the client-credentials token claims (plan §3.5 is doc-derived —
#    this is the live proof). Capture one token and decode:
T="$(socat - UNIX-CONNECT:/run/deploy-token-broker/token.sock)"
step crypto jwt show <<< "$T"        # or: cut -d. -f2 <<<"$T" | base64 -d 2>/dev/null | jq
#    EXPECT:  iss = https://idm.plato-splunk.media/oauth2/openid/step-deploy
#             aud = step-deploy   (string or single-element list)
#             sub non-empty; NO email, NO groups, NO azp
#    If aud/iss differ, STOP — the step-ca provisioner clientID/endpoint must
#    match (identity-step-ca.nix kanidm-deploy) before issuance can work.

# 3. Issue the cert (uses a FRESH token; the one above is now burned —
#    step-ca tokens are single-use):
deploy-ssh-cert --force

# 4. Inspect:
step ssh inspect ~/.ssh/yk_ssh_keys/id_ed25519_sk_nano-cert.pub
#    EXPECT: Type: user cert; Key: sk-ssh-ed25519-cert-v01@openssh.com;
#            Principals: jacob, admin; Valid: ~2h; KeyId: <token sub>
```

## Phase 6 — Test deploy (harmless-first)

```sh
ssh jacob@augustus.plato-splunk.media true   # non-interactive: PIN via askpass, no touch, no browser
deploy praeconinus                           # least-critical remote NixOS host
```

If ssh auth fails: check cert validity (`step ssh inspect`), group membership
(Phase 4 note), and that the target's `sshd -T | grep -i trustedusercakeys`
points at the step-ca SSH user CA (`certs/ssh_user_ca_key.pub`). mini's
macOS sshd config is NOT nix-managed — verify its `TrustedUserCAKeys` once
before the first mini deploy (plan §11.6).

## Phase 7 — Fleet rollout

```sh
deploy all        # morph tag order: aedilis(dns) → augustus(idm) → cicero(ca) → praeconinus(app), then nixos, mini
```

- **mini requires pushed state**: `deploy mini` sshes in and runs
  `git pull --ff-only && darwin-rebuild switch --flake .#mini` on mini —
  the work must be merged to `origin/main` first (controller-workflow
  skill), otherwise mini builds stale config.
- Per-host deploys remain available (`deploy <host>`); legacy
  `remote-build-*` devshell commands stay in place as the rollback path
  until morph is proven over a few cycles.

## Post-rollout cleanup (separate, after morph is proven)

1. Remove retired yk1/yk3 static keys from server `authorized_keys`
   (`docs/nano-yubikey-ssh-enrollment.md` §10 tracked item) — cert auth is
   the only path then.
2. Consider retiring the `step ssh proxycommand` interactive flow entirely
   (the `kanidm` OIDC provisioner stays for `step ssh login` emergencies).
3. Rotate the legacy plaintext `clientSecret` of the interactive `kanidm`
   provisioner into sops (pre-existing wart; plan §3.4 — deliberately NOT
   extended by this work).

## Rollback / failure notes

| Situation                                     | Action                                                                                                                                                                                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| morph misbehaves                              | Legacy `remote-build-<host>` devshell commands are untouched and keep working (they use the same ssh identity — keep a valid cert via `deploy-ssh-cert`)                                                                                                      |
| Broker dead / secret wrong                    | `systemctl restart deploy-token-broker.socket`; `journalctl -u 'deploy-token-broker@*.service'`; re-check Phase 1–2 (secret equal on both ends)                                                                                                               |
| Cert expired mid-session                      | Established connections survive (cert checked at auth only); run `deploy-ssh-cert` and reconnect                                                                                                                                                              |
| Broker + cert both unavailable, deploy urgent | Emergency interactive path: `step ssh login --provisioner kanidm <host>` (browser OIDC — the OLD flow, intentionally left working)                                                                                                                            |
| Revert everything                             | Revert the branch commits; deploy augustus (kanidm-provision `autoRemove = true` deletes the `step-deploy` client when its declaration disappears), cicero (provisioner gone), nixos (broker/helper gone); HM generation rollback restores the old ssh config |
| Bad activation on a host                      | morph stops the fleet on a failed health check; roll back that host: `ssh <host> sudo nixos-rebuild switch --rollback` (or the generation picker in `/nix/var/nix/profiles/system`)                                                                           |
