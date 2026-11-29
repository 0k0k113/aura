// app/updateFetch.ts
//
// The updater's only network code (app/updateCore.ts says what is trusted).
// Every request, and every redirect it is answered with, must pass
// updateUrlProblem: https, GitHub's own hosts, this repository's paths. Each
// answer is read up to a cap and against a deadline, and a download is
// streamed to a new private file (0600) while its sha512 is computed, then
// held to the size and digest the signed manifest names. Anything else
// throws, and a half-written file is deleted.
//
// Node's https, not Electron's net: it trusts only the CA list Node ships, not
// certificates added to the system, and a test can stand in for it
// (tests/update-fetch.test.js).

import * as crypto from 'crypto'
import * as fs from 'fs'
import * as https from 'https'
import { MAX_UPDATE_BYTES, updateUrlProblem, type ManifestAsset } from './updateCore'

/** What a transport hands back: Node's IncomingMessage is one. */
export interface TransportResponse extends AsyncIterable<Buffer | string> {
  statusCode?: number
  headers: Record<string, string | string[] | undefined>
  resume(): unknown
  destroy(error?: Error): unknown
}

export type Transport = (url: URL, headers: Record<string, string>, idleTimeoutMs: number) => Promise<TransportResponse>

export class UpdateFetchError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'UpdateFetchError'
  }
}

/** One GET over Node's https, with the socket closed after `idleTimeoutMs` of silence. */
export const httpsTransport: Transport = (url, headers, idleTimeoutMs) =>
  new Promise((resolve, reject) => {
    const request = https.request(url, { method: 'GET', headers, timeout: idleTimeoutMs }, (response) => resolve(response))
    request.on('timeout', () => request.destroy(new UpdateFetchError('timeout', `no answer from ${url.hostname} for ${idleTimeoutMs} ms`)))
    request.on('error', reject)
    request.end()
  })

const REDIRECTS = new Set([301, 302, 303, 307, 308])

export interface OpenOptions {
  headers: Record<string, string>
  transport?: Transport
  idleTimeoutMs?: number
  maxRedirects?: number
}

/**
 * GET `raw`, following at most `maxRedirects` redirects, each of which must
 * pass the same allow-list as the first URL. Returns the first answer that is
 * not a redirect (any status; the caller decides).
 */
export async function openUpdateUrl(raw: string, options: OpenOptions): Promise<{ response: TransportResponse; url: URL }> {
  const transport = options.transport ?? httpsTransport
  const maxRedirects = options.maxRedirects ?? 5
  let current = raw
  for (let hop = 0; ; hop++) {
    const problem = updateUrlProblem(current)
    if (problem) throw new UpdateFetchError('url', `refused ${hop === 0 ? 'URL' : 'redirect'}: ${problem}`)
    const url = new URL(current)
    const response = await transport(url, options.headers, options.idleTimeoutMs ?? 30_000)
    const status = response.statusCode ?? 0
    if (!REDIRECTS.has(status)) return { response, url }
    response.resume()
    if (hop >= maxRedirects) throw new UpdateFetchError('redirects', `more than ${maxRedirects} redirects`)
    const location = response.headers.location
    if (typeof location !== 'string' || location.length === 0) throw new UpdateFetchError('redirect', `a ${status} with no Location`)
    try {
      current = new URL(location, url).href
    } catch {
      throw new UpdateFetchError('redirect', 'a Location that is not a URL')
    }
  }
}

function header(response: TransportResponse, name: string): string | undefined {
  const value = response.headers[name]
  return Array.isArray(value) ? value[0] : value
}

/** Rejects after `ms`, destroying `response` (its stream then ends with an error too). */
function deadline(ms: number, onExpire: () => void): { promise: Promise<never>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onExpire()
      reject(new UpdateFetchError('deadline', `not finished within ${ms} ms`))
    }, ms)
  })
  // The deadline's own rejection is awaited by Promise.race only; never let it go unhandled.
  promise.catch(() => {})
  return { promise, clear: () => timer && clearTimeout(timer) }
}

export interface SmallAnswer {
  status: number
  headers: Record<string, string | string[] | undefined>
  /** Empty unless the status is 200. */
  body: Buffer
}

/** A small answer read whole (the release JSON, the manifest, its signature), never past `maxBytes`. */
export async function fetchSmall(
  raw: string,
  options: OpenOptions & { maxBytes: number; timeoutMs?: number },
): Promise<SmallAnswer> {
  const { response } = await openUpdateUrl(raw, options)
  const status = response.statusCode ?? 0
  if (status !== 200) {
    response.resume()
    return { status, headers: response.headers, body: Buffer.alloc(0) }
  }
  const declared = Number(header(response, 'content-length'))
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    response.destroy()
    throw new UpdateFetchError('too-big', `answer of ${declared} bytes (cap ${options.maxBytes})`)
  }
  const timer = deadline(options.timeoutMs ?? 60_000, () => response.destroy())
  try {
    const read = (async () => {
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of response) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        total += buffer.length
        if (total > options.maxBytes) {
          response.destroy()
          throw new UpdateFetchError('too-big', `answer over ${options.maxBytes} bytes`)
        }
        chunks.push(buffer)
      }
      return Buffer.concat(chunks)
    })()
    // When the deadline wins, the read still ends (in an error): never unhandled.
    read.catch(() => {})
    const body = await Promise.race([read, timer.promise])
    return { status, headers: response.headers, body }
  } finally {
    timer.clear()
  }
}

export interface DownloadOptions extends OpenOptions {
  /** The whole download, start to finish (default 30 minutes). */
  timeoutMs?: number
}

/**
 * Streams `raw` into `destination`, a NEW file (it must not exist) created
 * 0600, and resolves only when exactly `expected.size` bytes with
 * `expected.sha512` were written. On any failure the file is removed.
 */
export async function downloadVerified(raw: string, destination: string, expected: ManifestAsset, options: DownloadOptions): Promise<void> {
  if (!Number.isSafeInteger(expected.size) || expected.size <= 0 || expected.size > MAX_UPDATE_BYTES) {
    throw new UpdateFetchError('too-big', `refusing a ${expected.size}-byte download`)
  }
  const { response } = await openUpdateUrl(raw, { ...options, headers: { ...options.headers, Accept: 'application/octet-stream' } })
  const status = response.statusCode ?? 0
  if (status !== 200) {
    response.resume()
    throw new UpdateFetchError('status', `download answered ${status}`)
  }
  const declared = Number(header(response, 'content-length'))
  if (Number.isFinite(declared) && declared !== expected.size) {
    response.destroy()
    throw new UpdateFetchError('size', `download is ${declared} bytes, the manifest says ${expected.size}`)
  }

  const file = await fs.promises.open(destination, 'wx', 0o600)
  let finished = false
  const timer = deadline(options.timeoutMs ?? 30 * 60_000, () => response.destroy())
  try {
    const hash = crypto.createHash('sha512')
    const write = (async () => {
      let total = 0
      for await (const chunk of response) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        total += buffer.length
        if (total > expected.size) {
          response.destroy()
          throw new UpdateFetchError('size', `download ran past the manifest's ${expected.size} bytes`)
        }
        hash.update(buffer)
        let offset = 0
        while (offset < buffer.length) {
          const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset)
          offset += bytesWritten
        }
      }
      if (total !== expected.size) throw new UpdateFetchError('size', `download ended at ${total} of ${expected.size} bytes`)
      if (hash.digest('hex') !== expected.sha512) throw new UpdateFetchError('sha512', 'download does not match the manifest sha512')
      await file.sync()
    })()
    write.catch(() => {})
    await Promise.race([write, timer.promise])
    finished = true
  } finally {
    timer.clear()
    await file.close().catch(() => {})
    if (!finished) await fs.promises.rm(destination, { force: true }).catch(() => {})
  }
}
