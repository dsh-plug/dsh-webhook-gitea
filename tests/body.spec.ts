import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { readBoundedUtf8Body, WebhookHttpError } from '../src/body.ts'

/** Build the subset of `IncomingMessage` that body intake reads. */
function request(
  headers: Record<string, string>,
  chunks: Buffer[],
  complete = true,
): IncomingMessage {
  const stream = Readable.from(chunks) as unknown as IncomingMessage
  Object.assign(stream, { headers, complete })
  return stream
}

/** Resolve the HTTP status a rejection carries, for concise assertions. */
async function statusOf(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise
    return undefined
  } catch (error: unknown) {
    return error instanceof WebhookHttpError ? error.status : -1
  }
}

describe('bounded UTF-8 body intake', () => {
  it('returns the exact decoded body', async () => {
    const body = '{"action":"opened"}'
    const text = await readBoundedUtf8Body(request({}, [Buffer.from(body)]), 1024)
    expect(text).toBe(body)
  })

  it('reassembles multi-byte UTF-8 split across chunks', async () => {
    const bytes = Buffer.from('{"标题":"评审"}', 'utf8')
    const chunks = [bytes.subarray(0, 5), bytes.subarray(5, 11), bytes.subarray(11)]
    const text = await readBoundedUtf8Body(request({}, chunks), 1024)
    expect(text).toBe('{"标题":"评审"}')
  })

  it('accepts a body exactly at the ceiling', async () => {
    const body = 'x'.repeat(16)
    await expect(readBoundedUtf8Body(request({}, [Buffer.from(body)]), 16)).resolves.toBe(body)
  })

  it('rejects an ambiguous Content-Length without reading the body', async () => {
    const status = await statusOf(readBoundedUtf8Body(request({ 'content-length': '1e3' }, []), 1024))
    expect(status).toBe(400)
  })

  it('rejects a non-integer Content-Length', async () => {
    const status = await statusOf(readBoundedUtf8Body(request({ 'content-length': '12abc' }, []), 1024))
    expect(status).toBe(400)
  })

  it('rejects a declared length above the ceiling', async () => {
    const status = await statusOf(
      readBoundedUtf8Body(request({ 'content-length': '2048' }, [Buffer.from('x')]), 1024),
    )
    expect(status).toBe(413)
  })

  it('rejects a streamed body above the ceiling without a declared length', async () => {
    const chunks = [Buffer.alloc(700, 0x61), Buffer.alloc(700, 0x61)]
    const status = await statusOf(readBoundedUtf8Body(request({}, chunks), 1024))
    expect(status).toBe(413)
  })

  it('rejects a body that is not valid UTF-8', async () => {
    const status = await statusOf(readBoundedUtf8Body(request({}, [Buffer.from([0xff, 0xfe, 0xfd])]), 1024))
    expect(status).toBe(400)
  })

  it('rejects a stream that ended before completion', async () => {
    const status = await statusOf(
      readBoundedUtf8Body(request({}, [Buffer.from('{"a":1}')], false), 1024),
    )
    expect(status).toBe(400)
  })

  it('rejects an errored stream', async () => {
    const stream = new Readable({ read() { this.destroy(new Error('boom')) } }) as unknown as IncomingMessage
    Object.assign(stream, { headers: {}, complete: true })
    const status = await statusOf(readBoundedUtf8Body(stream, 1024))
    expect(status).toBe(400)
  })
})
