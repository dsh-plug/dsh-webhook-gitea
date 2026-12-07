import { createHmac } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createGiteaWebhookHandler } from '../src/handler.ts'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => { resolve() })
  })))
})

/** One mutable fake for credential rotation and dispatch observation. */
function fakeContext(secret = 'fixture-secret'): {
  ctx: Context
  dispatch: ReturnType<typeof vi.fn>
  setSecret(value: string | undefined): void
  warnings: ReturnType<typeof vi.fn>
} {
  let current = secret as string | undefined
  const dispatch = vi.fn()
  const warnings = vi.fn()
  return {
    ctx: {
      credentials: {
        resolve: async () => current === undefined ? undefined : { value: current, source: 'environment' },
      },
      webhookRuntime: { dispatch },
      logger: { warn: warnings },
    } as unknown as Context,
    dispatch,
    setSecret(value) { current = value },
    warnings,
  }
}

/** Start a real Node server around the package-owned route handler. */
async function serve(ctx: Context, maxBodyBytes = 4096): Promise<string> {
  const handler = createGiteaWebhookHandler(ctx, {
    source: 'primary',
    secretEnv: credentialRef('DSH_GITEA_WEBHOOK_SECRET'),
    maxBodyBytes,
  })
  const server = createServer((request, response) => { void handler(request, response) })
  servers.push(server)
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  return `http://127.0.0.1:${String(port)}`
}

/** Bare lowercase HMAC-SHA256 digest, exactly as Gitea signs a body. */
function digest(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex')
}

/** Gitea-shaped delivery headers, with per-test overrides. */
function headers(
  secret: string,
  body: string,
  overrides: Record<string, string | string[]> = {},
): Record<string, string | string[]> {
  return {
    'content-type': 'application/json',
    'x-gitea-signature': digest(secret, body),
    'x-gitea-delivery': 'delivery-1',
    'x-gitea-event': 'pull_request',
    'x-gitea-event-type': 'pull_request_sync',
    'x-gitea-hook-installation-target-type': 'repository',
    ...overrides,
  }
}

/** One HTTP reply. */
interface Reply {
  readonly status: number
  readonly text: string
}

/** Send one request, allowing duplicate header lines. */
function send(
  base: string,
  options: {
    method?: string
    body?: string
    headers?: Record<string, string | string[]>
  } = {},
): Promise<Reply> {
  const url = new URL(base)
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: url.hostname,
      port: url.port,
      method: options.method ?? 'POST',
      path: '/',
      headers: options.headers ?? {},
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(chunk as Buffer))
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
      })
    })
    request.on('error', reject)
    if (options.body !== undefined) request.write(options.body)
    request.end()
  })
}

const payload = {
  action: 'synchronized',
  number: 7,
  pull_request: {
    draft: false,
    title: 'Add Gitea adapter',
    html_url: 'http://gitea.local/acme/widgets/pulls/7',
    user: { login: 'dev' },
    head: { ref: 'feat/gitea', sha: 'a'.repeat(40) },
    base: { ref: 'main', sha: 'b'.repeat(40) },
  },
  repository: { full_name: 'acme/widgets', html_url: 'http://gitea.local/acme/widgets' },
  sender: { login: 'dev' },
}
const body = JSON.stringify(payload)

describe('Gitea webhook handler', () => {
  it('accepts a native-signature delivery and dispatches the projected event', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)

    const reply = await send(base, { body, headers: headers('fixture-secret', body) })

    expect(reply.status).toBe(202)
    expect(reply.text).toBe('')
    expect(test.dispatch).toHaveBeenCalledOnce()
    const delivery = test.dispatch.mock.calls[0]?.[0]
    expect(delivery).toMatchObject({
      kind: 'gitea',
      source: 'primary',
      deliveryId: 'delivery-1',
      event: {
        name: 'pull_request',
        eventType: 'pull_request_sync',
        scope: 'repository',
        payload,
      },
    })
    expect(Number.isSafeInteger(delivery.receivedAt)).toBe(true)
  })

  it('accepts the GitHub-compatible signature header when the native one is absent', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    const hub = `sha256=${digest('fixture-secret', body)}`
    const delivered = headers('fixture-secret', body, {
      'x-hub-signature-256': hub,
      'x-gitea-signature': undefined as never,
    })
    delete delivered['x-gitea-signature']

    const reply = await send(base, { body, headers: delivered })

    expect(reply.status).toBe(202)
    expect(test.dispatch).toHaveBeenCalledOnce()
  })

  it('treats the native signature as authoritative over the compatible header', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    const delivered = headers('fixture-secret', body, {
      'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
    })

    const reply = await send(base, { body, headers: delivered })

    expect(reply.status).toBe(202)
  })

  it('rejects a malformed native signature even when the compatible header is valid', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    const delivered = headers('fixture-secret', body, {
      'x-gitea-signature': 'not-a-digest',
      'x-hub-signature-256': `sha256=${digest('fixture-secret', body)}`,
    })

    const reply = await send(base, { body, headers: delivered })

    expect(reply.status).toBe(401)
    expect(test.dispatch).not.toHaveBeenCalled()
  })

  it('rejects a signature made with a different secret', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)

    const reply = await send(base, { body, headers: headers('other-secret', body) })

    expect(reply.status).toBe(401)
    expect(test.dispatch).not.toHaveBeenCalled()
  })

  it('requires some signature header', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    const delivered = headers('fixture-secret', body)
    delete delivered['x-gitea-signature']

    const reply = await send(base, { body, headers: delivered })

    expect(reply.status).toBe(400)
    expect(reply.text).toMatch(/x-gitea-signature/)
    expect(test.dispatch).not.toHaveBeenCalled()
  })

  it.each(['x-gitea-delivery', 'x-gitea-event'] as const)('requires the %s header', async (name) => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    const delivered = headers('fixture-secret', body)
    delete delivered[name]

    const reply = await send(base, { body, headers: delivered })

    expect(reply.status).toBe(400)
    expect(reply.text).toMatch(new RegExp(name))
    expect(test.dispatch).not.toHaveBeenCalled()
  })

  it('rejects a repeated delivery header', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    const delivered = headers('fixture-secret', body, {
      'x-gitea-delivery': ['delivery-1', 'delivery-2'],
    })

    const reply = await send(base, { body, headers: delivered })

    expect(reply.status).toBe(400)
    expect(test.dispatch).not.toHaveBeenCalled()
  })

  it('rejects a non-POST method and advertises the allowed one', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)

    const reply = await send(base, { method: 'GET', headers: { accept: 'application/json' } })

    expect(reply.status).toBe(405)
  })

  it.each(['text/plain', 'application/x-www-form-urlencoded', 'application/json; charset=latin1'])(
    'rejects the %s media type',
    async (contentType) => {
      const test = fakeContext()
      const base = await serve(test.ctx)

      const reply = await send(base, {
        body,
        headers: headers('fixture-secret', body, { 'content-type': contentType }),
      })

      expect(reply.status).toBe(415)
    },
  )

  it('accepts an explicit UTF-8 charset parameter', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)

    const reply = await send(base, {
      body,
      headers: headers('fixture-secret', body, { 'content-type': 'application/json; charset=utf-8' }),
    })

    expect(reply.status).toBe(202)
  })

  it('rejects a body that is not JSON', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    const malformed = 'not json at all'

    const reply = await send(base, {
      body: malformed,
      headers: headers('fixture-secret', malformed),
    })

    expect(reply.status).toBe(400)
    expect(reply.text).toMatch(/valid JSON/)
    expect(test.dispatch).not.toHaveBeenCalled()
  })

  it.each(['[1,2,3]', 'null', '"text"', '42'])('rejects the non-object top-level payload %s', async (text) => {
    const test = fakeContext()
    const base = await serve(test.ctx)

    const reply = await send(base, { body: text, headers: headers('fixture-secret', text) })

    expect(reply.status).toBe(400)
    expect(test.dispatch).not.toHaveBeenCalled()
  })

  it('rejects a body above the ceiling', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx, 32)

    const reply = await send(base, { body, headers: headers('fixture-secret', body) })

    expect(reply.status).toBe(413)
    expect(test.dispatch).not.toHaveBeenCalled()
  })

  it('reports 503 when the secret is unavailable', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    test.setSecret(undefined)

    const reply = await send(base, { body, headers: headers('fixture-secret', body) })

    expect(reply.status).toBe(503)
    expect(test.dispatch).not.toHaveBeenCalled()
  })

  it('reports 503 when the webhook runtime refuses the delivery', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    test.dispatch.mockImplementation(() => { throw new Error('closing') })

    const reply = await send(base, { body, headers: headers('fixture-secret', body) })

    expect(reply.status).toBe(503)
  })

  it('reports 503 without leaking request data when an unexpected failure occurs', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    test.ctx.credentials.resolve = async () => { throw new Error('keyring exploded') }

    const reply = await send(base, { body, headers: headers('fixture-secret', body) })

    expect(reply.status).toBe(503)
    expect(reply.text).toBe('webhook ingress is unavailable')
    for (const call of test.warnings.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('fixture-secret')
    }
  })

  it('honours a rotated secret on the next delivery', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)

    expect((await send(base, { body, headers: headers('fixture-secret', body) })).status).toBe(202)
    test.setSecret('rotated-secret')
    expect((await send(base, { body, headers: headers('fixture-secret', body) })).status).toBe(401)
    expect((await send(base, { body, headers: headers('rotated-secret', body) })).status).toBe(202)
    expect(test.dispatch).toHaveBeenCalledTimes(2)
  })

  it('falls back to the grouped event name when the exact trigger header is absent', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    const delivered = headers('fixture-secret', body)
    delete delivered['x-gitea-event-type']

    const reply = await send(base, { body, headers: delivered })

    expect(reply.status).toBe(202)
    expect(test.dispatch.mock.calls[0]?.[0]).toMatchObject({
      event: { name: 'pull_request', eventType: 'pull_request', scope: 'repository' },
    })
  })

  it('records unknown scope when the target-type header is absent', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    const delivered = headers('fixture-secret', body)
    delete delivered['x-gitea-hook-installation-target-type']

    const reply = await send(base, { body, headers: delivered })

    expect(reply.status).toBe(202)
    expect(test.dispatch.mock.calls[0]?.[0]).toMatchObject({ event: { scope: 'unknown' } })
  })

  it('answers 202 before any rule can settle', async () => {
    const test = fakeContext()
    const base = await serve(test.ctx)
    let released: (() => void) | undefined
    test.dispatch.mockImplementation(() => new Promise<void>(resolve => { released = resolve }))

    const reply = await send(base, { body, headers: headers('fixture-secret', body) })

    expect(reply.status).toBe(202)
    released?.()
  })
})
