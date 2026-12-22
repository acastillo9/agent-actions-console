---
title: GitHub Setup
description: Configure GitHub OAuth, the least-privilege GitHub App, Actions OIDC, workflow variables, and secrets.
outline: deep
---

# GitHub setup

Production remote mode uses separate GitHub mechanisms:

1. **OAuth / App user authorization** authenticates human operators.
2. **A least-privilege dispatch GitHub App** dispatches and cancels the fixed workflow.
3. **GitHub Actions OIDC** authenticates runners without a static runner token.
4. **An optional, separate least-privilege Publisher App** enables secure hosted PR publication
   (`PUBLISHING_ENABLED=true`); it is never available to the agent workflow.

The trusted workflow lives at `.github/workflows/superpowers-agent.yml` in the allowlisted
repository. The workflow ref must be allowlisted and trusted; the target ref is a same-repository
branch, tag, or commit SHA.

## 1. Configure operator login (OAuth)

Create a GitHub OAuth App or configure GitHub App user authorization with the callback URL:

```text
https://<your-domain>/api/auth/github/callback
```

Set the control plane variables:

```dotenv
GITHUB_OAUTH_CLIENT_ID=...
GITHUB_OAUTH_CLIENT_SECRET=...
GITHUB_OAUTH_SCOPE=
```

- For a **GitHub App user authorization**, leave `GITHUB_OAUTH_SCOPE` empty.
- For a **classic OAuth App**, use `read:user repo` if private repository permission checks require
  it.
- The redirect URL defaults to `${PUBLIC_URL}/api/auth/github/callback`; an override must use the
  same origin as `PUBLIC_URL`.

On login, the control plane exchanges the code server-side, verifies the user, requires access to
at least one allowlisted repository with a matching immutable ID, encrypts a server-side copy of
the OAuth token for bounded permission re-checks, and issues an opaque session cookie. The browser
never receives the OAuth token.

## 2. Configure the GitHub App for dispatch and cancel

Create a GitHub App and install it **only on allowlisted repositories**:

- Repository permission: **Actions: Read and write** (needed for workflow dispatch and cancelling
  Actions runs).
- Repository metadata read is included automatically.
- Do not grant contents write, pull-request write, or merge permissions. Do not use a broad PAT.

Set:

```dotenv
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

The control plane signs a short-lived App JWT, resolves the repository installation, caches the
installation token near expiry, and verifies repository metadata before dispatch. It calls only the
fixed workflow dispatch and Actions cancel endpoints with validated inputs. Forks, repository ID
mismatches, disallowed workflow refs, and non-allowlisted models are rejected.

## 2b. Optional: configure the separate Publisher App for secure hosted PR publication

Secure hosted publication is **disabled by default** and applies only to `factory_v1` runs. When
enabled (`PUBLISHING_ENABLED=true`), the fixed control-plane publisher may push one exact feature
ref and create/reuse one PR only after an authorized human approves the exact committed candidate;
the agent Actions job remains `contents: read` + `id-token: write` and never receives publisher
credentials. Legacy/manual runs keep their existing opt-in finish behavior.

Create a **separate** GitHub App (its app ID must differ from `GITHUB_APP_ID`) and install it only
on the exact allowlisted repositories:

- Repository permission: **Contents: Read and write** and **Pull requests: Read and write**.
- Repository metadata read is included; do not grant Actions, Administration, Checks, or merge
  permissions and do not use a broad PAT.
- Set:
  ```dotenv
  PUBLISHING_ENABLED=true
  GITHUB_PUBLISHER_APP_ID=654321
  GITHUB_PUBLISHER_APP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
  ```
- Production fails closed when publishing is enabled without complete Publisher App/allowlist/
  encrypted artifact config or when the publisher app ID equals the dispatch app ID. Installation
  tokens are repository-scoped, requested with only `contents: write` + `pull_requests: write`,
  cached near expiry, and never logged/stored in URLs/argv/DB plaintext.
- Default-deny changes to `.github/workflows/**` require manual handling. Never auto-merge, approve
  PRs, or modify branch protections. Recovery after uncertain push/PR creation or control-plane
  restart queries the exact remote branch/PR before retrying and persists an independently GET-
  verified receipt. Set `PUBLISHER_TEMP_DIR` to a private local directory if the OS temp directory
  is not appropriate; workdirs are cleaned per attempt.

## 3. Configure runner OIDC

Choose a control-plane-specific audience, for example `agent-actions-console-production`, and set
it in both places:

- Control plane: `GITHUB_OIDC_AUDIENCE`
- Repository variable: `CONTROL_PLANE_OIDC_AUDIENCE`

The trusted workflow grants `id-token: write`. The runner requests a token for that audience using
GitHub's `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` request environment.
The JWT is sent only in the runner handshake Authorization header, never in a URL or log.

The control plane verifies the RS256 signature against GitHub JWKS, issuer, audience, expiry,
not-before, single-use `jti`, and claims for:

- Repository owner, name, and immutable numeric repository ID.
- Workflow ref/SHA and reviewed workflow identity.
- `workflow_dispatch` event, ref, run ID, and run attempt.
- Target and workflow SHA binding.

A valid OIDC token is exchanged for a short-lived bound runner session token. There is **no**
`CONTROL_PLANE_RUNNER_TOKEN` repository secret in production.

Optional endpoint overrides exist for GitHub Enterprise or proxies:

```dotenv
GITHUB_OIDC_ISSUER=https://token.actions.githubusercontent.com
GITHUB_OIDC_JWKS_URL=https://token.actions.githubusercontent.com/.well-known/jwks
GITHUB_OAUTH_BASE_URL=https://github.com
GITHUB_API_BASE_URL=https://api.github.com
```

HTTPS is required except for loopback test fixtures.

## 4. Configure the trusted workflow repository

The allowlisted repository must contain this project's trusted workflow, runner bridge, companion
extension, and pinned installer on the allowed workflow ref. Only allowlist refs whose contents you
trust.

### Repository secret

| Secret | Purpose |
|---|---|
| `PI_AUTH_JSON` | Pi provider authentication JSON. The workflow writes it to an ephemeral agent directory with mode `0600` for the job only and never prints it. |

### Repository variables

| Variable | Required | Purpose |
|---|---|---|
| `CONTROL_PLANE_URL` | Yes | Private HTTPS base URL of the control plane, for example `https://console.example.com`. |
| `CONTROL_PLANE_OIDC_AUDIENCE` | Yes | Must equal control-plane `GITHUB_OIDC_AUDIENCE`. |
| `INACTIVITY_TIMEOUT_MS` | No | Inactivity timeout; default `1800000` (30 minutes). |
| `RUN_AWAITING_HUMAN_TIMEOUT_MS` | No | Pending-dialog timeout; default `1800000`. Never auto-approves. |
| `RUN_DEADLINE_MS` | No | Run deadline; default `19500000` (325 minutes), below the 330-minute job timeout. |

### Workflow inputs

The fixed workflow accepts only validated inputs:

- `target_ref` — same-repository branch, tag, or commit.
- `objective` — non-empty, bounded objective.
- `model` — currently `kimi-k3.1-pro` in the reviewed workflow. Changing it requires updating both
  the workflow allowlist and the control plane `ALLOWED_MODELS`.
- `execution_mode` — `inline` or `subagent`.
- `control_plane_run_id` — optional correlation UUID supplied by browser dispatch.
- `resume_from_run_id` — optional checkpointed source run UUID; requires `control_plane_run_id`.
- `inactivity_timeout_ms` — optional bounded override for manual dispatch.

Arbitrary workflow files, shell commands, package URLs, setup scripts, and fork refs are not
accepted.

## 5. Configure repository allowlists

Use exact entries with immutable numeric IDs:

```dotenv
ALLOWED_REPOSITORIES=your-org/your-repo=123456789,another-org/other=987654321
ALLOWED_WORKFLOW_REFS=refs/heads/main
ALLOWED_MODELS=kimi-k3.1-pro
```

Find the immutable repository ID with:

```bash
gh api repos/your-org/your-repo --jq .id
```

Rules:

- No wildcards, duplicates, or name-only entries in production.
- Workflow refs must be exact `refs/heads/<branch>` values; the reviewed workflow file is fixed.
- The target repository must be the same repository as the workflow run, not a fork.
- The GitHub App must be installed on each allowlisted repository.
- Add optional explicit elevations only for users who still have current repository access:

```dotenv
APPROVER_GITHUB_LOGINS=approver-login
ADMIN_GITHUB_LOGINS=admin-login
```

## 6. Confirm least-privilege workflow settings

The reviewed workflow intentionally:

- Is `workflow_dispatch`-only.
- Grants only `contents: read` and `id-token: write`.
- Uses pinned action commits, Node from `.nvmrc`, pnpm `11.5.3`, Pi `1.10.0`, and Superpowers
  `7.1.0` at commit `522986dabe61efd8bee711a6ffe30df679cf6195`.
- Installs from the lockfile and verifies the resolved checkout commit and same-repository remote.
- Does not interpolate inputs or secrets into shell scripts.
- Uploads only bounded, redacted runner artifacts for 7 days.
- Never carries `GH_TOKEN`/publisher credentials and never lets the agent push, create a pull
  request, or merge. Only the separate fixed control-plane publisher may publish the exact approved
  feature ref and create/reuse one verified PR after candidate-bound approval; auto-merge remains
  forbidden.

## 7. Verify each trust boundary

- A user without allowlisted repository access is denied at login (`NOT_AUTHORIZED`).
- A viewer can read but not prompt; an operator can prompt and answer ordinary dialogs; only an
  approver can approve finish or security-sensitive decisions; only an admin can dispatch, cancel,
  checkpoint, or resume.
- A repository A OIDC token cannot register repository B or another run/attempt.
- A fork or mismatched repository ID cannot be dispatched.
- Removing repository access denies subsequent WebSocket commands within the permission-cache
  bound.
- Audit records contain actor, action, target, result, and correlation without tokens or prompt
  content.
- With publishing enabled, finish approval is bound to the displayed candidate request/hash;
  changing HEAD/branch/base/repo/diff after approval fails and requires fresh approval; candidate
  dirty/untracked/protected-workflow/fork/oversized/corrupt/conflicting cases fail closed; PR
  metadata reported by the agent is never mistaken for the host/GitHub-verified receipt.

See [Roles and security](/deployment/security-and-roles) and the
[threat model](/threat-model).
