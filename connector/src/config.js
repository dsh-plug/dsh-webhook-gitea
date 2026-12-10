/**
 * Connector configuration store.
 *
 * The wizard writes here rather than into the profile's patch file: a profile
 * edit restarts the plugin row, which would tear down the HTTP route answering
 * the very request that saved the change. Secrets never land in this file —
 * they are written through `ctx.credentials.set()`.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Directory under the harness home that holds this plugin's state. */
const FILE_MODE = 0o600
const DIR_MODE = 0o700

/** Empty configuration; every field is optional until the wizard sets it. */
export function emptyConfig() {
  return {
    version: 1,
    baseUrl: '',
    publicBaseUrl: '',
    listen: { host: '127.0.0.1', port: 3081, path: '/gitea' },
    mappings: [],
    hooks: [],
    reviews: [],
  }
}

/** Normalise one mapping so the rule and the UI agree on its shape. */
export function normalizeMapping(input) {
  const match = input?.match ?? {}
  const kind = match.kind === 'org' ? 'org' : (match.kind === 'user' ? 'user' : 'repo')
  const value = String(match.value ?? '').trim()
  return {
    id: String(input?.id ?? `${kind}:${value}`),
    enabled: input?.enabled !== false,
    match: { kind, value },
    workspaceTemplate: String(input?.workspaceTemplate ?? '').trim(),
    agentPreset: String(input?.agentPreset ?? 'standard').trim(),
    permissionPreset: String(input?.permissionPreset ?? 'read-only').trim(),
    events: Array.isArray(input?.events) && input.events.length > 0
      ? input.events.map(String)
      : ['pull_request'],
    actions: Array.isArray(input?.actions) ? input.actions.map(String) : [],
    onlyNonDraft: input?.onlyNonDraft !== false,
    commentOnPr: input?.commentOnPr !== false,
    promptTemplate: typeof input?.promptTemplate === 'string' ? input.promptTemplate : '',
  }
}

/** Coerce arbitrary input into a complete, saveable configuration. */
export function normalizeConfig(input) {
  const base = emptyConfig()
  const source = input ?? {}
  const listen = source.listen ?? {}
  return {
    version: 1,
    baseUrl: String(source.baseUrl ?? '').trim(),
    publicBaseUrl: String(source.publicBaseUrl ?? '').trim(),
    listen: {
      host: String(listen.host ?? base.listen.host).trim() || base.listen.host,
      port: Number.isInteger(listen.port) ? listen.port : base.listen.port,
      path: String(listen.path ?? base.listen.path).trim() || base.listen.path,
    },
    mappings: Array.isArray(source.mappings) ? source.mappings.map(normalizeMapping) : [],
    hooks: Array.isArray(source.hooks) ? source.hooks : [],
    reviews: Array.isArray(source.reviews) ? source.reviews : [],
  }
}

/**
 * Resolve the configuration path.
 * @param dshHome - harness home directory.
 */
export function configPath(dshHome) {
  return join(dshHome, 'gitea-connector', 'config.json')
}

/**
 * Create one file-backed store.
 * @param dshHome - harness home directory.
 */
export function createStore(dshHome) {
  const path = configPath(dshHome)
  let cache

  function read() {
    if (cache !== undefined) return cache
    try {
      cache = normalizeConfig(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
      cache = emptyConfig()
    }
    return cache
  }

  function write(next) {
    const normalized = normalizeConfig(next)
    mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE })
    const temp = `${path}.tmp`
    writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: FILE_MODE })
    renameSync(temp, path)
    cache = normalized
    return normalized
  }

  return {
    path,
    read,
    /** Merge a partial patch over the current configuration. */
    merge(patch) {
      const current = read()
      return write({ ...current, ...patch })
    },
    replace: write,
    /** Drop the in-memory copy so the next read hits disk. */
    invalidate() { cache = undefined },
  }
}
