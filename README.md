---
description: "Signed Gitea webhook adapter for deployments routing authenticated Gitea events into the webhook runtime."
kind: "package-reference"
---

# dsh-webhook-gitea

English | [中文](README.zh.md)

## Summary

`dsh-webhook-gitea` registers one exact HTTP route on the injected `ctx.webServer`. It bounds and verifies Gitea's raw JSON body, projects a provider-neutral delivery, calls `ctx.webhookRuntime.dispatch()`, and returns `202` without waiting for rules or Sessions. Use it when a deployment needs authenticated Gitea ingress for the generic webhook runtime.

## Table of Contents

- [Why not reuse the GitHub adapter](#why-not-reuse-the-github-adapter)
- [Configuration](#configuration)
- [HTTP contract](#http-contract)
- [Dedicated listener composition](#dedicated-listener-composition)
- [Configuring Gitea](#configuring-gitea)
- [Example rule](#example-rule)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="why-not-reuse-the-github-adapter"></a>
## Why not reuse the GitHub adapter

Gitea also emits GitHub-compatible headers (`X-Hub-Signature-256`, `X-GitHub-Delivery`, `X-GitHub-Event`), so the GitHub adapter can physically receive a Gitea delivery. Three differences still justify a dedicated adapter:

| # | Dimension | GitHub | Gitea | Consequence |
|---|---|---|---|---|
| 1 | Signature header | `X-Hub-Signature-256: sha256=<hex>` | native `X-Gitea-Signature: <bare hex>` | Verify the native header instead of depending on the compatibility layer |
| 2 | Event naming | only `X-GitHub-Event` | `X-Gitea-Event` (grouped) **plus** `X-Gitea-Event-Type` (exact) | The GitHub adapter collapses `pull_request_sync` into `pull_request`, so a rule cannot tell a new push from a review request |
| 3 | PR actions | includes `ready_for_review` | reuses `HookIssueAction`: `opened`, `closed`, `reopened`, `edited`, `deleted`, `assigned`, `unassigned`, `label_updated`, `label_cleared`, `synchronized`, `milestoned`, `demilestoned`, `reviewed`, `review_requested`, `review_request_removed` | The GitHub example rule cannot be reused as-is; there is no `ready_for_review` |

Difference 2 is the reason this package exists: only a Gitea-specific adapter can project `eventType` through to rules.

<a id="configuration"></a>
## Configuration

| Key | Meaning |
|---|---|
| `source` | Non-empty adapter instance carried to rules, such as `primary-gitea`. |
| `path` | Exact non-root pathname without trailing slash, query, or fragment. |
| `secretEnv` | Credential reference containing the Gitea webhook secret. |
| `maxBodyBytes` | Positive safe-integer ceiling for the untouched request body. |

All fields are required. The secret reference is resolved for every request, so rotation affects the next delivery without reloading the plugin.

<a id="http-contract"></a>
## HTTP contract

Only `POST application/json` is accepted (a single `charset=utf-8` parameter is tolerated). The adapter reads a bounded UTF-8 body, requires `X-Gitea-Delivery` and `X-Gitea-Event`, resolves the secret, verifies the HMAC before JSON parsing, and requires a top-level lossless-JSON object. It never logs the secret, signature, or payload.

Signature resolution:

1. `X-Gitea-Signature` — bare lowercase SHA-256 hex — is authoritative when present.
2. `X-Hub-Signature-256` — `sha256=<hex>` — is used only when the native header is absent.
3. Neither header yields `400`; a malformed digest yields `401`.

`X-Gitea-Event-Type` and `X-Gitea-Hook-Installation-Target-Type` are optional. When absent the adapter projects the grouped name as `eventType` and `unknown` as `scope`, so a stripping proxy cannot turn a valid delivery into a rejection.

| Status | Meaning |
|---|---|
| `202` | Verified JSON was dispatched in memory. |
| `400` | Required header, UTF-8, JSON, or top-level object was invalid. |
| `401` | Signature was invalid. |
| `405` | Method was not `POST`. |
| `413` | Declared or streamed body exceeded `maxBodyBytes`. |
| `415` | Media type was not `application/json`. |
| `503` | Credential or webhook runtime was unavailable. |

`202` does not state that any rule matched or that a Session was created. Gitea event-specific field validation belongs to each rule; the adapter guarantees only authenticated generic JSON.

### Projected event

```ts
interface GiteaWebhookEvent {
  readonly name: string       // X-Gitea-Event, e.g. 'pull_request'
  readonly eventType: string  // X-Gitea-Event-Type, e.g. 'pull_request_sync'
  readonly scope: string      // X-Gitea-Hook-Installation-Target-Type, or 'unknown'
  readonly payload: GiteaJsonObject
}
```

<a id="dedicated-listener-composition"></a>
## Dedicated listener composition

The normal Web profile already owns `ctx.webServer`. Mount another `dsh-host-webserver` and this adapter inside a group that isolates only `webServer`; the adapter still inherits credentials and `webhookRuntime`. The bundled example uses `127.0.0.1:3081/gitea` behind a TLS reverse proxy while the UI remains on its own port.

The overlay and rule module ship under `examples/gitea-review/`. Install this package and its `@deepseek-ai/dsh-webhook` peer into the profile before loading that installed overlay:

```sh
export DSH_GITEA_WEBHOOK_SECRET="$(openssl rand -hex 32)"
printf '%s\n' "$DSH_GITEA_WEBHOOK_SECRET"

dsh plugin --profile web add @deepseek-ai/dsh-webhook dsh-webhook-gitea
export DSH_GITEA_REVIEW_WORKSPACE=/path/to/repository
dsh web --patch "${DSH_HOME:-$HOME/.dsh}/profiles/web/node_modules/dsh-webhook-gitea/examples/gitea-review/cordis.yml"
```

The profile does not install peers automatically, which is why `@deepseek-ai/dsh-webhook` is named explicitly.

<a id="configuring-gitea"></a>
## Configuring Gitea

Create the webhook at `/<owner>/<repo>/settings/hooks`, or through the API:

```sh
curl -X POST "http://gitea.local/api/v1/repos/acme/widgets/hooks" \
  -H "Authorization: token $GITEA_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "gitea",
    "active": true,
    "events": ["pull_request"],
    "config": {
      "url": "https://hooks.example.com/gitea",
      "content_type": "json",
      "secret": "'"$DSH_GITEA_WEBHOOK_SECRET"'"
    }
  }'
```

- `content_type` must be `json`; form encoding is rejected by the adapter.
- The webhook type must be `gitea` (or `gogs`), not a chat integration.
- **Gitea blocks delivery to private addresses by default.** If the receiver is on `localhost`, a Docker bridge, or a private range, allow it explicitly, for example `[security] ALLOWED_HOST_LIST = *` (or a narrower list) in `app.ini`, otherwise Gitea records a delivery error and never reaches the adapter. Gitea 1.27 reads this option from `[security]`; older versions read it from `[webhook]`.

<a id="example-rule"></a>
## Example rule

`examples/gitea-review/gitea-review-rule.mjs` creates a read-only review Session for a Gitea pull request. Because Gitea has no `ready_for_review` action, it triggers on a **non-draft** pull request at `opened` or `synchronized`, and passes the exact `pull_request.head.sha` into the prompt. The webhook snapshot is labelled as untrusted metadata. This is an approximation of GitHub's `ready_for_review` semantics, not an equivalence.

<a id="model-experience"></a>
## Model Experience

Indirectly, through `@deepseek-ai/dsh-webhook`: this adapter contributes no prompt or tool schema; a matching rule owns the Session request and model-visible text.

#### KV Cache effect

Independent. Authentication and HTTP dispatch do not touch a model request; any new Session prefix belongs to the consuming rule and runtime.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **No TLS** — the injected development WebServer is normally loopback-only behind a TLS reverse proxy or tunnel.
- **Generic payload validation only** — rules own validation of the Gitea event fields they consume.
- **No provider acknowledgement of downstream work** — `202` precedes arbitrary rule calls and Session creation.
- **No form encoding** — Gitea must send `application/json`; `application/x-www-form-urlencoded` is rejected.
- **No deduplication** — Gitea retries re-run rules and can create duplicate Sessions.
- **Secret scope** — the webhook secret authenticates inbound data only; it grants no outbound Gitea access to rule code or the created Agent.
