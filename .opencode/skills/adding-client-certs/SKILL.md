---
name: adding-client-certs
description: End-to-end workflow for adding a new step-ca client-certificate use — hand-coded JWK/ACME provisioner with optional (audit-only) extension and serial→user template mapping, sops secrets, issuance, renewal wiring. Covers both the YubiKey-attested model (device-attest-01, key in PIV slot) and the portable per-use model (software key, plaintext-PEM key inside a sops blob). Use when adding client certs for mTLS, a new `client-<use>` provisioner, enrolling a YubiKey or Apple device serial identity, or wiring cert renewal/publishing.
---

# Skill: Adding Client Certs

Companion to `docs/step-client-certs-plan.md` (read its §4 for the authorization model).
Provisioners in this repo are **always hand-coded** in
`nix-config/modules/identity/identity-step-ca/identity-step-ca.nix` — never created dynamically via the step-ca admin
API. This skill is the checklist that compensates.

Two models:

- **Model A — YubiKey-attested**: key generated in a PIV slot, cert issued via ACME
  `device-attest-01` (`step` attestation format), CN = YubiKey serial. Key never leaves the
  token; only the workstation can use it. Renewal: `step ca renew <crt> 'yubikey:...' --daemon`.
- **Model B — portable per-use**: software key + dedicated `client-<use>` JWK provisioner.
  `.p12` bundle encrypted at rest; publishable anywhere (e.g. → `/home/jacob/cloud/certs/<use>/`
  for iOS). Renewal: `step ca renew --daemon --exec <publish>`.

Both models stamp identity fields **server-side via the provisioner template**: an **optional
custom extension** (audit metadata only — nothing in this repo reads it, and Caddy's
`client_auth` inspects no extensions), **OU = owning kanidm user**, and `clientAuth`-only EKU.
Serial-based identities (YubiKey/Apple) additionally pass through a **`devices` serial→user
map** in `templateData` that fails closed on unknown serials.

> Status note: until the `step-client-cert` NixOS module and `yubikey-client-cert` HM module
> land (plan §6), issuance/renewal below are manual commands; the provisioner/secret/template
> steps apply either way.

## Decide first

| Question     | Options                                                                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model        | A (YubiKey PIV, workstation-only) / B (portable, exportable key)                                                                                         |
| Use name     | kebab-case, e.g. `mobile`, `docs`, `jacob-workstation`                                                                                                   |
| Subject (CN) | B: `<use>@plato-splunk.media` (passes existing policy). A: YubiKey serial (must be allowlisted, step 2c)                                                 |
| Owner        | kanidm username (→ OU)                                                                                                                                   |
| Durations    | provisioner `claims`: default/max `TLSCertDuration` (B: ~720h balances iOS re-import cadence; A: ≤729h, weighed against how often the key is plugged in) |
| Output       | B only: publish path (NAS?) + bundle format (`.p12`, `--legacy`?)                                                                                        |

## Step 1 — Generate identity material (one-time, local)

```sh
# Provisioner UUID (only needed if you keep the audit extension in 2a):
uuidgen | tr 'A-Z' 'a-z'          # → e.g. 6f9d0e62-4f2b-4a1c-9d3e-8b7c6a5d4e3f

# Namespace OID for the optional audit extension (once for the whole homelab, lives in
# constants.nix as ca.clientCertIdOid — skip if already defined, or skip the extension
# entirely: nothing reads it yet, see 2a):
#   OID = 2.25.<SMALL integer>   (ISO UUID-derived arc, no PEN needed)
# ⚠ Do NOT use a UUID's decimal value. A UUID is 128 bits ⇒ a 38-digit decimal, and the
# arc parser is `strconv.Atoi` into []int (repos/crypto/x509util/marshal_utils.go:235-251),
# so the arc overflows int64 (19 digits) and the provisioner fails at ISSUE time with an
# opaque "… is not an ASN1 object identifier". Go's stdlib OID decoder additionally rejects
# arcs needing >5 base-128 groups, i.e. ≥2^35 (encoding/asn1/asn1.go:301-310).
# An 8-digit random arc is safely inside both limits.
perl -e 'printf "2.25.%d\n", int(rand(90000000)) + 10000000'   # → e.g. 2.25.84710396
# (python3 is NOT installed on this host; perl is. Verified 2026-12-22 on the workstation.)
# → ca.clientCertIdOid = "2.25.<that integer>";
```

Model B only — provisioner JWK keypair (private key gets password-encrypted; both the password
and the key file go to sops in step 3):

```sh
step crypto jwk create client-<use>-pub.json client-<use>-priv.json \
  --kty EC --crv P-256 --use sig --password-file <(echo '<new-provisioner-password>')
# flags verified in repos/step-cli/command/crypto/jwk/create.go — check --help if unsure
```

## Step 2 — Hand-code the provisioner

### 2a. Standard x509 template (shared shape)

> **The `extensions` stanza is OPTIONAL AUDIT METADATA — it enforces nothing.** No code in
> `nix-config/` or `packages/` reads `certIdOid`/`clientCertIdOid`, and Caddy's `client_auth`
> verifies chain-to-root only (`homelab-catalog/lib.nix:62-80` emits no `leaf`/extension
> directive). Omitting the stanza entirely is a legitimate (and recommended) choice; keep it
> only if you want a future machine-matchable field. If you keep it, use a SMALL arc per step
> 1 — a UUID decimal is rejected at issue time.

> **Template-data gotcha (bit us live 2026-12-09):** provisioner `templateData`
> is `json.Unmarshal`'d onto the template data map **TOP LEVEL**
> (step-ca `authority/provisioner/options.go:150-155`) — reference it as
> `.owner` / `.devices` / `.uuid`, **NOT** `.User.owner`. `.User` only ever
> holds request-level data from `step ca certificate --set …`
> (`x509util.TemplateData.SetUserData`, `UserKey = "User"`); with no `--set`
> flags it is absent and `.User.x` renders `index of untyped nil`. (The SSH
> side behaves analogously: top-level, PascalCase — `ssh_options.go`.)

```json
{
  "subject": {
    "commonName": {{ toJson .Subject.CommonName }},
    "organizationalUnit": {{ toJson .owner }}
  },
  "sans": {{ toJson .SANs }},
  "keyUsage": ["digitalSignature"],
  "extKeyUsage": ["clientAuth"],
  "extensions": [
    {
      "id": {{ toJson .certIdOid }},
      "critical": false,
      "value": {{ toJson (.uuid | b64enc) }}
    }
  ]
}
```

- `.User` = the provisioner's `templateData` (`repos/crypto/x509util/templates.go:15`;
  `repos/step-ca/authority/provisioners.go:497`).
- `extensions[].value` is JSON `[]byte` ⇒ **base64 string**
  (`repos/crypto/x509util/extensions.go:253-258`); use sprig's `b64enc` (available in the
  template func map via `sprig.TxtFuncMap()`, `repos/crypto/internal/templates/funcmap.go:46`).
  Note `builtins.base64Encode` **does not exist** in Nix 2.34.9 — don't try it.
- For **serial-based identities** (Model A / Apple `eap`), replace the `organizationalUnit`
  line with a fail-closed map lookup:

```json
"organizationalUnit": {{ $cn := .Insecure.CR.Subject.CommonName }}{{ $u := index .devices $cn }}{{ if not $u }}{{ fail (printf "unknown device serial %q" $cn) }}{{ end }}{{ toJson $u }}
```

(ACME device-attest templates read the CSR via `.Insecure.CR`; keep the existing `eap`
template's DN-SAN line if editing that provisioner.)

### 2b. Model B: JWK provisioner block in `identity/identity-step-ca/identity-step-ca.nix`

Follow the existing host-JWK pattern (`identity-step-ca.nix:426-488`; `provisioners` list opens
`:177`, `backdate` at `:491`):

```nix
{
  type = "JWK";
  name = "client-<use>.${c.baseDomain}";
  key = { "use" = "sig"; "kty" = "EC"; "kid" = "<from pub.json>"; "crv" = "P-256"; "alg" = "ES256";
          "x" = "<from pub.json>"; "y" = "<from pub.json>"; };
  claims = {
    "defaultTLSCertDuration" = "720h";
    "maxTLSCertDuration" = "720h";
    # Do NOT add allowRenewalAfterExpiry — always false in this repo. See below.
  };
  options.x509 = {
    template = ''<2a JSON>'';
    templateData = {
      # uuid / certIdOid only if the 2a extension stanza is kept:
      uuid = "<provisioner uuid>";
      certIdOid = c.ca.clientCertIdOid;
      owner = "<kanidm-user>";
    };
  };
}
```

(`options.x509.{template,templateFile,templateData}` shape:
`repos/step-ca/authority/provisioner/options.go:80-87`.)

**`allowRenewalAfterExpiry` — ALWAYS `false` in this repo (owner policy 2026-12-22).** Do not set
it. The default is `false` (`repos/step-ca/authority/config/config.go:33-35`), and when false
`DefaultAuthorizeRenew` returns **401 for an expired cert**
(`repos/step-ca/authority/provisioner/controller.go:168-184`; both verified against `repos/step-ca`
v0.29.0).

Why it stays off: this stack has **no revocation path**. OCSP is hard to implement and thinly
supported, and Caddy's `client_auth` block fetches no CRL (`homelab-catalog/lib.nix:62-80`), so
**expiry is the only kill switch for a leaked client cert**. Enabling renewal-after-expiry removes
it: anyone holding a leaked _expired_ cert could renew indefinitely and the credential would never
die. Trading away the last revocation mechanism for renewal convenience is not on the table here.

The mitigation for an expired cert is therefore **per-device**, and choosing one is part of
designing any new client-cert use:

| Host          | Expiry mitigation                                                                                                                                                                                                                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `augustus`    | Not needed — Loki is local, so its collector pushes over loopback with no client cert at all.                                                                                                                                                                                                                                            |
| `cicero`      | Easy — step-ca runs on cicero itself; ACME renews locally from `security.acme.certs.<domain>.directory`.                                                                                                                                                                                                                                 |
| `aedilis`     | Already covered — ACME-derived cert (`system-configs/aedilis/technitium.nix:19`).                                                                                                                                                                                                                                                        |
| `nixos`       | ACME is declined on the workstation (importing it sets `security.acme.acceptTerms`). Use a software key renewed by `step ca renew --daemon` — the same mechanism the YubiKey module runs. The YubiKey-attested cert is **not** usable by Alloy: its key is non-exportable in PIV slot 9a and Alloy's `tls_config` takes file paths only. |
| `praeconinus` | Awkward — deliberately skipped for now.                                                                                                                                                                                                                                                                                                  |

Prefer an automatic renewal daemon over lengthening validity. A short cert with reliable renewal
bounds the leak window _and_ avoids the expiry cliff; a long cert only solves the second. Where
renewal is automatic, trigger it earlier than the default 2/3-of-life window so a host that sleeps
or travels still renews in time.

### 2c. Model A: ACME provisioner + serial allowlist

- Either reuse `eap` or add a dedicated `yk-client` ACME provisioner (plan §8 Open #2):
  `challenges = [ "device-attest-01" ]`, `attestationFormats = [ "step" ]` (add `"apple"` only
  for the shared `eap` one), claims ≤ 729h, template from 2a with the devices-map variant.
- Add the YubiKey serial to **both**:
  - `x509PermittedCommonNames` in `nix-config/constants.nix` (name policy), and
  - the shared `devices` map (`constants.nix`) consumed by the template (fail-closed gate).
- Apple device serials belong in the same `devices` map.

### 2d. OID constant

Only if you kept the 2a extension: `ca.clientCertIdOid = "2.25.<small integer>";` in the `ca`
attrset of `nix-config/service-registry.nix`/`constants.nix` (wherever `ca.*` constants live).
A UUID-derived decimal does **not** work — see step 1.

## Step 3 — sops secrets (consuming module's `secrets/<host>.yaml`)

| Secret                   | Contents                                            | Used by                                |
| ------------------------ | --------------------------------------------------- | -------------------------------------- |
| `client_<use>_jwk`       | provisioner private JWK JSON (from step 1)          | `step ca token --key`                  |
| `client_<use>_prov_pw`   | provisioner password (decrypts the JWK)             | `step ca token --password-file`        |
| `client_<use>_p12_pw`    | `.p12` bundle passphrase (typed into iOS on import) | `step certificate p12 --password-file` |
| `yk_client_pin` (A)      | PIV PIN                                             | `pin-source=` in yubikey URIs          |
| `yk_client_mgmt_key` (A) | PIV management key (enrollment only)                | `management-key-source=`               |

> ⚠ **The issued key is PLAINTEXT PEM (mode 0600), not an encrypted key.** `step ca certificate`
> passes no password to `pemutil.Serialize` (`repos/step-cli/command/ca/certificate.go:299`), and
> `pemutil`'s encrypt path only uses explicitly-passed options — it deliberately does not fall back
> to the global prompter (`repos/crypto/pemutil/pem.go:99-112`). So the sops blob below holds a
> **bare private key**; its only protection is the sops envelope and the file mode. There is no
> `key_pw` secret to add — nothing would read it. (Verified against `repos/step-cli` v0.30.2 and
> `repos/crypto` v0.77.1, the pins in AGENTS.md. Contrast the _provisioner_ JWK, which
> `step crypto jwk create` does encrypt by default —
> `repos/step-cli/command/crypto/jwk/create.go:50-52`.)

Declare in the consuming module with a module-local `sopsFile`: service modules keep the
encrypted value in their own `secrets/` dir
(`sops.secrets.<name>.sopsFile = ./secrets + "/${config.networking.hostName}.yaml"`),
host-specific ones live under `system-configs/<host>/secrets/` in the `host-<host>-*`
modules, and HM/user-service secrets (→ `/run/user/1000/secrets/<name>`) in the consuming
HM module (e.g. the opencode providers). Encrypt with
`sops <module-dir>/secrets/<host>.yaml`
(recipients in `.sops.yaml`; create the file first — every declared `sopsFile` must exist at eval
time, sops-nix validates it with `builtins.pathExists`). **All passphrases live in
sops** so they can be pulled up for iOS imports.

## Step 4 — Deploy + verify the CA side

```sh
git add <new/changed .nix files>            # flake evaluates the git tree!
nix build .#checks.x86_64-linux.shellcheck
nixos-rebuild build --flake .#cicero        # then deploy cicero per your usual flow
step ca provisioner list --ca-url https://ca.plato-splunk.media \
  --root certs/alford-root.crt | jq '.[].name'   # expect client-<use>… / yk-client
```

**Template sandbox (recommended before touching cicero):** spin a throwaway CA
(`step ca init` with software keys in a temp STEPPATH), copy the provisioner block into its
`ca.json`, issue a test cert, and `step certificate inspect` it — confirms OU stamps,
`clientAuth` is the only EKU, unknown serials fail closed, and (only if kept) the extension renders.

## Step 5 — Issue

### Model B (portable)

```sh
tok=$(step ca token "<use>@plato-splunk.media" \
  --provisioner "client-<use>.plato-splunk.media" \
  --key <(sops exec-file ... ) \            # provisioner private JWK (sops)
  --password-file <prov-pw-file> \
  --ca-url https://ca.plato-splunk.media --root certs/alford-root.crt)
step ca certificate "<use>@plato-splunk.media" cert.crt key.pem \
  --token "$tok"                            # key.pem is PLAINTEXT PEM, mode 0600
```

> ⚠ **`--password-file` on `step ca certificate` is NOT a key passphrase.** The command
> serializes the key with no password at all (`certificate.go:299`); the flag is only consulted
> when the command must mint its own token, where it decrypts the **provisioner JWK**
> (`repos/step-cli/utils/cautils/token_generator.go:347-358`). Passing it here buys no key
> encryption — omit it on the `certificate` call and treat `key.pem` as a plaintext secret
> (step 3). To encrypt at rest, wrap the PEM in sops or `step certificate p12`. (Verified
> against `repos/step-cli` v0.30.2; see step 3 for the encryption proof.)

(Token flow mirrors `homelab/homelab-ssh-cert-renewer.nix:55-105`.)

### Model A (YubiKey; key plugged in)

```sh
ykman list                                   # serial; ykman info → firmware 5.x
# one-time slot key generation (management key + PIN; confirm syntax: step-kms-plugin create --help):
step-kms-plugin create "yubikey:slot-id=9a?serial=<serial>&pin-source=$PIN&management-key-source=$MGMT"
step ca certificate <serial> yk-<serial>.crt \
  --attestation-uri "yubikey:slot-id=9a?serial=<serial>&pin-source=$PIN" \
  --acme https://ca.plato-splunk.media/acme/<yk-client|eap>/directory \
  --root certs/alford-root.crt --not-after 720h
```

(Subject **must** equal the YubiKey serial — CA checks attested serial == order identifier,
`repos/step-ca/acme/challenge.go:903`. Requires `step-kms-plugin` in PATH.)

### Verify the cert

```sh
step certificate inspect cert.crt     # CN, OU=<kanidm user>, EKU=clientAuth, validity
openssl x509 -in cert.crt -noout -text | grep -A1 '2\.25\.'   # only if 2a ext kept
step certificate verify --roots certs/alford-root.crt cert.crt
```

## Step 6 — Renewal (+ publishing)

- **Implemented modules (once landed):** add a `services.step-client-cert.<use>` instance
  (Model B) or the `yubikey-client-cert` HM config (Model A) — see plan §2.4/§3.4.
- **Manual equivalent:**
  ```sh
  # Model B (+ optional publish hook): key is plaintext ⇒ no --password-file
  step ca renew cert.crt key.pem --daemon \
    --exec "<publish.sh>" --ca-url https://ca.plato-splunk.media --root <root>
  # Model A:
  step ca renew yk-<serial>.crt "yubikey:slot-id=9a?serial=<serial>&pin-source=$PIN" \
    --daemon --ca-url https://ca.plato-splunk.media --root <root>
  ```
  The daemon renews at 2/3 of validity by default and **retries every minute on failure**
  (YubiKey unplugged / NAS down / CA unreachable) without exiting
  (`repos/step-cli/command/ca/renew.go:549-556`). Renewal of an **expired** cert returns 401 —
  `allowRenewalAfterExpiry` is never set in this repo (2b), so a host that stayed off past expiry
  needs a manual re-issue. That is the intended consequence of expiry being the only revocation
  path; budget for it rather than weakening the claim.
- **Model B publish** (`.p12` → NAS): `step certificate p12 bundle.p12 cert.crt key.pem
  --ca <root> --password-file <p12-pw> [--legacy]`, atomic `mv` into
  `/home/jacob/cloud/certs/<use>/`; retry loop for the CIFS automount.

## Checklist (condensed)

- [ ] Model + use name + owner + durations decided, **and the per-device expiry mitigation
      chosen** (2b table — there is no revocation path, so expiry is the kill switch)
- [ ] Provisioner UUID + namespace OID generated (**only** if keeping the optional audit
      extension; small integer arc, never a UUID decimal — step 1)
- [ ] (B) JWK keypair created; pub fields copied into provisioner block
- [ ] Provisioner hand-coded in `identity/identity-step-ca/identity-step-ca.nix` with template
      (optional ext + OU/owner, devices-map variant for serial identities) + claims (**never**
      `allowRenewalAfterExpiry` — 2b)
- [ ] (A/serial) serial added to `x509PermittedCommonNames` + `devices` map
- [ ] sops secrets added + declared on consuming host(s) — issued key is **plaintext** PEM in
      the sops blob, so the envelope is its only at-rest protection
- [ ] `git add` → shellcheck → `nixos-rebuild build .#cicero` → deploy → `step ca provisioner list`
- [ ] Template sandbox render verified (inspect: OU, clientAuth, fail-closed; ext only if kept)
- [ ] Cert issued + inspected (Model A: enrollment runbook; Model B: token flow)
- [ ] Renewal wired (module instance or daemon unit) + publish path tested (B)
- [ ] iOS import tested if the bundle targets devices (settle `--legacy`)
- [ ] `docs/step-client-certs-plan.md` status/decisions updated if anything deviated

## References

- Plan + authorization model: `docs/step-client-certs-plan.md` (§2 Model A, §3 Model B, §4 lockdown)
- CA config: `nix-config/modules/identity/identity-step-ca/identity-step-ca.nix` (provisioners
  `:177-489`, policy `:127-176`)
- Token-flow precedent: `nix-config/modules/homelab/homelab-ssh-cert-renewer.nix:55-105`
- Source of truth (vendored, pinned to deployed versions): `repos/step-ca/` (v0.29.0),
  `repos/step-cli/` (v0.30.2), `repos/crypto/` (v0.77.1) — prefer these over web docs
- EAP-TLS/Apple serial precedent: `docs/eap-tls-prerequisites.md`,
  `packages/homelab-services-node/src/layers/acme-config-service.ts`
