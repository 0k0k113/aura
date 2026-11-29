// tests/update-fetch.test.js
//
// The updater's network code (app/updateFetch.ts) against a stand-in for
// https: every hop of a redirect chain is held to the allow-list, answers are
// capped, a download must be exactly the manifest's size and sha512 or the
// file is gone, and a stalled answer ends at its deadline.

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { fetchSmall, downloadVerified, openUpdateUrl } = require('../dist/updateFetch')

/** A fake answer: status, headers, body chunks (or a body that never ends). */
function answer(status, headers = {}, chunks = [], { stall = false } = {}) {
  let destroyed = false
  return {
    statusCode: status,
    headers,
    resume() {},
    destroy() {
      destroyed = true
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        if (destroyed) throw new Error('destroyed')
        yield Buffer.from(chunk)
      }
      if (stall) {
        while (!destroyed) await new Promise((r) => setTimeout(r, 5))
        throw new Error('destroyed')
      }
    },
    get destroyed() {
      return destroyed
    },
  }
}

/** A transport answering from a table of URL -> answer factory, recording what was asked. */
function transportFrom(table) {
  const asked = []
  const transport = async (url, headers) => {
    asked.push({ url: url.href, headers })
    const make = table[url.href]
    if (!make) throw new Error(`unexpected request to ${url.href}`)
    return make()
  }
  return { transport, asked }
}

const DOWNLOAD = 'https://github.com/0k0k113/aura/releases/download/v1.0.16/Aura-win-x64.exe'
const STORAGE = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r&sig=abc'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aura-fetch-'))
}

test('follows GitHub redirects to its storage', async () => {
  const body = Buffer.from('installer')
  const { transport, asked } = transportFrom({
    [DOWNLOAD]: () => answer(302, { location: STORAGE }),
    [STORAGE]: () => answer(200, { 'content-length': String(body.length) }, [body]),
  })
  const result = await fetchSmall(DOWNLOAD, { headers: { 'User-Agent': 't' }, transport, maxBytes: 100 })
  assert.equal(result.status, 200)
  assert.equal(result.body.toString(), 'installer')
  assert.deepEqual(asked.map((a) => a.url), [DOWNLOAD, STORAGE])
})

test('refuses a redirect anywhere else, at any hop', async () => {
  for (const location of [
    'https://evil.example/payload.exe',
    'http://release-assets.githubusercontent.com/x',
    'https://github.com/someone-else/aura/releases/download/v9/x',
    'https://release-assets.githubusercontent.com:8443/x',
    'file:///etc/passwd',
  ]) {
    const { transport, asked } = transportFrom({
      [DOWNLOAD]: () => answer(302, { location: STORAGE }),
      [STORAGE]: () => answer(307, { location }),
    })
    await assert.rejects(fetchSmall(DOWNLOAD, { headers: {}, transport, maxBytes: 100 }), /refused redirect/, location)
    assert.equal(asked.length, 2, `${location} was requested`)
  }
})

test('refuses a first URL off the allow-list without asking anyone', async () => {
  const { transport, asked } = transportFrom({})
  await assert.rejects(openUpdateUrl('https://unreleased.world/aura.zip', { headers: {}, transport }), /refused URL/)
  await assert.rejects(openUpdateUrl('http://github.com/0k0k113/aura/releases/download/v1/x', { headers: {}, transport }), /refused URL/)
  assert.equal(asked.length, 0)
})

test('relative redirects resolve against the hop that sent them, and are checked too', async () => {
  const { transport } = transportFrom({
    [DOWNLOAD]: () => answer(301, { location: '/0k0k113/aura/releases/download/v1.0.16/Aura-win-ia32.exe' }),
    'https://github.com/0k0k113/aura/releases/download/v1.0.16/Aura-win-ia32.exe': () => answer(302, { location: '/elsewhere' }),
  })
  await assert.rejects(fetchSmall(DOWNLOAD, { headers: {}, transport, maxBytes: 100 }), /not a release download/)
})

test('too many redirects, or one without a Location, ends it', async () => {
  const loop = transportFrom({ [DOWNLOAD]: () => answer(302, { location: DOWNLOAD }) })
  await assert.rejects(fetchSmall(DOWNLOAD, { headers: {}, transport: loop.transport, maxBytes: 100, maxRedirects: 3 }), /more than 3 redirects/)
  assert.equal(loop.asked.length, 4)
  const bare = transportFrom({ [DOWNLOAD]: () => answer(302, {}) })
  await assert.rejects(fetchSmall(DOWNLOAD, { headers: {}, transport: bare.transport, maxBytes: 100 }), /no Location/)
})

test('a small answer is capped', async () => {
  const declared = transportFrom({ [DOWNLOAD]: () => answer(200, { 'content-length': '5000' }, ['x']) })
  await assert.rejects(fetchSmall(DOWNLOAD, { headers: {}, transport: declared.transport, maxBytes: 1000 }), /cap 1000/)
  const streamed = transportFrom({ [DOWNLOAD]: () => answer(200, {}, ['x'.repeat(600), 'x'.repeat(600)]) })
  await assert.rejects(fetchSmall(DOWNLOAD, { headers: {}, transport: streamed.transport, maxBytes: 1000 }), /over 1000 bytes/)
})

test('a non-200 answer comes back as a status with no body', async () => {
  const { transport } = transportFrom({ [DOWNLOAD]: () => answer(304, { etag: '"x"' }) })
  const result = await fetchSmall(DOWNLOAD, { headers: {}, transport, maxBytes: 100 })
  assert.equal(result.status, 304)
  assert.equal(result.body.length, 0)
})

test('a stalled answer ends at its deadline', async () => {
  const { transport } = transportFrom({ [DOWNLOAD]: () => answer(200, {}, ['a'], { stall: true }) })
  await assert.rejects(fetchSmall(DOWNLOAD, { headers: {}, transport, maxBytes: 100, timeoutMs: 50 }), /not finished within 50 ms/)
})

// ----- downloads ---------------------------------------------------------------

function expectedFor(content) {
  return { name: 'Aura-win-x64.exe', size: content.length, sha512: crypto.createHash('sha512').update(content).digest('hex') }
}

test('a download lands as a private file of exactly the signed bytes', async () => {
  const dir = tempDir()
  try {
    const content = crypto.randomBytes(200_000)
    const { transport, asked } = transportFrom({
      [DOWNLOAD]: () => answer(302, { location: STORAGE }),
      [STORAGE]: () => answer(200, { 'content-length': String(content.length) }, [content.subarray(0, 70_000), content.subarray(70_000)]),
    })
    const file = path.join(dir, 'Aura-win-x64.exe')
    await downloadVerified(DOWNLOAD, file, expectedFor(content), { headers: { 'User-Agent': 't' }, transport })
    assert.deepEqual(fs.readFileSync(file), content)
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(asked[0].headers.Accept, 'application/octet-stream')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a download that is not the signed bytes is deleted', async () => {
  const content = crypto.randomBytes(10_000)
  const cases = [
    ['a different body', [crypto.randomBytes(10_000)], {}, /sha512/],
    ['a short body', [content.subarray(0, 9_000)], {}, /ended at 9000/],
    ['a long body', [content, Buffer.from('extra')], {}, /ran past/],
    ['a wrong Content-Length', [content], { 'content-length': '20000' }, /20000 bytes/],
  ]
  for (const [label, chunks, headers, error] of cases) {
    const dir = tempDir()
    try {
      const { transport } = transportFrom({ [DOWNLOAD]: () => answer(200, headers, chunks) })
      const file = path.join(dir, 'Aura-win-x64.exe')
      await assert.rejects(downloadVerified(DOWNLOAD, file, expectedFor(content), { headers: {}, transport }), error, label)
      assert.equal(fs.existsSync(file), false, `${label}: the file was left behind`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('a download never overwrites a file that is already there', async () => {
  const dir = tempDir()
  try {
    const content = Buffer.from('new')
    const file = path.join(dir, 'Aura-win-x64.exe')
    fs.writeFileSync(file, 'someone else')
    const { transport } = transportFrom({ [DOWNLOAD]: () => answer(200, {}, [content]) })
    await assert.rejects(downloadVerified(DOWNLOAD, file, expectedFor(content), { headers: {}, transport }), /EEXIST/)
    assert.equal(fs.readFileSync(file, 'utf8'), 'someone else')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a download is refused past the size cap before a byte is fetched', async () => {
  const { transport, asked } = transportFrom({})
  await assert.rejects(
    downloadVerified(DOWNLOAD, path.join(os.tmpdir(), 'never'), { name: 'x', size: 301 * 1024 * 1024, sha512: 'a'.repeat(128) }, { headers: {}, transport }),
    /refusing/,
  )
  assert.equal(asked.length, 0)
})

test('a stalled download ends at its deadline and leaves nothing', async () => {
  const dir = tempDir()
  try {
    const content = Buffer.from('abc')
    const { transport } = transportFrom({ [DOWNLOAD]: () => answer(200, {}, ['a'], { stall: true }) })
    const file = path.join(dir, 'Aura-win-x64.exe')
    await assert.rejects(downloadVerified(DOWNLOAD, file, expectedFor(content), { headers: {}, transport, timeoutMs: 50 }), /not finished/)
    assert.equal(fs.existsSync(file), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
