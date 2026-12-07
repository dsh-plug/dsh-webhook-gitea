/**
 * Gitea connector — Host half.
 *
 * Responsibilities:
 *   1. Own the connector configuration and the Gitea access token.
 *   2. Serve the wizard's same-origin API at `/gitea-connector/api/**`.
 *   3. Create, update, test, and delete Gitea webhooks on the user's behalf.
 *   4. Register the one config-driven webhook rule that turns matched Gitea
 *      deliveries into Sessions.
 *
 * The access token and the webhook secret live in the credential service and
 * are never returned to the browser.
 */

import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { WebhookRuleId } from '@deepseek-ai/dsh-webhook'
import { createStore } from './config.js'
import { mappingMatches, sessionRequestFor, substitute } from './rule.js'
import { GiteaError, createGiteaClient, normalizeBaseUrl } from './gitea.js'

export const name = 'gitea-connector'

/** Host services needed before the routes and the rule can register. */
export const inject = ['webServer', 'webhookRuntime', 'credentials']

/** Same-origin API prefix the browser half calls. */
export const ROUTE_PREFIX = '/gitea-connector/api'

/** Credential reference names this connector owns. */
const TOKEN_REF = credentialRef('DSH_GITEA_TOKEN')
const SECRET_REF = credentialRef('DSH_GITEA_WEBHOOK_SECRET')

/** Request body ceiling for the wizard's JSON calls. */
const MAX_BODY_BYTES = 256 * 1024

/**
 * Register the configuration-driven rule.
 * @param ctx - plugin context.
 * @param store - configuration store.
 */
function registerRule(ctx, store) {
  ctx.effect(() => ctx.webhookRuntime.register({
    id: WebhookRuleId('gitea-connector-rule'),
    kind: 'gitea',
    run(delivery, signal) {
      const config = store.read()
      const event = delivery.event
      const payload = event.payload ?? {}
      const fullName = payload.repository?.full_name
      if (typeof fullName !== 'string' || !fullName.includes('/')) return null
      signal.throwIfAborted()

      const owner = fullName.slice(0, fullName.indexOf('/'))
      const repo = fullName.slice(fullName.indexOf('/') + 1)
      const mapping = config.mappings.find(candidate => mappingMatches(candidate, owner, fullName, event))
      if (mapping === undefined) return null

      const workspace = substitute(mapping.workspaceTemplate, { owner, repo, full_name: fullName })
      if (workspace === '' || !existsSync(workspace) || !statSync(workspace).isDirectory()) {
        ctx.logger?.warn?.(`gitea-connector: workspace for ${fullName} is missing: ${workspace || '(unset template)'}`)
        return null
      }

      const pr = payload.pull_request
      const values = {
        owner,
        repo,
        full_name: fullName,
        event: event.name,
        event_type: event.eventType,
        eventtype: event.eventType,
        action: payload.action,
        number: payload.number,
        url: pr?.html_url,
        head_sha: pr?.head?.sha,
        title: pr?.title,
        author: pr?.user?.login,
        workspace,
        metadata: {
          provider: 'gitea',
          repository: fullName,
          event: event.name,
          eventType: event.eventType,
          action: payload.action,
          number: payload.number,
          sender: payload.sender?.login,
          headSha: pr?.head?.sha,
          baseRef: pr?.base?.ref,
          headRef: pr?.head?.ref,
          deliveryId: delivery.deliveryId,
          mappingId: mapping.id,
        },
      }

      return sessionRequestFor(mapping, event, values)
    },
  }), 'gitea-connector: rule')
}

/** Read and parse one bounded JSON request body. */
async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new GiteaError(413, 'request body is too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new GiteaError(400, 'request body is not valid JSON')
  }
}

/** Write one JSON response. */
function sendJson(response, status, payload) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(payload))
}

/** Describe one credential without exposing it. */
async function describe(ctx, ref) {
  const info = await ctx.credentials.describe(ref)
  return { configured: info.configured === true, masked: info.masked }
}

/** Read the stored webhook secret, generating and persisting one when absent. */
async function ensureSecret(ctx) {
  const existing = await ctx.credentials.resolve(SECRET_REF)
  if (existing !== undefined && existing.value !== '') return existing.value
  const generated = randomBytes(32).toString('hex')
  await ctx.credentials.set(SECRET_REF, generated)
  return generated
}

/**
 * Build the wizard API handler.
 * @param ctx - plugin context.
 * @param store - configuration store.
 * @param gitea - Gitea client.
 */
function createApiHandler(ctx, store, gitea) {
  /** The payload Gitea needs for one mapping's webhook. */
  function hookPayload(config, mapping, secret) {
    const base = config.publicBaseUrl !== '' ? config.publicBaseUrl : config.baseUrl
    if (base === '') throw new GiteaError(400, 'Set a public base URL before installing a webhook')
    const url = `${base.replace(/\/+$/, '')}${config.listen.path}`
    return {
      url,
      payload: {
        type: 'gitea',
        active: true,
        events: mapping.events,
        config: {
          url,
          content_type: 'json',
          secret,
          http_method: 'post',
        },
      },
    }
  }

  /** Remember which Gitea hook id belongs to which mapping. */
  function recordHook(config, entry) {
    const hooks = config.hooks.filter(hook => hook.mappingId !== entry.mappingId)
    hooks.push(entry)
    return store.merge({ hooks })
  }

  return async (request, response) => {
    // WebRoute handlers receive only (request, response); the URL is parsed here.
    const url = new URL(request.url ?? '/', 'http://localhost')
    const route = `${request.method} ${url.pathname.slice(ROUTE_PREFIX.length)}`
    try {
      switch (route) {
        case 'GET /config': {
          const config = store.read()
          return sendJson(response, 200, {
            ok: true,
            config,
            credentials: {
              token: await describe(ctx, TOKEN_REF),
              secret: await describe(ctx, SECRET_REF),
            },
            storePath: store.path,
          })
        }

        case 'PUT /config': {
          const body = await readJson(request)
          if (typeof body.token === 'string' && body.token.trim() !== '') {
            await ctx.credentials.set(TOKEN_REF, body.token.trim())
          }
          if (body.clearToken === true) await ctx.credentials.unset(TOKEN_REF)
          const patch = {}
          if (body.baseUrl !== undefined) patch.baseUrl = normalizeBaseUrl(body.baseUrl)
          if (body.publicBaseUrl !== undefined) patch.publicBaseUrl = String(body.publicBaseUrl).trim()
          if (body.mappings !== undefined) patch.mappings = body.mappings
          const config = store.merge(patch)
          return sendJson(response, 200, {
            ok: true,
            config,
            credentials: {
              token: await describe(ctx, TOKEN_REF),
              secret: await describe(ctx, SECRET_REF),
            },
          })
        }

        case 'POST /connection/test': {
          const body = await readJson(request)
          const baseUrl = normalizeBaseUrl(body.baseUrl !== undefined ? body.baseUrl : store.read().baseUrl)
          if (typeof body.token === 'string' && body.token.trim() !== '') {
            await ctx.credentials.set(TOKEN_REF, body.token.trim())
          }
          const version = await gitea.version(baseUrl)
          const user = await gitea.currentUser(baseUrl)
          return sendJson(response, 200, {
            ok: true,
            baseUrl,
            version: version?.version ?? 'unknown',
            user: { login: user?.login, isAdmin: user?.is_admin === true },
          })
        }

        case 'GET /orgs': {
          const config = store.read()
          const orgs = await gitea.listOrgs(config.baseUrl)
          return sendJson(response, 200, {
            ok: true,
            orgs: (orgs ?? []).map(org => ({ id: org.id, name: org.username, fullName: org.full_name })),
          })
        }

        case 'GET /repos': {
          const config = store.read()
          const query = url.searchParams.get('q') ?? ''
          const result = await gitea.searchRepos(config.baseUrl, query)
          const repos = (result?.data ?? []).map(repo => ({
            id: repo.id,
            fullName: repo.full_name,
            owner: repo.owner?.login,
            private: repo.private === true,
            htmlUrl: repo.html_url,
          }))
          return sendJson(response, 200, { ok: true, repos })
        }

        case 'POST /hooks/install': {
          const body = await readJson(request)
          const config = store.read()
          const mapping = config.mappings.find(candidate => candidate.id === body.mappingId)
          if (mapping === undefined) throw new GiteaError(404, `no mapping with id ${String(body.mappingId)}`)
          if (mapping.match.value === '') throw new GiteaError(400, 'mapping has no repository or organization')

          // A fixed template must already resolve; a placeholder one is resolved per delivery.
          const template = mapping.workspaceTemplate.trim()
          if (template === '') throw new GiteaError(400, '请先填写本地工作区模板')
          if (!template.includes('{') && (!existsSync(template) || !statSync(template).isDirectory())) {
            throw new GiteaError(400, `本地工作区目录不存在：${template}`)
          }

          const scope = mapping.match.kind
          if (scope === 'org' && !(await gitea.isOrganization(config.baseUrl, mapping.match.value))) {
            throw new GiteaError(
              400,
              `「${mapping.match.value}」不是组织。如果它是用户账号，请把匹配范围改成「用户」。`,
            )
          }

          const secret = await ensureSecret(ctx)
          const { url: hookUrl, payload } = hookPayload(config, mapping, secret)
          const existing = config.hooks.find(hook => hook.mappingId === mapping.id)
          const edit = existing?.hookId !== undefined

          let hook
          if (scope === 'org') {
            hook = edit
              ? await gitea.editOrgHook(config.baseUrl, mapping.match.value, existing.hookId, payload)
              : await gitea.createOrgHook(config.baseUrl, mapping.match.value, payload)
          } else if (scope === 'user') {
            hook = edit
              ? await gitea.editUserHook(config.baseUrl, existing.hookId, payload)
              : await gitea.createUserHook(config.baseUrl, payload)
          } else {
            const owner = mapping.match.value.slice(0, mapping.match.value.indexOf('/'))
            const repo = mapping.match.value.slice(mapping.match.value.indexOf('/') + 1)
            hook = edit
              ? await gitea.editRepoHook(config.baseUrl, owner, repo, existing.hookId, payload)
              : await gitea.createRepoHook(config.baseUrl, owner, repo, payload)
          }

          const next = recordHook(config, {
            mappingId: mapping.id,
            scope,
            target: mapping.match.value,
            hookId: hook?.id,
            url: hookUrl,
            createdAt: Date.now(),
          })
          return sendJson(response, 200, { ok: true, hook, config: next })
        }

        case 'POST /hooks/test': {
          const body = await readJson(request)
          const config = store.read()
          const hook = config.hooks.find(candidate => candidate.mappingId === body.mappingId)
          if (hook?.hookId === undefined) throw new GiteaError(404, 'install the webhook before sending a test delivery')
          if (hook.scope === 'org') {
            await gitea.testOrgHook(config.baseUrl, hook.target, hook.hookId)
          } else if (hook.scope === 'user') {
            await gitea.testUserHook(config.baseUrl, hook.hookId)
          } else {
            const owner = hook.target.slice(0, hook.target.indexOf('/'))
            const repo = hook.target.slice(hook.target.indexOf('/') + 1)
            await gitea.testRepoHook(config.baseUrl, owner, repo, hook.hookId)
          }
          return sendJson(response, 200, { ok: true })
        }

        case 'DELETE /hooks': {
          const body = await readJson(request)
          const config = store.read()
          const hook = config.hooks.find(candidate => candidate.mappingId === body.mappingId)
          if (hook?.hookId !== undefined) {
            try {
              if (hook.scope === 'org') {
                await gitea.deleteOrgHook(config.baseUrl, hook.target, hook.hookId)
              } else if (hook.scope === 'user') {
                await gitea.deleteUserHook(config.baseUrl, hook.hookId)
              } else {
                const owner = hook.target.slice(0, hook.target.indexOf('/'))
                const repo = hook.target.slice(hook.target.indexOf('/') + 1)
                await gitea.deleteRepoHook(config.baseUrl, owner, repo, hook.hookId)
              }
            } catch (error) {
              if (!(error instanceof GiteaError) || error.status !== 404) throw error
            }
          }
          const next = store.merge({ hooks: config.hooks.filter(candidate => candidate.mappingId !== body.mappingId) })
          return sendJson(response, 200, { ok: true, config: next })
        }

        case 'POST /workspace/check': {
          const body = await readJson(request)
          const templates = Array.isArray(body.templates) ? body.templates : []
          const results = templates.map(entry => {
            const template = String(entry?.template ?? '').trim()
            if (template === '') {
              return { id: entry?.id, ready: false, templated: false, reason: '未填写工作区路径' }
            }
            if (template.includes('{')) {
              return { id: entry?.id, ready: true, templated: true, reason: '含占位符，按事件解析' }
            }
            if (!existsSync(template)) return { id: entry?.id, ready: false, templated: false, reason: '目录不存在' }
            if (!statSync(template).isDirectory()) return { id: entry?.id, ready: false, templated: false, reason: '不是目录' }
            return { id: entry?.id, ready: true, templated: false, reason: '就绪' }
          })
          return sendJson(response, 200, { ok: true, results })
        }

        case 'POST /workspace/list': {
          const body = await readJson(request)
          const target = String(body.path ?? '').trim() || homedir()
          if (!target.startsWith('/')) throw new GiteaError(400, '目录路径必须是绝对路径')
          let entries
          try {
            entries = readdirSync(target, { withFileTypes: true })
          } catch (error) {
            throw new GiteaError(400, `无法读取目录：${error.message}`)
          }
          const directories = entries
            .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
            .map(entry => ({ name: entry.name, path: join(target, entry.name) }))
            .sort((a, b) => a.name.localeCompare(b.name))
          return sendJson(response, 200, {
            ok: true,
            path: target,
            parent: dirname(target) === target ? null : dirname(target),
            home: homedir(),
            directories,
          })
        }

        case 'POST /workspace/create': {
          const body = await readJson(request)
          const target = String(body.path ?? '').trim()
          if (!target.startsWith('/')) throw new GiteaError(400, '工作区路径必须是绝对路径')
          if (target.split('/').includes('..')) throw new GiteaError(400, '工作区路径不能包含 ..')
          mkdirSync(target, { recursive: true })
          return sendJson(response, 200, { ok: true, path: target })
        }

        case 'POST /secret/rotate': {
          const generated = randomBytes(32).toString('hex')
          await ctx.credentials.set(SECRET_REF, generated)
          return sendJson(response, 200, {
            ok: true,
            note: 'Reinstall each webhook so Gitea receives the new secret',
            secret: await describe(ctx, SECRET_REF),
          })
        }

        default:
          return sendJson(response, 404, { ok: false, error: { code: 'not-found', message: `no route for ${route}` } })
      }
    } catch (error) {
      const status = error instanceof GiteaError ? error.status : 500
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`gitea-connector: ${route} failed: ${message}`)
      return sendJson(response, status, { ok: false, error: { code: 'request-failed', message } })
    }
  }
}

export function apply(ctx) {
  const dshHome = process.env.DSH_HOME ?? `${homedir()}/.dsh`
  const store = createStore(dshHome)
  const gitea = createGiteaClient({
    token: async () => (await ctx.credentials.resolve(TOKEN_REF))?.value,
  })
  const handler = createApiHandler(ctx, store, gitea)

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler }),
    'gitea-connector: api',
  )
  registerRule(ctx, store)

  ctx.logger?.info?.(`gitea-connector: api at ${ROUTE_PREFIX}, config at ${store.path}`)
}
