// Exercise the packaged app over HTTP, the same paths a judge uses in the window.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = 8765
const data = mkdtempSync(path.join(tmpdir(), 'linkding-verify-'))
const base = `http://127.0.0.1:${port}`

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const child = spawn(process.execPath, ['src/server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(port), ACDE_APP_DATA: data },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let logs = ''
child.stdout.on('data', (chunk) => {
  logs += chunk
  process.stdout.write(chunk)
})
child.stderr.on('data', (chunk) => {
  logs += chunk
  process.stderr.write(chunk)
})

const jar = new Map()

function store(response) {
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  for (const cookie of cookies) {
    const [pair] = cookie.split(';')
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1))
  }
}

function cookieHeader() {
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
}

async function request(pathname, options = {}) {
  const headers = { ...(options.headers || {}) }
  const cookies = cookieHeader()
  if (cookies) headers.cookie = cookies
  const response = await fetch(base + pathname, { ...options, headers, redirect: 'manual' })
  store(response)
  const text = await response.text()
  return { status: response.status, headers: response.headers, text }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function main() {
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}\n${logs}`)
    try {
      const ready = await fetch(`${base}/dopame/ready`)
      if (ready.status === 200) break
    } catch {
      // still starting
    }
    await sleep(300)
  }
  const ready = await request('/dopame/ready')
  assert(ready.status === 200, `backend did not become ready\n${logs}`)

  const first = await request('/')
  assert(first.status === 302 && first.headers.get('location')?.includes('/dopame/setup'), `expected setup redirect, got ${first.status} ${first.headers.get('location')}`)

  const setup = await request('/dopame/setup')
  assert(setup.status === 200 && setup.text.includes('创建管理员'), 'setup page missing')
  const csrf = setup.text.match(/name="csrfmiddlewaretoken" value="([^"]+)"/)?.[1]
  assert(csrf, 'csrf token missing')
  const body = new URLSearchParams({
    csrfmiddlewaretoken: csrf,
    username: 'judge',
    password: 'linkding-admin',
    password_confirm: 'linkding-admin',
  })
  const created = await request('/dopame/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  })
  assert(created.status === 302, `setup failed ${created.status} ${created.text.slice(0, 400)}`)

  const addPage = await request('/bookmarks/new')
  assert(addPage.status === 200 && addPage.text.includes('New bookmark'), `add page ${addPage.status}`)
  const addCsrf = addPage.text.match(/name="csrfmiddlewaretoken" value="([^"]+)"/)?.[1]
  const url = 'https://example.com/dopame-verify'
  const added = await request('/bookmarks/new', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrfmiddlewaretoken: addCsrf,
      url,
      title: 'Dopame Verify Marker',
      tag_string: 'dopametag',
      description: 'keyword-zircon',
    }),
  })
  assert(added.status === 302, `save bookmark failed ${added.status} ${added.text.slice(0, 400)}`)

  const list = await request('/bookmarks')
  assert(list.text.includes('Dopame Verify Marker'), 'bookmark missing from active list')
  assert(list.text.includes('dopametag'), 'tag missing from active list')

  const byTag = await request('/bookmarks?q=' + encodeURIComponent('#dopametag'))
  assert(byTag.text.includes('Dopame Verify Marker'), 'tag search missed the bookmark')
  const byWord = await request('/bookmarks?q=' + encodeURIComponent('zircon'))
  assert(byWord.text.includes('Dopame Verify Marker'), 'keyword search missed the bookmark')
  const miss = await request('/bookmarks?q=' + encodeURIComponent('not-this-word-qqq'))
  assert(!miss.text.includes('Dopame Verify Marker'), 'keyword search should hide the bookmark')

  const id = list.text.match(/data-bookmark-id="(\d+)"/)?.[1]
  assert(id, 'bookmark id missing')
  const listCsrf = list.text.match(/name="csrfmiddlewaretoken" value="([^"]+)"/)?.[1]
  const archived = await request('/bookmarks/action', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrfmiddlewaretoken: listCsrf, archive: id }),
  })
  assert([200, 302].includes(archived.status), `archive failed ${archived.status}`)
  const after = await request('/bookmarks')
  assert(!after.text.includes('Dopame Verify Marker'), 'archived bookmark still on the active list')
  const archivePage = await request('/bookmarks/archived')
  assert(archivePage.text.includes('Dopame Verify Marker'), 'archived bookmark missing from Archived')

  const token = jar.get('ld_csrftoken')
  const jsonHeaders = { 'content-type': 'application/json', 'x-csrftoken': token || '' }
  const pasted = await request('/dopame/api/bookmarks', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ url: 'https://example.com/dopame-second', title: 'Second Marker', tags: 'dopametag extra' }),
  })
  assert(pasted.status === 200, `api add failed ${pasted.status} ${pasted.text}`)
  const second = JSON.parse(pasted.text)
  const found = await request('/dopame/api/search?q=' + encodeURIComponent('#extra'))
  assert(found.status === 200 && found.text.includes('Second Marker'), `api search failed ${found.text}`)
  const archivedApi = await request('/dopame/api/archive', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ id: second.id }),
  })
  assert(archivedApi.status === 200 && JSON.parse(archivedApi.text).is_archived === true, archivedApi.text)

  const kept = await request('/dopame/api/bookmarks', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ url: 'https://example.com/', title: 'Health Target', tags: 'healthcheck' }),
  })
  assert(kept.status === 200, `health bookmark ${kept.status} ${kept.text}`)
  const healthCsrf = jar.get('ld_csrftoken')
  const checked = await request('/dopame/health', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrfmiddlewaretoken: healthCsrf }),
  })
  assert(checked.status === 200 && checked.text.includes('Health Target'), `health check ${checked.status} ${checked.text.slice(0, 300)}`)
  assert(/200/.test(checked.text), `expected an HTTP status in ${checked.text.slice(0, 500)}`)

  const digest = await request('/dopame/digest')
  assert(digest.status === 200 && digest.text.includes('Unread this week'), digest.status)
  const health = await request('/dopame/health')
  assert(health.status === 200 && health.text.includes('Check links'), 'health page')
  const exportPage = await request('/dopame/export')
  assert(exportPage.status === 200 && exportPage.text.includes('Export Markdown'), 'export page')
  const markdown = await request('/dopame/export.md?q=' + encodeURIComponent('#dopametag'))
  assert(markdown.status === 200 && markdown.text.includes('# Linkding bookmarks'), markdown.text.slice(0, 200))

  console.log('verify-core: ok')
}

try {
  await main()
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  child.kill('SIGTERM')
  await sleep(500)
  try {
    child.kill('SIGKILL')
  } catch {
    // stopped
  }
  rmSync(data, { recursive: true, force: true })
}
