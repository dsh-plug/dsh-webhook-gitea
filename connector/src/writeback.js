/**
 * Parsing and normalising the review agent's machine-readable findings.
 *
 * The agent writes prose for the human reading the Session and one fenced
 * `dsh-review` block for this module. Everything here is pure so the contract
 * can be tested without a Host, a Gitea instance, or a model.
 */

/** Fence language that marks the findings block. */
export const FINDINGS_FENCE = 'dsh-review'

/** Hard ceilings so one verbose answer cannot flood a pull request. */
export const LIMITS = {
  findings: 20,
  bodyChars: 2000,
  summaryChars: 2000,
}

/** The fenced block, last match wins so a corrected answer supersedes. */
const FENCE = /```dsh-review[ \t]*\r?\n([\s\S]*?)```/g

/**
 * Extract the findings object from one assistant answer.
 * @param text - the answer as the model produced it.
 * @returns the parsed object, or undefined when absent or malformed.
 */
export function parseFindings(text) {
  if (typeof text !== 'string' || text === '') return undefined
  let last
  let match
  FENCE.lastIndex = 0
  while ((match = FENCE.exec(text)) !== null) last = match[1]
  if (last === undefined) return undefined
  try {
    const parsed = JSON.parse(last.trim())
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Truncate without splitting a surrogate pair. */
function clamp(value, max) {
  const text = String(value ?? '')
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

/**
 * Coerce one parsed block into the review payload Gitea accepts.
 *
 * An entry without a usable path or a positive line is dropped rather than
 * anchored to line 0, because a comment on the wrong line is worse than no
 * comment at all.
 * @param parsed - the object returned by {@link parseFindings}.
 * @returns summary plus the comments to post, already bounded.
 */
export function normalizeFindings(parsed) {
  const raw = Array.isArray(parsed?.findings) ? parsed.findings : []
  const comments = []
  for (const entry of raw) {
    if (comments.length >= LIMITS.findings) break
    if (entry === null || typeof entry !== 'object') continue
    const path = String(entry.path ?? '').trim()
    const line = Number(entry.line)
    const body = String(entry.body ?? '').trim()
    if (path === '' || body === '') continue
    if (!Number.isInteger(line) || line <= 0) continue
    const severity = String(entry.severity ?? '').trim().toLowerCase()
    const label = severity === '' ? '' : `**[${severity}]** `
    comments.push({ path, line, body: `${label}${clamp(body, LIMITS.bodyChars)}` })
  }
  const summary = clamp(parsed?.summary ?? '', LIMITS.summaryChars)
  return { summary, comments }
}

/** The review body: a summary plus a provenance footer. */
export function reviewBody(summary, commentCount) {
  const head = summary === '' ? '自动化评审已完成。' : summary
  const tail = commentCount === 0
    ? '\n\n_未发现需要行内标注的问题。_'
    : `\n\n_共 ${commentCount} 条行内意见。_`
  return `${head}${tail}\n\n---\n由 DeepSeek Harness 生成。内容为模型输出，可能不准确；请人工确认后再据此修改。`
}

/**
 * Pull the metadata the rule embedded in the prompt back out of the delivered
 * message, so a Session can be tied to its pull request without extra state.
 * @param text - the user message the rule produced.
 * @returns the metadata object, or undefined.
 */
export function extractMetadata(text) {
  if (typeof text !== 'string') return undefined
  const marker = 'event_metadata_json: '
  const index = text.lastIndexOf(marker)
  if (index === -1) return undefined
  // The payload occupies the rest of its own line; the prompt may append more
  // instructions after it, so never parse past the newline.
  const rest = text.slice(index + marker.length)
  const lineEnd = rest.indexOf('\n')
  const jsonText = (lineEnd === -1 ? rest : rest.slice(0, lineEnd)).trim()
  try {
    const parsed = JSON.parse(jsonText)
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Join the text blocks of one assistant message. */
export function messageText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part !== null && typeof part === 'object' && part.type === 'text')
    .map(part => String(part.text ?? ''))
    .join('\n')
}
