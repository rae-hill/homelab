# Morph Fleet Deployment + Browserless step-ca SSH Certificates — Design & Research

> Status: **IMPLEMENTED (code-only thread, 2026-12-06) — NOT yet deployed.** Live
> provisioning steps (Kanidm client secret, deploys, first issuance) live in
> `docs/deploy-runbook.md`. Authorization model for who may deploy:
> `.opencode/skills/deploying-hosts/SKILL.md`.
>
> Goal: the owner AND the Controller agent (top-level T3 thread; never workers) can deploy any
> host from the workstation **without the interactive browser OIDC login** that
> `step ssh proxycommand --provisioner kanidm` requires today.

## 1. Problem

Today every SSH connection to the `*.plato-splunk.media` servers goes through
`step ssh proxycommand` (home-configs/jacob-nixos.nix), which performs a full
OIDC **authorization-code** login in a browser to mint a short-lived SSH user
certificate per connection. That fails headless: agents have no browser, and
the owner-away-from-desk case blocks deploys. The `*.neko-bicolor.ts.net`
entries still point at **retired** YubiKey key files
(`docs/nano-yubikey-ssh-enrollment.md` §10) — fixed in this thread.

Solution (owner direction, verified below): keep step-ca SSH certs, but mint
them **browserlessly** via an OIDC **client-credentials** grant against a
dedicated Kanidm M2M client, with the client secret isolated in a
socket-activated token broker on the workstation, and drive fleet deploys with
**morph** behind a unified `deploy <host>` devshell command.

## 2. Key strategy — (a) certify the nano sk pubkey ✅

The owner's preferred option (a) — certify the existing YubiKey 5C Nano
`sk-ssh-ed25519@openssh.com` key — is fully supported end to end:

| Layer                                          | Evidence (vendored, pinned tags)                                                                                                                                                                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| step-cli parses sk `.pub` files like any other | `repos/step-cli/command/ssh/certificate.go:318-334` — `--sign` mode reads the pubkey file via `ssh.ParseAuthorizedKey` (x/crypto/ssh supports `sk-ssh-ed25519@openssh.com`)                                                                                                                 |
| step-ca accepts sk pubkeys for signing         | `repos/step-ca/authority/provisioner/sign_ssh_options.go:359-383` — `sshDefaultPublicKeyValidator` rejects only DSA and RSA < 2048; **all other key types (incl. sk) pass** via the `default:` branch                                                                                       |
| cert signing handles the sk cert algorithm     | `repos/crypto/sshutil/certificate.go:84-129` — signs `cert.Marshal()`; x/crypto/ssh derives `sk-ssh-ed25519-cert-v01@openssh.com` from the key type. `repos/crypto/sshutil/sshutil.go:40-80` (`cryptoSKPublicKey`) shows explicit sk-key support in go.step.sm/crypto                       |
| runtime signing works headless                 | key is `no-touch-required` + `verify-required` (`docs/nano-yubikey-ssh-enrollment.md`): every signature needs only the FIDO2 PIN, fed non-interactively by `SSH_ASKPASS` → `ssh-sk-askpass` (`nix-config/modules/shell/shell-ssh-sk.nix`, landed) — for owner shells and agent shells alike |

Option (b) (dedicated software keypair) was rejected: a plaintext deploy key on
disk is strictly weaker than a hardware-backed key whose private half never
leaves the token. The key file path is a **runtime parameter**
(`--key`/`DEPLOY_SSH_CERT_KEY`) so nothing requires
`~/.ssh/yk_ssh_keys/id_ed25519_sk_nano` to exist at Nix eval time (enrollment
is still pending — the runbook sequences it first).

## 3. step-ca OIDC provisioner + client-credentials tokens (vendored verification)

All line refs are `repos/step-ca` @ v0.29.0 (= nixpkgs-26.05 pin) and
`repos/crypto` @ v0.77.1.

### 3.1 Token validation path (SSH signing)

`Authority.Authorize` → `authorizeSSHSign` → `authorizeToken`
(`authority/authorize.go:78-102`) → `OIDC.authorizeToken`
(`authority/provisioner/oidc.go:266-298`):

1. **Provisioner lookup** (`authority/provisioner/collection.go:87-151`):
   token `aud` doesn't match the CA's own audiences → falls through `azp`/`tid`
   to `LoadByTokenID(payload.Audience[0])`. OIDC provisioners register
   `GetIDForToken() = ClientID` (`oidc.go:121-123`). ⇒ The Kanidm token's
   `aud` claim must equal the provisioner's `clientID`.
2. **Signature**: verified against the JWKS fetched from the
   `configurationEndpoint`'s well-known document (`oidc.go:180-210, 280-291`).
   Kanidm signs access tokens ES256 with the per-client key published at
   `/oauth2/openid/<client>/public_key.jwk` (official Kanidm docs; discovery
   URL is exactly `constants.idm.mkOidcEndpoint`).
3. **Payload validation** (`oidc.go:214-262`): `iss` must equal the well-known
   `issuer` (`https://idm.plato-splunk.media/oauth2/openid/<client>`);
   `aud` must contain `clientID`; `azp`, if present, must equal `clientID`;
   ±1 min leeway on exp/nbf/iat.
4. **Domains filter** (`oidc.go:231-243`): only applies **when the token has an
   `email` claim**. A client-credentials token has no user ⇒ no `email` ⇒ the
   filter is skipped. (We still leave `domains` unset on the M2M provisioner.)
5. **Groups filter** (`oidc.go:246-259`): only enforced if the provisioner
   declares `groups`. Client-credentials tokens carry no `groups` claim, so the
   M2M provisioner must **NOT** set `groups` (setting it would fail-closed
   every token).
6. **Subject required** (`oidc.go:391-393`): `sub` must be non-empty — Kanidm
   RFC 9068 access tokens always carry `sub`.

### 3.2 Principal derivation — why a custom SSH template is mandatory

`OIDC.AuthorizeSSHSign` (`oidc.go:382-471`):

- With `email` present (interactive flow): principals come from
  `GetIdentity(email)` (the `*.user` provisioner option).
- With `email` **empty** (client-credentials):
  `data = sshutil.CreateTemplateData(sshutil.UserCert, claims.Subject, nil)` —
  KeyID = token `sub`, **Principals = nil** (`oidc.go:396-402`). The default
  template (`repos/crypto/sshutil/templates.go:182-189`) would render
  `"principals": null` ⇒ a cert that logs in as nobody
  (`sshCertDefaultValidator` deliberately skips principals,
  `sign_ssh_options.go:319-349`).
- Non-admin callers are pinned to `certType=user`
  (`oidc.go:450-454`; `sshCertOptionsValidator.match` ignores zero fields,
  `sign_ssh_options.go:122-136`). Admin status requires the `admins` list to
  match the token's email/groups (`oidc.go:55-76`) — a CC token has neither,
  and we deliberately leave `admins` empty, so **the M2M provisioner can never
  sign host certs**.

⇒ The new provisioner gets a **custom SSH template** (`options.ssh`) rendering
fixed principals from provisioner `templateData`. `templateData` is unmarshaled
**into the template data map itself** (`authority/provisioner/ssh_options.go:113-126`),
whose keys are PascalCase (`repos/crypto/sshutil/templates.go:6-19`):
`Type`, `KeyID`, `Principals`, `Extensions`, `CriticalOptions`. Setting
`templateData = { Principals = [ "jacob" "admin" ]; }` overrides the nil from
`CreateTemplateData`; the template body is the default shape.

- Requested principals from the client are **not** validated against the
  template output in the non-admin path (only `certType`), but the template
  output is what lands in the cert — requests cannot widen it.
- Fleet SSH **user policy** already allows `principal = ["*"]` (deny
  postgres/root) (`nix-config/modules/identity/identity-step-ca/identity-step-ca.nix`
  `authority.policy.ssh.user`), enforced post-render by
  `sshNamePolicyValidator` (`sign_ssh_options.go:385-430`). `jacob`/`admin`
  pass; one cert therefore covers **jacob on all hosts + admin on aedilis**
  (sshd accepts any listed principal).

### 3.3 Token single-use ⇒ NO broker cache (deliberate deviation)

`authorizeToken` enforces one-time use via `UseToken`
(`authority/authorize.go:93-99, 194-226`): the reuse key is the token's
`nonce` claim — OIDC `GetTokenID` returns `claims.Nonce`
(`oidc.go:127-142`) — and Kanidm CC tokens have **no nonce**, so step-ca
stores `sha256(token)` instead. Presenting the same token twice ⇒
`401 "token already used"`.

Consequence: the technitium broker's flock-guarded TTL cache
(`nix-config/modules/provisioners/provisioners-technitium/token.nix`) would be
actively harmful here — a cached token would work for the first signing and
poison every later one. The deploy broker therefore **mints a fresh
client-credentials token per socket connection** and keeps no state. The
socket activation, group lock, per-connection oneshot, and
"only the broker reads the secret" properties of the technitium pattern are
kept exactly; the cache/deadline/flock layer is the one piece intentionally
dropped (cited above).

### 3.4 `clientSecret` on the provisioner is dead weight ⇒ no secret on cicero

step-ca **never uses** the OIDC provisioner's `clientSecret` for validation
(token checks are pure JWKS; `oidc.go:80`: "ClientSecret is mandatory, but it
can be an empty string"; the only references are config round-trips,
`authority/provisioners.go:918,1070`). It exists for the _interactive_
step-cli flow, which fetches provisioner details from the CA and passes
`--client-secret` to `step oauth`
(`repos/step-cli/utils/cautils/token_generator.go:144-147`). The M2M flow gets
its token from the broker, so the new provisioner declares
`clientSecret = ""` — **no new plaintext secret in the Nix store / git**.

(The pre-existing interactive `kanidm` provisioner's hardcoded plaintext
secret in `identity-step-ca.nix` is a legacy wart this design avoids
extending; rotating it into sops is tracked separately — out of scope here.)

### 3.5 Kanidm side (official docs — vendored source NOT used)

> **Instruction-conflict note:** `repos/kanidm/AGENTS.md` states the Kanidm
> project does not condone LLM/AI use of its codebase and must not be used as
> an AI reference. This thread honored that opt-out: all Kanidm facts below
> come from the **official documentation** (kanidm.github.io/kanidm —
> "OAuth2", "Supported Features", "Service Accounts" pages) and the publicly
> documented RFC 9068 token shape, not from `repos/kanidm`.

- **Client Credentials Grant is supported** (Supported Features page) for
  **basic** (confidential) clients; auth is HTTP Basic
  (`client_id`:`oauth2_rs_basic_secret`) against `POST /oauth2/token` with
  `grant_type=client_credentials` (optional space-separated `scope`).
- **Tokens are RFC 9068 JWTs**, ES256-signed with the per-client key:
  `iss = https://idm.<domain>/oauth2/openid/<client_id>`, `aud = <client_id>`,
  `sub` (UUID), `exp/nbf/iat/jti`, `client_id`, `scope`. **No `email`, no
  `groups`, no `azp` for a CC token** (no user session) — which is exactly
  what §3.1-§3.2 assume. ⇒ principals cannot come from claims; the fixed
  `templateData.Principals` list is the mapping.
- Discovery/JWKS: `/oauth2/openid/<client_id>/.well-known/openid-configuration`
  — precisely what `constants.idm.mkOidcEndpoint` already builds.
- Client creation is **declarative** via the nixpkgs kanidm secret-provisioning
  module (`services.kanidm.provision.systems.oauth2.<name>`,
  `repos/nixpkgs-26.05/nixos/modules/services/security/kanidm.nix:584-726`):
  `basicSecretFile` sets the secret from a sops file — the same mechanism the
  existing `step-ca` client uses (`system-configs/augustus/programs.nix:109-119`).
  Manual equivalent: `kanidm system oauth2 create-basic …` +
  `kanidm system oauth2 show-basic-secret step-deploy`.
- The **runbook verifies the actual CC token claims live** (decode with
  `step crypto jwt show` / jq) before first issuance — doc-derived claims
  (`sub` non-empty, `aud` = client id) are the load-bearing assumptions.

### 3.6 step-ca startup ordering (deploy-order constraint)

OIDC `Init` fetches the well-known document at CA startup; failure does **not**
crash step-ca — the provisioner is stored as `Uninitialized` (disabled) with a
log line (`authority/authority.go:270-282`; `oidc.go:179-210`). So deploying
cicero before the Kanidm client exists leaves `kanidm-deploy` dark until
step-ca restarts ⇒ **runbook order: augustus (Kanidm client) BEFORE cicero
(step-ca provisioner)**.

> **Superseded 2026-12-19 — §3.7 replaced this path.** Kept for the history and
> because the declarations are still present until the follow-up teardown PR.

### 3.7 DESIGN CHANGE (2026-12-19): local JWK mint replaces the OIDC token broker

**The §3.1-§3.6 OIDC/client-credentials design can never work.** Proven from
the vendored sources, then confirmed live (the failure message is quoted below):

| Piece                                          | Evidence                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kanidm returns an ENCRYPTED JWE                | `repos/kanidm/server/lib/src/idm/oauth2.rs:1919-1933` — the client_credentials path builds the access token with `JweBuilder::into_json(...)` and seals it with `o2rs.key_object.jwe_a128gcm_encrypt(...)`. A JWE compact form has **five** dot-separated parts.                                                                 |
| …with no iss/aud/sub                           | `oauth2.rs:1910-1917` — the payload is `Oauth2TokenType::ClientAccess { scopes, session_id, uuid, exp, iat, nbf }`. `id_token: None` (`oauth2.rs:1967`). An OIDC provisioner verifies `iss`, `aud` and a non-empty `sub` against a JWKS signature (§3.1), so even decryption could not validate.                                 |
| step-cli requires a 3-part JWS                 | `--token` feeds go-jose's compact JWS parser. Live error (2026-12-19): `error parsing token: go-jose/go-jose: compact JWS format must have three parts`.                                                                                                                                                                         |
| `step ssh certificate` cannot mint a JWK token | `repos/step-cli/command/ssh/certificate.go:173-216` registers `flags.Provisioner` + `flags.Token` but **no** `--key`/provisioner-password flag; `--token` is explicitly incompatible with `--provisioner-password-file` (`certificate.go:274-275`). ⇒ two-step issuance is mandatory.                                            |
| `step ca token` is the minting command         | `repos/step-cli/command/ca/token.go:230-248` — `--provisioner`, `--password-file`, `--provisioner-password-file`, and `--key` ("The private key <file> used to sign the JWT"); synopsis includes `--ssh`/`--principal`/`--ca-url`/`--root`; example `step ca token internal.smallstep.com --key token.key` (`token.go:104-110`). |
| No upstream instruction files                  | `repos/step-cli`, `repos/step-ca` and `repos/crypto` carry no `AGENTS.md`/`CLAUDE.md`/`.cursorrules` (verified 2026-12-19, per the AGENTS.md owner directive). `repos/kanidm` DOES ship one that objects to reference use — consulted read-only under the owner directive recorded in `AGENTS.md` ("Vendored App Source").       |

**New design.** A dedicated step-ca **JWK** provisioner named `deploy`, whose
token is minted LOCALLY on the workstation:

```
step ca token jacob --ssh --provisioner deploy \
  --key /run/secrets/deploy-jwk.priv \
  --provisioner-password-file /run/secrets/deploy-jwk-password \
  --ca-url https://ca.plato-splunk.media --root certs/alford-root.crt   # 3-part JWS
      ▼
step ssh certificate jacob <key>.pub --sign --token "$TOKEN" --ca-url … --root …
      ▼
writes <key>-cert.pub
```

Verified locally 2026-12-19 (throwaway keypair, `--offline`): the minted token
is a **3-part JWS** whose header is `{"alg":"ES256","kid":…,"typ":"JWT"}` and
whose payload carries `iss`, `aud` (`…/1.0/ssh/sign`), `sub`, `jti`, and
`step.ssh.{certType,keyID,principals}` — every field the §3.1 validation list
needs, signed by a key the CA already holds.

**Why a DEDICATED provisioner and not one of the four per-host JWKs**
(`augustus./cicero./nixos./aedilis.<baseDomain>`): those have **no SSH
template**, so `JWK.AuthorizeSSHSign` derives the certificate from the
request/token — `certType` defaults to user, `keyID` to `sub`, and
`principals` to `[sub]` **then overrides them from the token's `step.ssh`
claims** (`repos/step-ca/authority/provisioner/jwk.go:246-264`). The CA's ssh
user policy allows `principal = "*"` (§3.2), so a holder of a host-cert key
could mint a USER cert for any principal. Server-side principal pinning is the
entire safety property, and only a provisioner with `options.ssh.templateData`
provides it — the same template + `templateData` as `kanidm-deploy`, copied
verbatim.

Residual, accepted and documented in `identity-step-ca.nix`: a JWK private-key
holder can also request `certType=host` (it rides in the token). That is
inherent to the JWK type and identical to the four existing host provisioners;
the ssh **host** policy still constrains names, and the private key's blast
radius is the owner's 0400 sops file on the workstation — the same access class
as the per-host provisioner passwords (`step_jwk_provisioner_password`).

**Blast radius (unchanged shape):** possession of `/run/secrets/deploy-jwk.priv`

- password ⇒ SSH user certs as jacob/admin on every CA-trusting host, ≤2h each.
  The files are owner-only, never leave the workstation, and rotation is a
  keypair replacement (runbook Phase 1).

**Retirement (separate PR):** the `kanidm-deploy` OIDC provisioner, the
`deploy-token-broker` module/socket/group, the Kanidm `step-deploy` M2M client
and the `step_deploy_oidc_client_secret` secret declarations are all inert
under this design and are marked superseded-pending-removal (runbook
post-rollout item 4). They are left declared here so this change is
independently revertible.

## 4. Non-interactive issuance (step-cli verification)

`repos/step-cli` @ v0.30.2:

- `step ssh certificate <subject> <keyfile> --sign --token <raw-oidc-token>`
  uses the token verbatim as the OTT — the interactive
  `GenerateSSHToken`/browser flow is skipped when `--token` is set
  (`command/ssh/certificate.go:240, 352-361`). `--token` is incompatible only
  with `--provisioner-password-file` (`certificate.go:274-275`).
- `--sign` + a `.pub` input writes `<base>-cert.pub` next to it
  (`certificate.go:229-232, 285-288`). No private key is generated or
  password-protected in `--sign` mode.
- Needs-renewal check (the `homelab-ssh-cert-renewer` pattern,
  `nix-config/modules/homelab/homelab-ssh-cert-renewer/homelab-ssh-cert-renewer.nix:83`):
  `step ssh needs-renewal <cert> [--expires-in <dur|%>]` — exit 0 = needs
  renewal, 1 = still fresh, 2 = file missing; default threshold 66% of
  lifetime, `--expires-in 30m` = "expires within 30 min"
  (`command/ssh/needsRenewal.go:20, 41-45, 128-165`).

**Cert lifecycle decision: on-demand issuance at deploy time, NO long-lived
cert at rest** (owner preference). The helper `deploy-ssh-cert` issues a new
cert only when missing/near-expiry (`--expires-in 30m`); provisioner claims
give a **2h default** user-cert duration (same as the interactive provisioner)
— a stolen cert is useless after 2h, and nothing needs to renew a cert that
isn't being used. No workstation renewal daemon; no `--daemon` processes.

Issuance flow (helper `deploy-ssh-cert`, installed on the workstation) — as of
the 2026-12-19 design change (§3.7):

```
needs-renewal? ──no──▶ done (reuse cert)
      │yes/missing
      ▼
step ca token jacob --ssh --provisioner deploy \
  --key /run/secrets/deploy-jwk.priv \
  --provisioner-password-file /run/secrets/deploy-jwk-password \
  --ca-url https://ca.plato-splunk.media --root <certs/alford-root.crt>
      ▼
step ssh certificate jacob <key>.pub --sign --token "$TOKEN" \
     --ca-url https://ca.plato-splunk.media --root <certs/alford-root.crt>
      ▼
writes <key>-cert.pub (state path = next to the key file)
```

Superseded (kept for reference until the follow-up teardown): the token came
from `socat - UNIX-CONNECT:/run/deploy-token-broker/token.sock` — a Kanidm
client-credentials access token, which step-cli/step-ca can never accept
(§3.7).

## 5. Token broker (workstation, systemd)

Modeled on `provisioners-technitium/token.nix` (see §3.3 for the one
deviation):

| Property            | Value                                                                                                                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Socket              | `/run/deploy-token-broker/token.sock`, `Accept=yes`, mode 0660, user `deploy-token-broker`, group `deploy-token-broker`                                                                                                      |
| Group members       | `jacob` only (owner + agents run as jacob)                                                                                                                                                                                   |
| Per-connection unit | `deploy-token-broker@.service`, `Type=oneshot`, dedicated system user `deploy-token-broker`, stdin/stdout on the socket, stderr→journal                                                                                      |
| Secret              | sops `step_deploy_oidc_client_secret` (Kanidm basic secret), file owner `deploy-token-broker` 0400 — **only the broker reads it**; consumers get tokens, never the secret                                                    |
| Mint                | `curl` POST `${idm.url}/oauth2/token`, `grant_type=client_credentials`, HTTP Basic header fed via `curl --config` on stdin (secret never on argv — the technitium `api_call` trick, `provisioners-technitium/lib.nix:55-70`) |
| Cache               | **none** — fresh token per connection (step-ca single-use, §3.3)                                                                                                                                                             |
| Consumer read       | `socat - UNIX-CONNECT:<sock>` (same as technitium provisioning units)                                                                                                                                                        |

Nix: `nix-config/modules/deploy/deploy-token-broker.nix`
(`services.deploy-token-broker.*`), wired for the `nixos` host in
`nix-config/system-configs/nixos/deploy.nix`. The sops declaration is
`builtins.pathExists`-gated on
`nix-config/modules/identity/identity-kanidm/secrets/step-deploy-m2m.yaml`
(exact pattern of `shell-ssh-sk.nix`): eval stays green before the secret is
provisioned; the broker fails with a readable error until then.

**Single secret file, two consumers** (`.sops.yaml` uses one key group with
all six host age keys, so any host can decrypt): augustus reads it for
`basicSecretFile` (Kanidm client), the workstation reads it for the broker.
One value, one rotation point.

## 6. Kanidm M2M client + step-ca provisioner (declarations)

- **Kanidm** (`nix-config/modules/identity/identity-kanidm/deploy-client.nix`,
  imported via `complete.nix` so it reaches augustus only):
  `services.kanidm.provision.systems.oauth2.step-deploy` — basic client
  (`public = false` default), `basicSecretFile` from the shared sops file,
  no scope maps needed (CC tokens are scope-optional and step-ca checks no
  scopes). `originUrl`/`originLanding` are mandatory fields but unused by the
  CC grant (no redirects) — set to a loopback placeholder, mirroring the
  existing step-ca client's `http://127.0.0.1:10000`.
- **step-ca** (`identity-step-ca.nix`, provisioners section ONLY): new OIDC
  provisioner `kanidm-deploy`, `clientID = "step-deploy"`,
  `configurationEndpoint = mkOidcEndpoint "step-deploy"`, `clientSecret = ""`
  (§3.4), no `listenAddress` (no browser flow), no `domains`/`groups`/`admins`
  (§3.1-§3.2), claims `enableSSHCA + defaultUserSSHCertDuration 2h +
  maxUserSSHCertDuration 8h`, `options.ssh.template` = default shape +
  `templateData.Principals = constants.deploy.sshPrincipals` (`["jacob"
  "admin"]`).
- Constants: `constants.services.step-ca.deployClientId = "step-deploy"` and
  `constants.deploy = { sshPrincipals; tokenSocketPath; }` in
  `nix-config/service-registry.nix`.

Blast radius (accepted, documented): possession of the broker socket (group
`deploy-token-broker` = jacob) ⇒ SSH user certs as jacob/admin on every CA-
trusting host for 2h at a time. That is the same authority the interactive
browser flow grants jacob today, minus the human presence check. Rotating the
Kanidm basic secret (runbook) revokes it.

## 7. morph research (NOT vendored — sources fetched 2026-12-06)

Package: `repos/nixpkgs-unstable/pkgs/by-name/mo/morph/package.nix` **and**
`repos/nixpkgs-26.05/pkgs/by-name/mo/morph/package.nix` — both **v1.8.0**
(latest upstream tag, 2024-10-23; DBCDK/morph), `buildGoModule`, wrapped with
`openssh` on PATH. Upstream files consulted: `README.md`, `morph.go`,
`ssh/ssh.go`, `data/options.nix`, `data/eval-machines.nix` (master).

### 7.1 Config format — **Nix, not HCL/TOML**

The owner brief guessed `morph.hcl`/`morph.toml`; **incorrect** — a morph
deployment is a **Nix expression**: an attrset of host modules plus a
`network` attrset (`data/eval-machines.nix`). Commands: `build`, `push`,
`deploy <dry-activate|test|switch|boot>`, `check-health`, `upload-secrets`,
`exec`, `list-secrets`, `eval`. Selection: `--on <glob>`, `--tagged`,
`--limit/--skip/--every`; ordering: `network.ordering.tags` +
`--order-by-tags`. Per-host options (`data/options.nix`):
`deployment.{targetHost,targetPort,targetUser,buildOnly,substituteOnDestination,secrets,healthChecks,preDeployChecks,tags}`.
Secrets are scp'd files (never in the store) with owner/permissions/action/
`uploadAt` — unused here (sops-nix already ships secrets), but available.

### 7.2 Flake integration — zero-duplication via `_module.args`

morph evaluates each host itself through eval-config.nix with **its own
defaults** unless overridden; `network` may set `pkgs`, `lib`, `evalConfig`,
`specialArgs` (`data/eval-machines.nix` head). nixpkgs 26.05's
`eval-config.nix:118-144` exposes `_module.args.{modules,baseModules,…}` on
every evaluated `nixosConfigurations.<host>`, plus `.pkgs`/`.lib` via
`withExtraAttrs`. `deploy/fleet.nix` therefore builds each morph host as:

⇒ **No duplication of the per-host module lists** (no drift when
`system-configs/<host>/default.nix` changes), same nixpkgs, same specialArgs.
Known delta: morph injects its own `deployment.*` options module and adds a
`healthcheck-commands.txt` writeText to `system.extraDependencies`
(`data/options.nix` tail) ⇒ the morph toplevel **drvPath differs** from
`nix build .#nixosConfigurations.<host>…toplevel` while the configuration
content is identical. `deploy/fleet.nix` carries a sync warning comment; the
`deploying-hosts` skill checklist includes verifying fleet.nix after any
module-list change to a host `default.nix` (rare, and morph eval fails loudly
if the list breaks).

**Bridge gotchas (each one empirically verified against
`nix-instantiate eval-machines.nix` during implementation — the final shape in
`deploy/fleet.nix` encodes all of them):**

1. **`inputs` must be a real specialArg** (`network.specialArgs`), NOT
   `config._module.args`: modules like `desktop-restic.nix:11` expand
   `imports = [ inputs.self.modules.nixos.… ]` BEFORE any config exists;
   resolving `inputs` through `config._module.args` then cycles
   (config → imports → inputs → config) — infinite recursion on exactly the
   hosts importing desktop-restic (augustus, nixos). `pkgs-unstable` IS safe
   in per-host `_module.args` (used in config bodies only, and its value
   derives from the flake eval, never from the morph eval's config).
2. **specialArgs are not exposed in `_module.args`** of an evaluated
   `nixosConfigurations.<host>` (they are externally-provided args), so
   fleet.nix reconstructs them: `inputs = self.inputs // { inherit self; }`
   and per-host `pkgs-unstable = import inputs.nixpkgs-unstable { system = …;
   config.allowUnfree = true; }` — the identical expressions every
   `default.nix` uses, hence identical values.
3. **`self` must be fetched via `git+file://`**: a plain-path `getFlake`
   carries no git metadata in this nix version (`sourceInfo` lacks `rev`), so
   `inputs.self.rev` would be missing and homelab-api's dirty-tree guard
   (`homelab-api/systemd-service.nix:21-23`) would throw even on clean trees.
   With `git+file://`, clean → `.rev` = HEAD (guard passes), dirty →
   `.dirtyRev` and no `.rev` (guard blocks the deploy — intended). Note the
   guard is the deploy-time enforcement of "commit before deploying";
   submodule gitlink drift does NOT count as dirty (same as flake CLI).
4. **Do NOT set `network.pkgs`**: eval-machines would `mkDefault` it into
   every host's `nixpkgs.pkgs`, tripping nixpkgs' "externally created
   instance" assertion for hosts that set `nixpkgs.config`/`overlays`
   (augustus, nixos, aedilis…). Instead pin the evaluator via
   `network.{lib,evalConfig,runCommand}` and let each host construct its own
   pkgs from its modules — exactly what the flake eval does. Also use
   `inputs.nixpkgs.outPath` for `evalConfig`, not `pkgs.path` (a fingerprinted
   wrapper path that is never materialized: "path … is not valid").

Verified end state: all five morph nodes evaluate
`config.system.build.toplevel.drvPath`, and morph's phase-1
`info.machines.<host>` JSON (targetHost/targetUser/tags/buildOnly/
substituteOnDestination/healthChecks/nixosRelease) plus `info.deployment.meta`
(description + tag ordering) parse exactly as morph's Go `GetMachines`
expects.

morph evaluates the deployment file with `nix-instantiate`/`nix-build`;
`builtins.getFlake (toString ./..)` sees the **committed git tree** — same
semantics as every other nix command here (commit before deploying).

### 7.3 SSH mechanics — system ssh/scp ⇒ sk keys + certs + askpass all work

`ssh/ssh.go` shows morph **execs the system `ssh`/`scp` binaries**
(`sshArgs`, `CmdContext`, `UploadFile`), it is not a Go SSH client. So:

- `~/.ssh/config` is honored in full (OpenSSH reads it by default; morph adds
  `-F` only when `SSH_CONFIG_FILE` is set) ⇒ our `IdentityFile` (nano sk key)
  - `CertificateFile` (issued cert) entries are used for every morph
    connection. Go's x/crypto/ssh cannot sign with FIDO2 keys — shelling out
    sidesteps that entirely.
- `SSH_ASKPASS`/`SSH_ASKPASS_REQUIRE=force` (HM session vars) are inherited by
  the ssh child ⇒ PIN fed non-interactively; `no-touch-required` ⇒ no touch.
  Empirically verified on the workstation (OpenSSH 10.6p2): a **missing**
  `CertificateFile` is tolerated (ssh continues with the plain key) — a stale
  cert never hard-fails the ssh config.
- Env knobs: `SSH_IDENTITY_FILE`, `SSH_USER`, `SSH_CONFIG_FILE`,
  `SSH_SKIP_HOST_KEY_CHECK`, `MORPH_NIX_{EVAL,BUILD,SHELL}_CMD`,
  `MORPH_NIX_EVAL_MACHINES`.

### 7.4 sudo — flags are `--passwd` / `--passcmd` (NOT `--sudo`)

Verified in `morph.go` + `ssh/ssh.go`: `deploy`/`exec`/`upload-secrets` take

- `--passwd` — interactively prompt for the remote sudo password (human case),
- `--passcmd "<cmd>"` — run a command whose stdout is the password (agent
  case: T3 `request_secret` `delivery: "file"` → `--passcmd "cat <file>"`),

and morph then runs `ssh <host> sudo -S -p '' -k -- <cmd>` feeding the
password on stdin; without either it uses `sudo -n` (fails if a password is
required). The `--sudo --ask-sudo-password` phrasing in the task brief belongs
to `nixos-rebuild` (the current `remote-build-*` commands), not morph.
Activation itself: `sudo nix-env --profile /nix/var/nix/profiles/system --set
<config>` + `switch-to-configuration <action>` (`ssh/ssh.go`
`ActivateConfiguration`).

**No NOPASSWD sudo is implemented anywhere** (owner decision, later). Options
weighed in §9.

### 7.5 nix-darwin — NOT supported ⇒ dispatcher split

morph targets **NixOS only** ("managing existing NixOS hosts"; upstream FAQ:
macOS/Windows unsupported as targets, v1.8.0). `mini` keeps its existing path
(`docs/openclaw-mini-progress.md`: `darwin-rebuild switch --flake
~/git/homelab#mini` **on mini**), wrapped by the dispatcher over ssh. The
workstation itself (`nixos`) is deployed locally with `nixos-rebuild switch`
(morph-to-localhost adds nothing). ⇒ **unified devshell `deploy <host>`**
covering all six hosts, with morph used for the four remote NixOS servers.

## 8. Deployment topology

| Host        | User  | Target (morph)                    | Mechanism                                                                              | Tag/order                                                                                                                  |
| ----------- | ----- | --------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| aedilis     | admin | `aedilis.neko-bicolor.ts.net`     | morph                                                                                  | `dns` (FIRST — Technitium records must precede any vhost/ACME changes, `docs/openclaw-mini-progress.md` 2026-11-09 lesson) |
| augustus    | jacob | `augustus.plato-splunk.media`     | morph                                                                                  | `idm` (before cicero — Kanidm client must exist before step-ca Init, §3.6)                                                 |
| cicero      | jacob | `cicero.plato-splunk.media`       | morph                                                                                  | `ca`                                                                                                                       |
| praeconinus | jacob | `praeconinus.neko-bicolor.ts.net` | morph (aarch64-linux cross-eval; build on workstation, push)                           | `app`                                                                                                                      |
| nixos       | jacob | localhost                         | `nixos-rebuild switch --flake .#nixos` (dispatcher; sudo interactive)                  | after fleet                                                                                                                |
| mini        | jacob | `mini.plato-splunk.media`         | ssh → `cd ~/git/homelab && git pull --ff-only && darwin-rebuild switch --flake .#mini` | last                                                                                                                       |

`network.ordering.tags = [ "dns" "idm" "ca" "app" ]` makes bare
`morph deploy deploy/fleet.nix switch` roll the fleet in constraint order;
`deploy <host>` passes `--on <host>`. All morph hosts get a post-activation
cmd health check ("no failed systemd units") — morph stops the rollout on
failure (`--skip-health-checks` to override).

**Rollback**: morph does not manage rollbacks; on the target run
`sudo /nix/var/nix/profiles/system/...` generation rollback or
`nixos-rebuild switch --rollback` remotely (the `rollback-cicero` devshell
command pattern). The legacy `remote-build-*` commands are KEPT working until
morph is proven (runbook phase gate).

## 9. Sudo strategy — options & recommendation (nothing implemented)

| Option                                            | Mechanics                                                                                                                                                            | Tradeoff                                                                                                                                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Interactive password (RECOMMENDED default)** | human: `deploy <host> -- --passwd`; Controller: `request_secret` (file delivery) → `deploy <host> -- --passcmd "cat <file>"`, shred after                            | Zero standing privilege; matches the controller-workflow human-gate philosophy; Controller path is one-shot and auditable. Cost: a human/secret round-trip per deploy session                                        |
| B. Narrow NOPASSWD sudoers                        | `sudoers.d` allowing jacob/admin only `nix-env --profile /nix/var/nix/profiles/system --set *`, `switch-to-configuration *`, `mkdir/chown/chmod/mv` (secrets upload) | Fully unattended deploys; but any code running as jacob (any agent, any compromised process) can rewrite the system profile ⇒ effectively root-equivalent without a human gate. **Owner decision — not implemented** |
| C. Root SSH via cert principals `root`            | add `root` to template principals                                                                                                                                    | Rejected outright: fleet sshd policy denies `root` principal (`identity-step-ca.nix` policy) and `PermitRootLogin no`                                                                                                |

Recommendation: **A**, with the Controller's `request_secret` →
`--passcmd <(file)` flow documented in the deploying-hosts skill. Revisit B
only if unattended fleet deploys become a requirement (then: narrow command
list + `Defaults !env_reset`-style hardening, per-host review).

## 10. Files delivered (this thread)

| File                                                                                | What                                                                                                                                                              |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy/fleet.nix`                                                                  | morph deployment (4 NixOS servers + `nixos` buildOnly entry), `_module.args` flake bridge (§7.2), tag ordering, health checks                                     |
| `scripts/deploy.sh`                                                                 | dispatcher: cert-freshness gate → morph / nixos-rebuild / ssh+darwin-rebuild; `deploy <host>                                                                      |
| `flake.nix`                                                                         | devshell: `morph` package, `deploy` command, `scripts/deploy.sh` in `flake.lintedShellScripts`; legacy `remote-build-*` untouched                                 |
| `nix-config/modules/deploy/deploy-token-broker.nix`                                 | broker socket/service/options + sops wiring hook                                                                                                                  |
| `nix-config/modules/deploy/deploy-ssh-cert.nix`                                     | `deploy-ssh-cert` helper (needs-renewal → LOCAL `step ca token` via the `deploy` JWK → `step ssh certificate`; §3.7)                                              |
| `nix-config/modules/deploy/shellcheck.nix`                                          | harvests both scripts into the ShellCheck gate                                                                                                                    |
| `nix-config/modules/identity/identity-kanidm/deploy-client.nix`                     | Kanidm M2M oauth2 client `step-deploy` (+ `complete.nix` import)                                                                                                  |
| `nix-config/modules/identity/identity-step-ca/identity-step-ca.nix`                 | provisioners section: `deploy` JWK provisioner (§3.7, templates/principals pinned server-side) + the superseded `kanidm-deploy` OIDC block; devices map untouched |
| `nix-config/service-registry.nix`                                                   | `services.step-ca.deployClientId`, `constants.deploy.*` (incl. `jwkProvisioner` / `jwkPrivateKeyPath` / `jwkPasswordPath`)                                        |
| `nix-config/system-configs/nixos/{deploy.nix,default.nix,secretspec.toml,sops.nix}` | workstation wiring: helper enable + pathExists-gated `deploy_jwk_private_key`/`deploy_jwk_password` (owner jacob 0400); broker superseded-pending-removal         |
| `nix-config/modules/identity/identity-step-ca/secretspec.toml`                      | provider alias for `deploy-jwk.yaml` (private JWK + password)                                                                                                     |
| `nix-config/modules/identity/identity-kanidm/secretspec.toml`                       | same secret under the augustus profile                                                                                                                            |
| `nix-config/home-configs/jacob-nixos.nix`                                           | server ssh host entries → nano key + `CertificateFile`; retired yk1/yk3 refs fixed; `step ssh proxycommand` removed (check-host Match block kept)                 |
| `docs/deploy-runbook.md`                                                            | ordered live steps + rollback                                                                                                                                     |
| `.opencode/skills/deploying-hosts/SKILL.md` + AGENTS.md                             | owner+Controller-only deploy authorization, checklists                                                                                                            |

## 11. Open items / risks

1. **Nano enrollment is pending** — `docs/nano-yubikey-ssh-enrollment.md`
   steps 2-6 must complete first (sk key file + `ssh_sk_pin` sops secret);
   until then `deploy-ssh-cert` fails cleanly ("key file not found").
2. **Kanidm CC token claims** are doc-verified, not live-verified — runbook
   step decodes a real token (`step crypto jwt show`) before first issuance;
   the design only needs `sub` non-empty + `aud` = client id + no `email`
   (§3.1-3.2), all RFC 9068 guarantees.
3. **morph health checks** run `systemctl list-units --failed` post-activation;
   a pre-existing failed unit blocks the rollout — triage or
   `--skip-health-checks`.
4. **praeconinus** is aarch64-linux: morph builds locally (x86_64 workstation,
   cross-eval via the flake's own pkgs) and pushes — same as today's
   `remote-build-praeconinus` (`nixos-rebuild` cross-builds identically);
   `substituteOnDestination = true` set so the target can fetch cacheable
   paths.
5. **Old static keys**: servers' `authorized_keys` still hold retired yk1/yk3
   keys — after cert-based deploys are proven, remove them (tracked in the
   runbook; not touched here).
6. **TrustedUserCAKeys read-only verification**: all NixOS hosts get it from
   `modules/shell/shell-ssh.nix` via `system-base` (default
   `c.ca.sshUserCaCert`); aedilis overrides only `AllowUsers = ["admin"]`
   (`system-configs/aedilis/system.nix:63-64`). **mini (darwin)** has no
   nix-managed sshd config in this repo — verify manually that macOS
   `sshd_config` has `TrustedUserCAKeys` pointing at the step-ca SSH user CA
   (`certs/ssh_user_ca_key.pub`) before relying on cert auth to mini
   (flagged for the Controller; darwin config untouched).
