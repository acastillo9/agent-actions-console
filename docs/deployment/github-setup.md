---
title: GitHub Setup
description: Configure GitHub OAuth, the least-privilege GitHub App, Actions OIDC, workflow variables, and secrets.
outline: deep
---

# GitHub setup

Production remote mode uses separate GitHub mechanisms:

1. **OAuth / App user authorization** authenticates human operators.
2. **A least-privilege GitHub App** dispatches/cancels the fixed workflow in the central repository
   and brokers read-only checkout tokens for allowlisted target repositories.
3. **GitHub Actions OIDC** authenticates central runners without a static runner token.
4. **An optional, separate least-privilege Publisher App** enables secure hosted PR publication
   (`PUBLISHING_ENABLED=true`); it is never available to the agent workflow.

The trusted workflow lives at `.github/workflows/superpowers-agent.yml` in the central
`GITHUB_WORKFLOW_REPOSITORY`. That repository hosts the reviewed workflow and runner source.
`ALLOWED_REPOSITORIES` lists the target repositories Pi may work on; target repositories require no
workflow, runner, or console files. The central workflow first builds trusted source, then brokers
read-only access to the target and checks it out into a separate directory before Pi starts.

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

## 2. Configure the GitHub App for central dispatch, target checkout, and cancel

Create a GitHub App installed on the **central workflow repository and every allowlisted target**:

- Repository permission: **Actions: Read and write** (focused use: workflow dispatch and cancelling
  Actions runs in `GITHUB_WORKFLOW_REPOSITORY`).
- Repository permission: **Contents: Read-only** (focused use: target metadata and brokered
  read-only checkout tokens; do not grant write).
- Repository metadata read is included automatically.
- Do not grant contents write, pull-request write, or merge permissions. Do not use a broad PAT.

Set these **only in the control-plane environment**:

```dotenv
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

The control plane signs a short-lived App JWT, resolves each repository installation, and caches
installation tokens separated by repository scope and permission set. Dispatch/cancel requests
`actions:write` scoped to the central workflow repository; target metadata and checkout grants
request only `contents:read` scoped to one exact target repository. No App private key is stored in
the Actions workflow. Forks, target/repository ID mismatches, disallowed central workflow refs,
and non-allowlisted models are rejected.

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

The central repository named by `GITHUB_WORKFLOW_REPOSITORY` must contain this project's trusted
workflow, runner bridge, companion extension, and pinned installer on the allowed workflow ref,
with an immutable repository ID. Only allowlist refs whose contents you trust. Target repositories
do not need these files.

### Repository secret

| Secret | Purpose |
|---|---|
| `PI_AUTH_JSON` | Pi provider authentication JSON consumed by the host egress proxy. The sandbox receives only a random placeholder for the selected provider. |

#### Model providers, GitHub Copilot, and multi-provider disambiguation

The control plane and web UI never call LLM APIs or store AI subscription credentials. The
host bridge launches pinned Pi `1.12.0` inside [bubblewrap](/operations#runner-isolation) and
authenticates matching inference requests outside the sandbox. Use a literal `api_key` for
OpenCode Go or Copilot, or GitHub.com Copilot OAuth. Command-based keys are unsupported.

- **GitHub Copilot subscriptions:** Run `pi auth login github-copilot` in a trusted local environment.
  The runner host needs HTTPS access to `1.1.1.1:443` and `1.0.0.1:443` (`cloudflare-dns.com`) for the fixed
  `api.github.com` A-record query. See [runner isolation](/operations#runner-isolation).
  The host exchanges the `refresh` field at `https://api.github.com/copilot_internal/v2/token` and
  caches the short-lived token in memory. The guest cannot perform this exchange. The proxy accepts
  the individual, business and enterprise `githubcopilot.com` API hosts. Custom enterprise login
  domains are unsupported. Renew the repository secret if the underlying OAuth token expires or is revoked.
- **GPT-6.3 Astra:** Use the pinned Pi CLI with the Copilot account intended for the runner. Run
  `pi auth check --provider github-copilot` and confirm `pi --list-models gpt-6.3-astra` lists
  `github-copilot` and `gpt-6.3-astra`. These checks send no model prompt. Account and organization
  policy determine access.
- **Multiple providers:** The sandbox maps the two bare workflow names to OpenCode Go. Prefer
  explicit `provider/model` entries in `ALLOWED_MODELS` and `JIRA_PROJECT_MAPPINGS`.
- **Reasoning effort (`thinking_level`):** Pi accepts `--thinking <level>` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Supported levels by allowlisted model in Pi `1.12.0`:
  - `github-copilot/gpt-6.3-astra`: `low`, `medium`, `high`, `xhigh`, `max`
  - `github-copilot/gemini-4-neon`: `low`, `medium`, `high`, `xhigh`
  - `opencode-go/kimi-k3.1-pro` and `opencode-go/deepseek-v4.1-flash`: `low`, `high`, `max`
  - Leave `thinking_level` as `default` (or unset) to inherit Pi's model default.

### Repository variables

| Variable | Required | Purpose |
|---|---|---|
| `CONTROL_PLANE_URL` | Yes | Private HTTPS base URL of the control plane, for example `https://console.example.com`. |
| `SANDBOX_REGISTRY_HOSTS` | No | Exact public registry DNS names, comma-separated. Leave empty unless the target needs unauthenticated HTTPS package reads, e.g. `registry.npmjs.org`. |
| `CONTROL_PLANE_OIDC_AUDIENCE` | Yes | Must equal control-plane `GITHUB_OIDC_AUDIENCE`. |
| `INACTIVITY_TIMEOUT_MS` | No | Inactivity timeout; default `1800000` (30 minutes). |
| `RUN_AWAITING_HUMAN_TIMEOUT_MS` | No | Pending-dialog timeout; default `1800000`. Never auto-approves. |
| `RUN_DEADLINE_MS` | No | Run deadline; default `19500000` (325 minutes), below the 330-minute job timeout. |

### Workflow inputs

The fixed workflow accepts only validated inputs:

- `target_repository_owner`, `target_repository_name`, `target_repository_id` — exact allowlisted
  target checkout identity, verified before Pi starts.
- `target_ref` — target branch, tag, or commit.
- `objective` — non-empty, bounded objective.
- `model` — `kimi-k3.1-pro`, `deepseek-v4.1-flash`, `opencode-go/kimi-k3.1-pro`,
  `opencode-go/deepseek-v4.1-flash`, `github-copilot/gemini-4-neon`, or
  `github-copilot/gpt-6.3-astra`. To enable another model, update both the input choices and the
  runtime allowlist in the central workflow, review the proxy mapping in `sandbox/provider.ts`,
  then update the control plane's `ALLOWED_MODELS`.
  Confirm your Pi provider credentials accept the exact model identifier.
- `thinking_level` — optional reasoning effort (`default`, `off`, `minimal`, `low`, `medium`,
  `high`, `xhigh`, `max`; `default` lets Pi inherit the model's default effort).
- `execution_mode` — `inline` (default baseline) or `subagent` (loads the pinned `pi-subagents`
  extension `0.91.0` in the central workflow so Pi exposes the `subagent` toolset).
- `start_mode` — `manual` (default) or `automatic`; automatic runs are bootstrapped once by the
  control plane after runner registration.
- `supervision_policy` — `legacy` (default) or `factory_v1` host completion gates.
- `control_plane_run_id` — required pending run UUID supplied by control-plane dispatch.
- `checkout_nonce` — required deterministic one-time binding from control-plane dispatch, used only
  by the trusted pre-agent checkout broker step and never passed to Pi.
- `resume_from_run_id` — optional checkpointed source run UUID.
- `inactivity_timeout_ms` — optional bounded override (60000–21600000).

Arbitrary workflow files, shell commands, package URLs, setup scripts, and fork refs are not
accepted. Target checkout uses a separate `contents:read` installation token issued by
`POST /api/runner/checkout-grant`; App keys remain in the control plane and the token is never
persisted, logged, or put in Pi's environment.

## 5. Configure repository allowlists

Use exact entries with immutable numeric IDs:

```dotenv
GITHUB_WORKFLOW_REPOSITORY=your-org/agent-actions-console=123456788
ALLOWED_REPOSITORIES=your-org/lora-marketplace=123456789,another-org/other=987654321
ALLOWED_WORKFLOW_REFS=refs/heads/main
ALLOWED_MODELS=opencode-go/kimi-k3.1-pro,opencode-go/deepseek-v4.1-flash,github-copilot/gemini-4-neon,github-copilot/gpt-6.3-astra
```

Find immutable repository IDs with:

```bash
gh api repos/your-org/agent-actions-console --jq .id
gh api repos/your-org/lora-marketplace --jq .id
```

Rules:

- No wildcards, duplicates, or name-only entries in production.
- `GITHUB_WORKFLOW_REPOSITORY` is the single central workflow/runner source; its ID is required.
- `ALLOWED_REPOSITORIES` are targets. They need no `.github/workflows`, runner packages, or console
  integration files; only allowlist repositories whose code you trust in the runner.
- Workflow refs must be exact `refs/heads/<branch>` values for the central repository.
- The GitHub App must be installed on the central repository and each allowlisted target.
- Add optional explicit elevations only for users who still have current repository access:

```dotenv
APPROVER_GITHUB_LOGINS=approver-login
ADMIN_GITHUB_LOGINS=admin-login
```

## 6. Confirm least-privilege workflow settings

The reviewed workflow intentionally:

- Is `workflow_dispatch`-only.
- Grants only `contents: read` and `id-token: write`.
- Uses pinned action commits, Node from `.nvmrc`, pnpm `11.5.3`, Pi `1.12.0`, and Superpowers
  `7.1.0` at commit `522986dabe61efd8bee711a6ffe30df679cf6195`.
- Checks out its own trusted source at `github.sha` and builds from the central lockfile before any
  target code is present.
- Brokers a masked, one-time, target-scoped `contents:read` token via central OIDC + pending run +
  checkout nonce; checks out the target separately with `persist-credentials:false`.
- Verifies the resolved central commit, target remote, immutable repository ID, non-fork identity,
  and target commit before starting Pi with the target as `--cwd`.
- Does not expose checkout token, App key, or dispatch nonce to Pi, and does not interpolate inputs
  or secrets into shell scripts.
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
- A central OIDC token cannot register a cross-repository target without a valid pending run,
  checkout nonce, and one-time checkout grant; replay or duplicate grant issuance fails closed.
- A fork or mismatched target ID cannot be dispatched or checked out.
- Target code cannot mint a second checkout grant after Pi starts; cross-repository path/run
  mismatches fail closed.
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
