# Runbook: YubiKey-Attested step-ca Client Certificate (Model A)

Status: **LIVE-ENROLLMENT PROCEDURE** — executed once per token by the supervisor + owner
with the YubiKey physically present.
Date: 2026-12-06
Token: **YubiKey 5C Nano, serial 34699974, firmware 5.7.4** (OTP+FIDO+CCID), permanently
plugged into the workstation (host `nixos`).
Companion plan: [`docs/step-client-certs-plan.md`](./step-client-certs-plan.md) §2 (Model A).
Skill: `.opencode/skills/adding-client-certs` (Model A path).

This runbook turns the retired standalone MBP `renew_yk_cert` launchd job into the
Nix-managed `yubikey-client-cert` service (systemd on NixOS, launchd on nix-darwin) and
enrolls the new Nano into the step-ca `client` provisioner's fail-closed `devices`
serial→user map. The Nix modules are already committed and gated **disabled**; this
document is the manual, hardware-touching enrollment that flips them on.

> **Agent guardrail.** Coding agents must NOT run any mutating hardware command
> (`ykman piv reset`, `keys generate`, `access change-*`, `step ca certificate`) and must
> NOT run `sops`, `sudo`, or `git push`. Every command below marked **[SUPERVISOR]** or
> **[OWNER]** is executed live by a human/authorized operator. Agents may run the
> read-only inspection commands marked **[READ-ONLY]**.

---

## 1. Overview and architecture

The Nano holds a **non-exportable** PIV private key in slot **9a** (PIV Authentication).
step-ca issues it an X.509 **client certificate** via the ACME **`device-attest-01`**
challenge (`step` attestation format) against the hand-coded `client` provisioner
(`nix-config/modules/identity/identity-step-ca/identity-step-ca.nix`). The certificate:

- **CN = the YubiKey serial** (`34699974`). The CA verifies the attested hardware serial
  equals the ACME order identifier (`repos/step-ca/acme/challenge.go:903`), so only this
  physical token can ever obtain a cert for `34699974`.
- **OU = the owning kanidm user** (`jacob`), stamped server-side from the provisioner
  template's fail-closed `devices` map lookup. An unregistered serial makes the template
  `fail` at render time — a second allowlist on top of the CA x509 name policy.
- **EKU = clientAuth only**, keyUsage = digitalSignature.

Renewal is a long-running `step ca renew --daemon` that authenticates by **mTLS using the
cert being renewed** (no provisioner credentials after issuance) and re-signs each renewal
with the PIV slot key via `step-kms-plugin`. After every successful renewal an `--exec`
callback re-imports the fresh leaf into slot 9a so PKCS#11/OS consumers always present the
current certificate.

```
Nano PIV slot 9a (key never leaves)
   │  ykman list --serials  → readiness gate (34699974 present?)
   │  step-kms-plugin sign  → pin-source=/run/secrets/yk_client_pin
   ▼
step ca renew yk-34699974.crt 'yubikey:slot-id=9a?serial=34699974&pin-source=…' --daemon
   │  mTLS (cert being renewed) ── renews at 2/3 validity, retries 1m on failure
   ▼
--exec yubikey-client-cert-import  → ykman piv certificates import -v 9a  (re-import leaf)
```

Nix surface (committed, disabled until §8):

| Artifact                                                    | Purpose                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `modules/identity/identity-yubikey-client-cert/lib.nix`     | shared options schema + the three generated wrappers (import/renew/bootstrap)        |
| `…/nixos.nix` → `flake.modules.nixos.yubikey-client-cert`   | systemd `yubikey-client-cert.service` + sops PIN + tmpfiles stateDir                 |
| `…/darwin.nix` → `flake.modules.darwin.yubikey-client-cert` | launchd `yubikey-client-cert` daemon (KeepAlive + ThrottleInterval)                  |
| `…/shellcheck.nix`                                          | harvests the wrappers into `flake.lintedShellScripts` (ShellCheck gate)              |
| `…/secretspec.toml`                                         | declares `yk_client_pin` (runtime) + `yk_client_puk` / `yk_client_mgmt_key` (enroll) |
| `system-configs/nixos/system.nix`                           | instance: `serial = "34699974"`, `enable = false` (flip in §8)                       |
| `identity-step-ca.nix` `devicesMap`                         | `"34699974" = "jacob"` (added); `"27193970"` comment-marked for removal (§10)        |
| `constants.nix` `x509PermittedCommonNames`                  | `"34699974"` added; `"27193970"` kept until MBP cutover (§10)                        |

Key-absence design: the renew wrapper polls `ykman list --serials` (plus the cert file and
PIN secret) every 60s and only `exec`s `step` once the expected token is present — so an
unplugged token never crash-loops the unit or spams notifications. Once `step` runs, its
daemon absorbs renewal failures in-process (1-minute retry, `repos/step-cli/command/ca/
renew.go:549-556`) without exiting. No udev rule is used (see `nixos.nix` header comment
for the rationale).

---

## 2. Prerequisites, safety, and command legend

**Prerequisites**

- Nano (34699974) plugged into the workstation; `ykman list` shows exactly it. **[READ-ONLY]**
- `yubikey-manager`, `step-cli`, `step-kms-plugin` available. On the workstation enter a
  devshell (`nix develop`) or `nix shell nixpkgs#yubikey-manager nixpkgs#step-cli
  nixpkgs#step-kms-plugin`. `step-kms-plugin` is REQUIRED by step-cli for every `yubikey:`
  URI op (`repos/step-cli/internal/plugin/plugin.go:20`, resolved via PATH).
- `pcscd` running (workstation has `system-security-smartcard` → `services.pcscd.enable`).
- The CA side (devices map + name policy) deployed to **cicero** — done in §8.
- A password manager / 1Password to record generated secrets before they go into sops.

**Safety**

- The Nano **FIDO2 PIN value is UNKNOWN** (8 attempts left). **NEVER guess it** — a FIDO2
  lockout wipes resident credentials. This runbook touches **PIV only**; FIDO2 is out of
  scope and untouched.
- The full PIV reset (§4) **destroys** the existing slot-9C personal-PKI keypair
  (`CN=PLATO SPLUNK Yk1`, serial 5152). The owner **confirmed that PKI is dead** and
  **approved the reset**. Record it in §3 first.
- PIN retry counters: the PIV PIN is currently **locked (0/3)**. Do not attempt PIV PIN
  entry until after the reset (§4) restores the default and §5 sets a fresh one.

**Legend** — every command is tagged:

- **[READ-ONLY]** safe for anyone (incl. agents); changes nothing.
- **[SUPERVISOR]** live hardware/secret mutation — supervisor or owner, physical presence.
- **[OWNER]** deploy/push — owner only (`git push`, `remote-build-*`, `nixos-rebuild switch`).

---

## 3. Pre-reset inspection — record what is on the token **[READ-ONLY]**

Capture the current state BEFORE anything is wiped. Save the output to the enrollment log.

```sh
ykman list                                   # expect: YubiKey 5C Nano (5.7.4) … Serial: 34699974
ykman info                                   # firmware/applications
ykman piv info                               # PIV slots, PIN/PUK retries, mgmt-key algorithm
```

Expected as of 2026-12-06 (re-record at enrollment — values must match or STOP and
re-assess):

```
PIV version:              5.7.4
PIN tries remaining:      0/3          ← PIN locked
PUK tries remaining:      3/3
Management key algorithm: AES192
WARNING: Using default PUK!
WARNING: Using default Management key!
Slot 9C (SIGNATURE):
  Private/Public key type: RSA2048
  Subject DN:  CN=PLATO SPLUNK Yk1,O=Alford,C=US
  Issuer DN:   O=Alford,C=US,CN=PLATO SPLUNK Root
  Serial:      5152 (0x1420)
  Fingerprint: 185d7cc14b11631aaaf7493a201a1a73f3decba5e8854654a077c7ddf12c6ae1
  Not before:  2025-07-09   Not after: 2035-07-07
Slot 9A: empty
```

Optional — export the doomed 9C cert for the archive (owner-approved PKI is dead, but a
copy costs nothing): **[READ-ONLY]**

```sh
ykman piv certificates export 9c /tmp/nano-34699974-slot9c-OLD.crt   # informational only
```

---

## 4. Full PIV reset **[SUPERVISOR]**

`ykman piv reset` restores PIV to factory defaults (PIN `123456`, PUK `357098`, default
management key, all slots wiped) and **requires both the PIN and PUK retry counters to be
exhausted**. The PIV PIN is already locked (0/3), so only the **PUK** must be blocked.

1. Exhaust the PUK with **3 failed unblock attempts** (each wrong PUK decrements the PUK
   counter; the new-PIN value is irrelevant because the attempt fails):

   ```sh
   ykman piv access unblock-pin --puk 00000000 --new-pin 12345678   # PUK 3→2
   ykman piv access unblock-pin --puk 00000000 --new-pin 12345678   # PUK 2→1
   ykman piv access unblock-pin --puk 00000000 --new-pin 12345678   # PUK 1→0 (blocked)
   ```

2. Confirm both counters are 0: **[READ-ONLY]**

   ```sh
   ykman piv info        # PIN tries remaining: 0/3 ; PUK tries remaining: 0/3
   ```

3. **Re-insert (power-cycle) the Nano** — the firmware only permits reset immediately after
   both counters are blocked and the card is re-powered.

4. Reset:

   ```sh
   ykman piv reset            # prompts to confirm; or `ykman piv reset -f`
   ```

5. Verify factory state: **[READ-ONLY]**

   ```sh
   ykman piv info
   # PIN tries remaining: 3/3 ; PUK tries remaining: 3/3 ; "Using default Management key!"
   # Slot 9C / 9A: empty
   ```

If `ykman piv reset` refuses ("PIN and PUK must be blocked"), re-check step 2 and re-insert
the key; the block state is per-power-cycle on some firmware.

---

## 5. Fresh management key / PIN / PUK **[SUPERVISOR]**

After reset the card is at well-known factory defaults — set fresh random values
immediately. Generate them with a CSPRNG, **record each in the password manager**, then
apply. Numeric PIN/PUK are recommended for cross-platform PIV compatibility.

```sh
# Generate (record these values — they go to sops in §7):
openssl rand -hex 24                     # → NEW_MGMT_KEY : 48 hex chars = 24-byte AES192 key
openssl rand -hex 16 | tr -dc '0-9' | head -c 8   # → NEW_PIN : 8 numeric digits
openssl rand -hex 16 | tr -dc '0-9' | head -c 8   # → NEW_PUK : 8 numeric digits
```

> AES256 alternative: firmware 5.7.4 supports a 32-byte management key — generate with
> `openssl rand -hex 32` and add `--algorithm AES256` below. AES192 (`-hex 24`) is the
> safe, tooling-compatible default and matches the factory algorithm.

**Order matters.** Two ykman behaviors drive the sequence:

- `ykman piv access set-retries` **resets the PIN and PUK to their factory defaults**
  (`set-retries --help`), so it MUST run before you set a new PIN/PUK (or be skipped).
- `change-management-key --protect` stores the management key in slot 9b **wrapped with the
  current PIN**, so it MUST run after the final PIN is set, using that PIN — otherwise the
  stored key can't be unlocked by the PIN the service will present.

So: retries → PIN → PUK → management key. The factory-default management key
(`010203040506070801020304050607080102030405060708`) is a public PIV constant used to
authorize the admin ops below; after reset it is the card's current management key.

```sh
DEFMGMT=010203040506070801020304050607080102030405060708   # factory default (public constant)

# 5a. (Optional) raise retry counters — MUST precede the PIN/PUK change because it
#     resets PIN/PUK to factory defaults (they are already default right after reset).
#     Admin op: authorize with the factory-default management key.
ykman piv access set-retries 8 8 -m "$DEFMGMT"

# 5b. PIN: factory 123456 → NEW_PIN   (PIN auth only; no management key needed)
ykman piv access change-pin --pin 123456 --new-pin <NEW_PIN>

# 5c. PUK: factory 357098 → NEW_PUK   (PUK auth only)
ykman piv access change-puk --puk 357098 --new-puk <NEW_PUK>

# 5d. Management key — set the chosen value AND store it PIN-protected (slot 9b),
#     wrapped with NEW_PIN. Authorize the change with the factory-default mgmt key (-m)
#     and supply NEW_PIN (-P) so --protect wraps it with the final PIN.
ykman piv access change-management-key \
  -m "$DEFMGMT" \
  --new-management-key <NEW_MGMT_KEY 48-hex> \
  --protect \
  -P <NEW_PIN>
```

> If a step prompts for a management key you didn't pass, supply `-m "$DEFMGMT"` (the card
> is still on the factory default until 5d). If `set-retries` is skipped, PIN/PUK retries
> stay at 3/3 — acceptable, just tighter for an unattended daemon.

Verify: **[READ-ONLY]** `ykman piv info` → PIN/PUK show the new retry counts (8/8 if 5a
ran), and the management key no longer warns "Using default". (Do NOT print the management
key or PIN.)

> Because the management key is `--protect`ed (slot 9b), the steady-state service never
> needs `NEW_MGMT_KEY` — every admin op (slot keygen §6, cert import, renewal) unlocks it
> with the PIN via `pin-source`. `NEW_MGMT_KEY` is archived in sops for recovery/re-keying.

---

## 6. Slot 9a keygen — touch policy never **[SUPERVISOR]**

Generate the PIV Authentication keypair that will back the client cert. **Touch policy
`never`** is mandatory so the unattended daemon can sign without a physical tap; the PIN
is supplied programmatically via `pin-source`.

```sh
# eccp256 (P-256 ECDSA) matches the CA's ECDSA chain. PIN policy `once` + touch `never`
# is the unattended-friendly combo; step-kms-plugin sends the PIN each op, so `once`
# verifies once per card session and never blocks the daemon. (ykman's enum choices are
# case-insensitive; lowercase matches `keys generate --help` exactly.)
ykman piv keys generate 9a /tmp/nano-9a-pubkey.pem \
  --algorithm eccp256 \
  --pin-policy once \
  --touch-policy never \
  -P <NEW_PIN>
```

- This succeeds because the management key is `--protect`ed (§5d): `-P <NEW_PIN>` unlocks
  it. If you did NOT use `--protect`, pass `-m <NEW_MGMT_KEY>` instead of `-P`.
- The public key file is informational (the CSR is produced by step-cli in §8). It can be
  discarded; the private key never leaves the token.
- Alternative generator: `step-kms-plugin create "yubikey:slot-id=9a?serial=34699974&
  pin-source=<pinfile>&management-key-source=<mgmtfile>"` (plan §2.2 step C). `ykman` is
  preferred here for explicit policy control.

Verify slot 9a now holds an ECCP256 key: **[READ-ONLY]** `ykman piv info`.

---

## 7. sops secret + secretspec provisioning **[SUPERVISOR]**

The module declares `yk_client_pin` from its own `secrets/<host>.yaml`
(`nixos.nix`), rendered to `/run/secrets/yk_client_pin` (the `pinFile` default). The
secretspec manifest (`modules/identity/identity-yubikey-client-cert/secretspec.toml`,
already wired into the root `nix-config/secretspec.toml` `extends`) declares all three
values so they are resolvable for enrollment/recovery. **Create and encrypt the file:**

1. Confirm the sops creation rule covers the path — root `.sops.yaml` matches
   `secrets/([^/]+/)?[^/]+\.yaml$` (age recipients for all hosts). No edit needed.

2. Create the plaintext, then encrypt in place with `sops` (recipients come from
   `.sops.yaml`):

   ```sh
   cd nix-config/modules/identity/identity-yubikey-client-cert
   mkdir -p secrets
   $EDITOR secrets/nixos.yaml        # then `sops secrets/nixos.yaml` to encrypt in place
   ```

   Keys (flat, lowercase — match secretspec verbatim; **QUOTE the value** — sops
   stores unquoted digits as `type:int` and sops-install-secrets rejects non-string
   values):

   ```yaml
   yk_client_pin: "<NEW_PIN from §5b>"
   ```

   > `yk_client_pin` is the ONLY value in this file and the only one rendered at
   > runtime (→ `/run/secrets/yk_client_pin`, consumed via `pin-source=`).
   > `yk_client_puk` / `yk_client_mgmt_key` are kept ONLY in the owner's password
   > manager (owner decision 2026-12-09) — recovery material, never needed at
   > runtime (the management key lives PIN-protected on-card, slot 9b), and
   > deliberately not declared in secretspec.

3. Verify resolution (no value printed): **[READ-ONLY-ish]**

   ```sh
   cd nix-config
   secretspec check --profile nixos --scope yubikey-client-cert
   ```

4. Stage + commit the encrypted file (agents may do this with `--no-verify`; **never**
   commit plaintext, **never** push):

   ```sh
   git add nix-config/modules/identity/identity-yubikey-client-cert/secrets/nixos.yaml
   git commit --no-verify -m "chore(secrets): provision yubikey-client-cert Nano PIV material (encrypted)"
   ```

> **Eval-time gate.** sops-nix validates the declared `sopsFile` exists at eval time. Until
> this file is committed, `enable = true` would break the host build — which is why the
> service ships disabled and is only flipped in §8, after the secret exists.

---

## 8. Deploy CA side, enable the service, issue the cert, verify **[OWNER + SUPERVISOR]**

The devices map + CN policy must be live on **cicero** before issuance (the fail-closed
template rejects an unregistered serial). Then flip the workstation's `enable`, run the
bootstrap (issuance), and confirm.

**8a. Deploy cicero (CA side)** **[OWNER]** — carries the `devicesMap` (`34699974 → jacob`)
and `x509PermittedCommonNames` (`34699974`) changes:

```sh
# From the repo, after this branch is landed on local main (supervisor lands; owner pushes):
remote-build-cicero                 # devshell: nixos-rebuild switch --flake .#cicero --target-host cicero
# Verify the provisioner + serial are live:
step ca provisioner list --ca-url https://ca.plato-splunk.media --root certs/alford-root.crt | jq '.[].name'  # "client" present
```

**8b. Flip `enable` on the workstation** — edit
`nix-config/system-configs/nixos/system.nix`:

```nix
services.yubikey-client-cert = {
  enable = true;               # was false
  serial = "34699974";
};
```

**8c. Rebuild + switch the workstation** **[OWNER]** — deploys `/run/secrets/yk_client_pin`,
puts `yubikey-client-cert-bootstrap` on PATH, and starts `yubikey-client-cert.service`
(which idles at its readiness gate: "certificate … missing (bootstrap not run yet?)"):

```sh
sudo nixos-rebuild switch --flake .#nixos
systemctl status yubikey-client-cert.service     # active, logging "bootstrap not run yet?"
```

**8d. Issue the cert via device-attest-01** **[SUPERVISOR]** — the bootstrap wrapper runs
`step ca certificate 34699974 … --provisioner client --attestation-uri
'yubikey:slot-id=9a?serial=34699974&pin-source=/run/secrets/yk_client_pin'`, which
generates the CSR from slot 9a, produces the PIV attestation, completes the ACME
device-attest-01 order, writes the chain to `certPath`, and imports the leaf into slot 9a:

```sh
sudo yubikey-client-cert-bootstrap
# → "requesting certificate for 34699974 via device-attest-01 (provisioner: client)"
# → "installed current leaf into PIV slot 9A"
# → certificate summary (CN=34699974, OU=jacob, EKU=clientAuth)
```

The subject MUST equal the serial (`34699974`) — the CA rejects any mismatch
(`challenge.go:903`). Attestation verifies against step-ca v0.29.0's **embedded** Yubico
roots, incl. "Yubico Attestation Root 1 (YubiKey 5.7.4+)" (`challenge.go:1395-1448`) — the
Nano's exact firmware, so **no `attestationRoots` config is needed**.

**8e. The service picks it up.** Within ≤60s the readiness gate sees `certPath` + the
token, `exec`s `step ca renew --daemon`, and logs "starting step ca renew daemon". Confirm:

```sh
journalctl -u yubikey-client-cert.service -n 20    # readiness passed; daemon started
```

---

## 9. Verify mTLS, and RADIUS EAP-TLS (future)

**9a. Inspect the issued cert** **[READ-ONLY]**:

```sh
CERT=/var/lib/yubikey-client-cert/yk-34699974.crt
step certificate inspect "$CERT"                   # CN=34699974, OU=jacob, EKU=clientAuth, validity
step certificate verify --roots certs/alford-root.crt "$CERT"
```

Expect: `CN=34699974`, `OU=jacob` (from the devices map), `ExtKeyUsage: ClientAuth`,
validity ≈ `notAfter` (720h default). If OU is missing or CN≠serial, the devices map /
provisioner template did not deploy — recheck §8a.

**9b. Prove mTLS end-to-end** — a successful renew IS an mTLS call (the daemon
authenticates with the cert being renewed). Force one: **[SUPERVISOR]**

```sh
sudo step ca renew /var/lib/yubikey-client-cert/yk-34699974.crt \
  'yubikey:slot-id=9a?serial=34699974&pin-source=/run/secrets/yk_client_pin' \
  --ca-url https://ca.plato-splunk.media --root certs/alford-root.crt --force
# success ⇒ mTLS client auth works; the --exec callback re-imported the new leaf into 9a
```

To exercise a real mTLS consumer, point an `openssl s_client`/`curl` at a Caddy vhost that
gates on `c.ca.rootCert` client auth (the cert's OU/CN is what app-layer `MTLSIdentity`
checks — plan §4.4). PKCS#11 consumers (Firefox/openssl engine) additionally need
`opensc` + `pkcs11-provider` (plan §2.5) — not installed by this module.

**9c. RADIUS EAP-TLS (future — NOT implemented here).** The same `devices` serial→user map
is the control point for EAP-TLS: certs carry `CN=<serial>` + `OU=<kanidm user>`, so
freeradius/kanidm can bind the hardware device to its owner for WiFi auth
(`docs/eap-tls-prerequisites.md`). When the `eap` provisioner template gains the same
OU/devices stamping (plan §4.2 / Phase 3), the Nano's cert is already shaped for it — no
re-enrollment needed. **This runbook stops at mTLS; RADIUS is a separate workstream.**

---

## 10. MBP launchd decommission + old-key (27193970) retirement **[OWNER + SUPERVISOR]**

The retired **YubiKey 5C NFC FIPS, serial 27193970** was the identity for the standalone
MBP `renew_yk_cert` launchd job (target file `/Users/jacob/.secret/yk1.crt`, PIN
`/Users/jacob/.secret/ykpin`). The MBP is **not nix-managed**, so its teardown is manual.

**10a. Stop + remove the MBP launchd job** (on the MBP):

```sh
launchctl list | grep -i yk                      # find the job label
# Unload it (adjust path to the actual plist):
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/<label>.plist   # or: launchctl unload <plist>
rm -f ~/Library/LaunchAgents/<label>.plist
```

Remove the script + local cert/PIN material once the job is confirmed stopped:

```sh
rm -f /path/to/renew_yk_cert                     # the standalone script (was ~/renew_yk_cert)
rm -f /Users/jacob/.secret/yk1.crt /Users/jacob/.secret/ykpin
rm -f ~/Library/Logs/ykrenew.log ~/Library/Logs/ykrenew.pid
```

**10b. Retire / wipe the old FIPS key (27193970)** **[SUPERVISOR]** — if the token is still
available and you want it cryptographically erased: plug it in and repeat §4 (block PIN +
PUK, `ykman piv reset`) to wipe its PIV slots. Otherwise physically retire/destroy it. It
must never be re-enrolled: the devices map has no `27193970` entry (fail-closed rejects it).

**10c. Remove the old serial from the CA name policy (cutover)** **[OWNER]** — once the MBP
job is gone and 27193970 is wiped/destroyed, delete the now-dead allowlist entries and
redeploy cicero:

- `nix-config/constants.nix` → remove `"27193970"` from `x509PermittedCommonNames`.
- `nix-config/modules/identity/identity-step-ca/identity-step-ca.nix` → delete the
  commented `"27193970"` line in `devicesMap`.

Both are currently **comment-marked, not removed**, so the CA still name-allows the serial
until cutover but the fail-closed template already blocks issuance for it. Commit +
`remote-build-cicero`.

---

## Appendix A — troubleshooting

| Symptom                                                        | Cause / fix                                                                                                                                                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Service logs "PIN file … missing" forever                      | §7 secret not provisioned or `enable` not flipped (§8b/c). Check `/run/secrets/yk_client_pin` exists, mode 0400.                                                                                                                                 |
| Service logs "certificate … missing" forever                   | Bootstrap (§8d) not run, or cicero CA side (§8a) not deployed. Run `sudo yubikey-client-cert-bootstrap`; check its output.                                                                                                                       |
| Bootstrap: "permanent identifier does not match"               | subject ≠ attested serial. `certPath`/subject must be exactly `34699974`; re-run §8d.                                                                                                                                                            |
| Bootstrap: "unknown device serial"                             | devices map not deployed to cicero, or serial missing. Redeploy §8a; confirm `step ca provisioner list` shows `client` with the new template.                                                                                                    |
| Bootstrap: `index of untyped nil` at `<index .User.devices …>` | Template referenced `.User.devices`; provisioner `templateData` lands at the template-data TOP LEVEL (`.devices`) — `.User` only carries request-level `--set` data (step-ca options.go:150). Fixed in the template 2026-12-09; redeploy cicero. |
| Bootstrap: attestation verify failure                          | Wrong firmware root / clock skew. fw 5.7.4 needs "Yubico Attestation Root 1" (embedded in step-ca v0.29.0). Confirm cicero runs v0.29.0.                                                                                                         |
| Daemon not renewing after unplug→replug                        | Expected: daemon retries every 1m (`renew.go:549`). If it exited, `systemctl restart yubikey-client-cert` (Restart=on-failure also covers it).                                                                                                   |
| `ykman piv reset` refuses                                      | PIN or PUK not fully blocked, or card not power-cycled after blocking. Re-run §4 steps 1-3.                                                                                                                                                      |

## Appendix B — re-enrollment (cert expired / new token)

Renewal needs the token present during the final third of validity (≈10 days at 720h). If
it lapses, the cert expires and renewal-after-expiry is off by default — re-enroll:
`sudo rm /var/lib/yubikey-client-cert/yk-<serial>.crt`, then re-run §8d (bootstrap). For a
brand-new token, also register its serial in `devicesMap` + `x509PermittedCommonNames` and
redeploy cicero (§8a) before bootstrapping.
