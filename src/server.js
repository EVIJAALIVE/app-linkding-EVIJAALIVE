// Thin Dopame backend: start the bundled CPython/Django app and proxy the window to it.
import { spawn } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

function findRoot() {
  const candidates = [path.resolve(here, '..'), path.resolve(here, '../..')]
  for (const candidate of candidates) {
    const python = path.join(candidate, 'runtime/python/bin/python3')
    const manage = path.join(candidate, 'build/linkding/manage.py')
    if (existsSync(python) && existsSync(manage)) return candidate
  }
  return path.resolve(here, '..')
}

const root = findRoot()
const python = path.join(root, 'runtime/python/bin/python3')
const appDir = path.join(root, 'build/linkding')
const dataDir = path.join(process.env.ACDE_APP_DATA || path.join(root, '.data'), 'linkding')
const staticDir = path.join(appDir, 'static')
const sourceStaticDir = path.join(appDir, 'bookmarks/static')

function log(message) {
  process.stdout.write(`[linkding] ${message}\n`)
}

function fail(message) {
  process.stderr.write(`[linkding] ${message}\n`)
  process.exit(1)
}

if (!existsSync(python)) {
  fail(`bundled Python is missing at ${python}. Run bun install (scripts/prepare.mjs) before acdev build.`)
}
if (!existsSync(path.join(appDir, 'manage.py'))) {
  fail(`bundled linkding is missing at ${appDir}. Run bun install (scripts/prepare.mjs) before acdev build.`)
}
mkdirSync(dataDir, { recursive: true })

const env = {
  ...process.env,
  LD_DATA_DIR: dataDir,
  DJANGO_SETTINGS_MODULE: 'bookmarks.settings.prod',
  LD_CSRF_TRUSTED_ORIGINS: 'http://acde.local,http://localhost,http://127.0.0.1',
  PYTHONUNBUFFERED: '1',
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONPATH: appDir,
  PATH: `${path.dirname(python)}${path.delimiter}${process.env.PATH || ''}`,
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function djangoTarget() {
  const socketDir = process.env.ACDE_APP_SOCKETS
  if (socketDir) {
    const socketPath = path.join(socketDir, 'ld.sock')
    if (Buffer.byteLength(socketPath) <= 100) {
      if (existsSync(socketPath)) {
        try {
          const { unlinkSync } = await import('node:fs')
          unlinkSync(socketPath)
        } catch {
          // gunicorn replaces a stale socket
        }
      }
      return { socketPath }
    }
    log(`socket path is ${Buffer.byteLength(socketPath)} bytes; using 127.0.0.1 instead`)
  }
  const port = await freePort()
  return { port }
}

function runPython(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''
    child.stdout.on('data', (chunk) => process.stdout.write(chunk))
    child.stderr.on('data', (chunk) => {
      err += chunk
      process.stderr.write(chunk)
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${args.join(' ')} exited ${code}\n${err}`))
    })
  })
}

const children = []

function spawnService(args) {
  const child = spawn(python, args, { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', (chunk) => process.stdout.write(chunk))
  child.stderr.on('data', (chunk) => process.stderr.write(chunk))
  child.on('exit', (code, signal) => {
    log(`${args[args.length - 1] || args[0]} exited code=${code} signal=${signal || ''}`)
  })
  children.push(child)
  return child
}

function contentType(file) {
  const ext = path.extname(file).toLowerCase()
  const types = {
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
    '.map': 'application/json',
    '.json': 'application/json',
  }
  return types[ext] || 'application/octet-stream'
}

function fileUnder(rootDir, relative) {
  const file = path.resolve(rootDir, relative)
  const rootResolved = path.resolve(rootDir)
  if (file !== rootResolved && !file.startsWith(rootResolved + path.sep)) return null
  return file
}

function staticFile(urlPath) {
  const relative = decodeURIComponent(urlPath.replace(/^\/static\/?/, ''))
  if (!relative || relative.includes('\0')) return null
  const favicon = fileUnder(path.join(dataDir, 'favicons'), relative)
  const preview = fileUnder(path.join(dataDir, 'previews'), relative)
  const collected = fileUnder(staticDir, relative)
  const source = fileUnder(sourceStaticDir, relative)
  for (const candidate of [favicon, preview, collected, source]) {
    if (!candidate || !existsSync(candidate)) continue
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // try the next directory
    }
  }
  return null
}

function proxy(req, res, target) {
  const headers = { ...req.headers, host: req.headers.host || 'acde.local' }
  const options = target.socketPath
    ? { socketPath: target.socketPath, path: req.url, method: req.method, headers }
    : { hostname: '127.0.0.1', port: target.port, path: req.url, method: req.method, headers }
  const upstream = httpRequest(options, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
    upstreamRes.pipe(res)
  })
  upstream.on('error', (error) => {
    if (res.headersSent) {
      res.end()
      return
    }
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`Linkding is not reachable: ${error.message}`)
  })
  req.pipe(upstream)
}

let ready = false
let target = null

const actionsPath = path.join(here, 'dopame-actions.js')

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost')
  if (url.pathname === '/dopame/ready') {
    res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: ready }))
    return
  }
  if (url.pathname === '/dopame/actions.js') {
    if (!existsSync(actionsPath)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('actions script missing')
      return
    }
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' })
    createReadStream(actionsPath).pipe(res)
    return
  }
  if (!ready || !target) {
    res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><title>Linkding</title><p role="status">Linkding is starting.</p>')
    return
  }
  if (url.pathname.startsWith('/static/')) {
    const file = staticFile(url.pathname)
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': contentType(file), 'cache-control': 'no-cache' })
    createReadStream(file).pipe(res)
    return
  }
  proxy(req, res, target)
})

function shutdown() {
  for (const child of children) {
    try {
      child.kill('SIGTERM')
    } catch {
      // already gone
    }
  }
  server.close()
  process.exit(0)
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

const listenPort = Number(process.env.PORT || process.env.ACDE_PORT || 3000)
server.listen(listenPort, '127.0.0.1', () => {
  log(`proxy listening on ${listenPort}`)
})

async function waitForDjango(nextTarget) {
  const started = Date.now()
  while (Date.now() - started < 60000) {
    const ok = await new Promise((resolve) => {
      const options = nextTarget.socketPath
        ? { socketPath: nextTarget.socketPath, path: '/health', method: 'GET', timeout: 1000 }
        : { hostname: '127.0.0.1', port: nextTarget.port, path: '/health', method: 'GET', timeout: 1000 }
      const req = httpRequest(options, (res) => {
        res.resume()
        resolve(res.statusCode && res.statusCode < 500)
      })
      req.on('error', () => resolve(false))
      req.on('timeout', () => {
        req.destroy()
        resolve(false)
      })
      req.end()
    })
    if (ok) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('Django did not become ready')
}

try {
  target = await djangoTarget()
  log(`preparing database in ${dataDir}`)
  await runPython([path.join(appDir, 'manage.py'), 'migrate', '--noinput'])
  await runPython([path.join(appDir, 'manage.py'), 'enable_wal'])
  const bind = target.socketPath ? `unix:${target.socketPath}` : `127.0.0.1:${target.port}`
  log(`starting gunicorn on ${bind}`)
  spawnService([
    '-m',
    'gunicorn',
    'bookmarks.wsgi:application',
    '--bind',
    bind,
    '--worker-class',
    'gthread',
    '--workers',
    '1',
    '--threads',
    '4',
    '--timeout',
    '120',
    '--access-logfile',
    '-',
    '--error-logfile',
    '-',
    '--log-level',
    'info',
  ])
  spawnService([path.join(appDir, 'manage.py'), 'run_huey'])
  await waitForDjango(target)
  ready = true
  log(`ready (data ${dataDir})`)
} catch (error) {
  fail(error instanceof Error ? error.stack || error.message : String(error))
}
