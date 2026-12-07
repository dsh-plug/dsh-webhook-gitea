/** Gitea event values projected after signature verification. */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Signed Gitea JSON object. Event-specific field validation belongs to each rule. */
export type GiteaJsonObject = { readonly [key: string]: JsonValue }

/**
 * Provider event supplied to `WebhookRule<'gitea'>`.
 *
 * Gitea publishes two event dimensions, and both survive to the rule:
 * `name` is the grouped name from `X-Gitea-Event` (for example `pull_request`),
 * while `eventType` is the exact trigger from `X-Gitea-Event-Type` (for example
 * `pull_request_sync` or `pull_request_review_approved`). Rules that need the
 * precise trigger must read `eventType`; `name` alone collapses them.
 */
export interface GiteaWebhookEvent {
  /** Grouped `X-Gitea-Event` name such as `pull_request`. */
  readonly name: string
  /** Exact `X-Gitea-Event-Type` value such as `pull_request_sync`. */
  readonly eventType: string
  /** `X-Gitea-Hook-Installation-Target-Type`, or `unknown` when absent. */
  readonly scope: string
  /** Signed JSON object exactly as parsed from the request body. */
  readonly payload: GiteaJsonObject
}

declare module '@deepseek-ai/dsh-webhook' {
  interface WebhookEventMap {
    gitea: GiteaWebhookEvent
  }
}
