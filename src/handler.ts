/** Gitea HTTP authentication, parsing, and fire-and-forget dispatch. */

import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { WebhookDeliveryId, WebhookSourceId } from '@deepseek-ai/dsh-webhook'
import type { VerifiedWebhookDelivery } from '@deepseek-ai/dsh-webhook'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { readBoundedUtf8Body, WebhookHttpError } from './body.ts'
import type { GiteaJsonObject } from './types.ts'

/** Shape of a lowercase hexadecimal SHA-256 digest. */
const HEX_SHA256 = /^[0-9a-f]{64}$/

/** Scope reported when Gitea omits its target-type header. */
const UNKNOWN_SCOPE = 'unknown'

/** Handler values validated once at plugin load. */
export interface GiteaWebhookHandlerConfig {
  readonly source: string
  readonly secretEnv: CredentialRef
  readonly maxBodyBytes: number
}

/** Read one optional header that must be unambiguous and non-empty when present. */
function optionalHeader(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name]
  if (values === undefined) return undefined
  if (values.length !== 1) throw new WebhookHttpError(400, `ambiguous ${name} header`)
  const value = values[0]
  if (value === undefined || value.trim() === '') {
    throw new WebhookHttpError(400, `empty ${name} header`)
  }
  return value
}

/** Require one unambiguous non-empty request header. */
function requiredHeader(request: IncomingMessage, name: string): string {
  const value = optionalHeader(request, name)
  if (value === undefined) throw new WebhookHttpError(400, `missing ${name} header`)
  return value
}

/**
 * Resolve the hexadecimal digest Gitea signed this body with.
 *
 * `X-Gitea-Signature` carries the bare lowercase digest and is authoritative.
 * Gitea also sends the GitHub-compatible `X-Hub-Signature-256` with a `sha256=`
 * prefix; it is accepted only when the native header is absent, so a proxy that
 * strips the compatibility header cannot change which digest is trusted.
 * @param request - incoming request carrying at least one signature header.
 * @returns the lowercase hexadecimal SHA-256 digest to compare.
 * @throws {WebhookHttpError} when no usable signature header is present.
 */
function signatureDigest(request: IncomingMessage): string {
  const native = optionalHeader(request, 'x-gitea-signature')
  if (native !== undefined) {
    const digest = native.trim().toLowerCase()
    if (!HEX_SHA256.test(digest)) throw new WebhookHttpError(401, 'invalid webhook signature')
    return digest
  }
  const compatible = optionalHeader(request, 'x-hub-signature-256')
  if (compatible !== undefined) {
    const value = compatible.trim()
    if (!value.toLowerCase().startsWith('sha256=')) {
      throw new WebhookHttpError(401, 'invalid webhook signature')
    }
    const digest = value.slice('sha256='.length).toLowerCase()
    if (!HEX_SHA256.test(digest)) throw new WebhookHttpError(401, 'invalid webhook signature')
    return digest
  }
  throw new WebhookHttpError(400, 'missing x-gitea-signature header')
}

/**
 * Compare the expected digest against the reported one in constant time.
 * @param secret - shared webhook secret resolved for this request.
 * @param body - exact decoded request body.
 * @param candidate - lowercase hexadecimal digest from the request headers.
 * @returns whether the HMAC over the body matches.
 */
function verifySignature(secret: string, body: string, candidate: string): boolean {
  const expected = Buffer.from(createHmac('sha256', secret).update(body, 'utf8').digest('hex'), 'hex')
  const reported = Buffer.from(candidate, 'hex')
  if (expected.length !== reported.length) return false
  return timingSafeEqual(expected, reported)
}

/** Whether Content-Type names JSON with at most one UTF-8 charset parameter. */
function isJsonContentType(value: string | undefined): boolean {
  if (value === undefined) return false
  const parts = value.split(';').map(part => part.trim())
  const [mediaType, parameter, ...extra] = parts
  if (mediaType?.toLowerCase() !== 'application/json') return false
  if (parameter === undefined) return true
  return extra.length === 0 && /^charset=(?:utf-8|"utf-8")$/i.test(parameter)
}

/** Send one empty or plain-text response exactly once. */
function respond(response: ServerResponse, status: number, message?: string): void {
  if (message === undefined) {
    response.writeHead(status)
    response.end()
    return
  }
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  response.end(message)
}

/** Convert a parsed value into the adapter's generic signed-object guarantee. */
function parsePayload(body: string): GiteaJsonObject {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    // JSON.parse is the only statement in the try; no other failure is normalized.
    throw new WebhookHttpError(400, 'request body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WebhookHttpError(400, 'Gitea webhook payload must be a JSON object')
  }
  const snapshot = snapshotJsonValue(parsed)
  if (snapshot === undefined) throw new WebhookHttpError(400, 'Gitea webhook payload is not lossless JSON')
  return snapshot as GiteaJsonObject
}

/**
 * Create one exact-route Gitea handler.
 * @param ctx - adapter context carrying credentials and webhook runtime.
 * @param config - validated source, credential reference, and body ceiling.
 * @returns an HTTP handler that answers after in-memory dispatch, never rule settlement.
 */
export function createGiteaWebhookHandler(
  ctx: Context,
  config: GiteaWebhookHandlerConfig,
): WebRoute['handler'] {
  return async (request, response) => {
    try {
      if (request.method !== 'POST') {
        response.setHeader('allow', 'POST')
        throw new WebhookHttpError(405, 'method not allowed')
      }
      if (!isJsonContentType(request.headers['content-type'])) {
        throw new WebhookHttpError(415, 'content type must be application/json')
      }
      const body = await readBoundedUtf8Body(request, config.maxBodyBytes)
      const candidate = signatureDigest(request)
      const deliveryId = requiredHeader(request, 'x-gitea-delivery')
      const eventName = requiredHeader(request, 'x-gitea-event')
      // Older builds and stripping proxies may omit the exact trigger; the
      // grouped name is then the only honest value to project.
      const eventType = optionalHeader(request, 'x-gitea-event-type')?.trim() ?? eventName
      const scope = optionalHeader(request, 'x-gitea-hook-installation-target-type')?.trim() ?? UNKNOWN_SCOPE
      const credential = await ctx.credentials.resolve(config.secretEnv)
      if (credential === undefined || credential.value === '') {
        throw new WebhookHttpError(503, 'Gitea webhook secret is unavailable')
      }
      if (!verifySignature(credential.value, body, candidate)) {
        throw new WebhookHttpError(401, 'invalid webhook signature')
      }
      const payload = parsePayload(body)
      const delivery: VerifiedWebhookDelivery<'gitea'> = {
        kind: 'gitea',
        source: WebhookSourceId(config.source),
        deliveryId: WebhookDeliveryId(deliveryId),
        event: { name: eventName, eventType, scope, payload },
        receivedAt: Date.now(),
      }
      try {
        ctx.webhookRuntime.dispatch(delivery)
      } catch {
        ctx.logger.warn('webhook-gitea: dispatch unavailable')
        throw new WebhookHttpError(503, 'webhook runtime is unavailable')
      }
      respond(response, 202)
    } catch (error: unknown) {
      if (error instanceof WebhookHttpError) {
        respond(response, error.status, error.message)
        return
      }
      ctx.logger.warn('webhook-gitea: request failed')
      respond(response, 503, 'webhook ingress is unavailable')
    }
  }
}
