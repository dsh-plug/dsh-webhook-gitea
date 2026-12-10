/**
 * Gitea API client for the connector's Host half.
 *
 * The access token lives only here; it is resolved per operation from the
 * credential service and never returned to the browser.
 */

/** One failure carrying an HTTP-ish status the UI can render. */
export class GiteaError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'GiteaError'
    this.status = status
  }
}

/** Normalise a base URL and reject anything that is not http(s). */
export function normalizeBaseUrl(value) {
  const text = String(value ?? '').trim()
  if (text === '') throw new GiteaError(400, 'Gitea base URL is required')
  let url
  try {
    url = new URL(text)
  } catch {
    throw new GiteaError(400, 'Gitea base URL is not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new GiteaError(400, 'Gitea base URL must use http or https')
  }
  return url.origin + url.pathname.replace(/\/+$/, '')
}

/**
 * Create one Gitea API facade.
 * @param options.token - resolves the current access token, or undefined.
 * @param options.timeoutMs - per-request timeout.
 */
export function createGiteaClient(options) {
  const timeoutMs = options.timeoutMs ?? 15000

  async function request(baseUrl, method, path, body) {
    const token = await options.token()
    if (token === undefined || token === '') {
      throw new GiteaError(401, 'Gitea access token is not configured')
    }
    const url = `${normalizeBaseUrl(baseUrl)}/api/v1${path}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(url, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `token ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let parsed
      try { parsed = text === '' ? undefined : JSON.parse(text) } catch { parsed = text }
      if (!response.ok) {
        const detail = typeof parsed === 'object' && parsed !== null
          ? (parsed.message ?? parsed.error ?? '')
          : String(parsed ?? '')
        throw new GiteaError(response.status, `${method} ${path} failed (${response.status})${detail === '' ? '' : `: ${detail}`}`)
      }
      return parsed
    } catch (error) {
      if (error instanceof GiteaError) throw error
      if (error.name === 'AbortError') throw new GiteaError(504, `${method} ${path} timed out`)
      throw new GiteaError(502, `${method} ${path} failed: ${error.message}`)
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    /** Server version, used as the cheapest connectivity probe. */
    version: baseUrl => request(baseUrl, 'GET', '/version'),
    /** The account the token belongs to, plus its scopes' reach. */
    currentUser: baseUrl => request(baseUrl, 'GET', '/user'),
    /** Search repositories the token can see. */
    searchRepos: (baseUrl, query, limit = 30) =>
      request(baseUrl, 'GET', `/repos/search?q=${encodeURIComponent(query)}&limit=${limit}`),
    /** Organizations the token can see. */
    listOrgs: (baseUrl, limit = 50) =>
      request(baseUrl, 'GET', `/user/orgs?limit=${limit}`),
    /** Webhooks on one repository. */
    listRepoHooks: (baseUrl, owner, repo) =>
      request(baseUrl, 'GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/hooks`),
    /** Create a webhook on one repository. */
    createRepoHook: (baseUrl, owner, repo, payload) =>
      request(baseUrl, 'POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/hooks`, payload),
    /** Update one repository webhook. */
    editRepoHook: (baseUrl, owner, repo, id, payload) =>
      request(baseUrl, 'PATCH', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/hooks/${id}`, payload),
    /** Delete one repository webhook. */
    deleteRepoHook: (baseUrl, owner, repo, id) =>
      request(baseUrl, 'DELETE', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/hooks/${id}`),
    /** Webhooks on one organization. */
    listOrgHooks: (baseUrl, org) =>
      request(baseUrl, 'GET', `/orgs/${encodeURIComponent(org)}/hooks`),
    /** Create a webhook on one organization. */
    createOrgHook: (baseUrl, org, payload) =>
      request(baseUrl, 'POST', `/orgs/${encodeURIComponent(org)}/hooks`, payload),
    /** Update one organization webhook. */
    editOrgHook: (baseUrl, org, id, payload) =>
      request(baseUrl, 'PATCH', `/orgs/${encodeURIComponent(org)}/hooks/${id}`, payload),
    /** Delete one organization webhook. */
    deleteOrgHook: (baseUrl, org, id) =>
      request(baseUrl, 'DELETE', `/orgs/${encodeURIComponent(org)}/hooks/${id}`),
    /** Webhooks owned by the authenticated user (every repository it owns). */
    listUserHooks: baseUrl =>
      request(baseUrl, 'GET', '/user/hooks'),
    /** Create a user-scope webhook. */
    createUserHook: (baseUrl, payload) =>
      request(baseUrl, 'POST', '/user/hooks', payload),
    /** Update one user-scope webhook. */
    editUserHook: (baseUrl, id, payload) =>
      request(baseUrl, 'PATCH', `/user/hooks/${id}`, payload),
    /** Delete one user-scope webhook. */
    deleteUserHook: (baseUrl, id) =>
      request(baseUrl, 'DELETE', `/user/hooks/${id}`),
    /** Ask Gitea to send one test delivery from a user-scope hook. */
    testUserHook: (baseUrl, id) =>
      request(baseUrl, 'POST', `/user/hooks/${id}/tests`),
    /** Whether a login belongs to an organization. */
    async isOrganization(baseUrl, name) {
      try {
        await request(baseUrl, 'GET', `/orgs/${encodeURIComponent(name)}`)
        return true
      } catch (error) {
        if (error instanceof GiteaError && error.status === 404) return false
        throw error
      }
    },

    /** Post one pull-request review, optionally carrying inline comments. */
    createPullReview: (baseUrl, owner, repo, index, payload) =>
      request(
        baseUrl,
        'POST',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${index}/reviews`,
        payload,
      ),
    /** Post one plain issue comment on a pull request. */
    createIssueComment: (baseUrl, owner, repo, index, body) =>
      request(
        baseUrl,
        'POST',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${index}/comments`,
        { body },
      ),

    /** Ask Gitea to send one test delivery to an existing hook. */
    testRepoHook: (baseUrl, owner, repo, id) =>
      request(baseUrl, 'POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/hooks/${id}/tests`),
    /** Ask Gitea to send one test delivery from an organization hook. */
    testOrgHook: (baseUrl, org, id) =>
      request(baseUrl, 'POST', `/orgs/${encodeURIComponent(org)}/hooks/${id}/tests`),
  }
}
