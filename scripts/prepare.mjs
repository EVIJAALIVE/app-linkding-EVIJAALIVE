// Build the files acdev packages next to the backend: CPython, linkding, and its dependencies.
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { cpSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const upstream = path.join(root, 'upstream')
const buildDir = path.join(root, 'build/linkding')
const runtimePython = path.join(root, 'runtime/python')
const cacheDir = path.join(root, 'runtime/cache')
const meta = JSON.parse(readFileSync(path.join(root, 'UPSTREAM.json'), 'utf8'))

const PYTHON_URL =
  'https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.13.18%2B20261201-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz'
const PYTHON_SHA256 = '6b9a3ca15bd1a14613d89ad374d7bd2e020e7a5ac7df2ad0159fd10d8605a182'

function log(message) {
  process.stdout.write(`[prepare] ${message}\n`)
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} ${args.join(' ')} exited ${code}`))
    })
  })
}

function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function hashTree(dir) {
  const hash = createHash('sha256')
  const files = []
  function walk(current) {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name)
      const rel = path.relative(dir, full)
      if (statSync(full).isDirectory()) walk(full)
      else files.push(rel)
    }
  }
  walk(dir)
  for (const rel of files) {
    hash.update(rel)
    hash.update(readFileSync(path.join(dir, rel)))
  }
  return hash.digest('hex')
}

async function ensureUpstream() {
  if (existsSync(path.join(upstream, 'manage.py'))) {
    const head = (await execText('git', ['-C', upstream, 'rev-parse', 'HEAD'])).trim()
    if (head === meta.commit) return
    log(`upstream is ${head}, checking out ${meta.commit}`)
    await run('git', ['-C', upstream, 'fetch', '--depth', '1', 'origin', meta.commit])
    await run('git', ['-C', upstream, 'checkout', meta.commit])
    return
  }
  if (existsSync(path.join(root, '.gitmodules'))) {
    log('initialising upstream submodule')
    try {
      await run('git', ['-C', root, 'submodule', 'update', '--init', 'upstream'])
    } catch (error) {
      log(`submodule update failed (${error.message}); cloning the tag instead`)
    }
  }
  if (!existsSync(path.join(upstream, 'manage.py'))) {
    log(`cloning linkding ${meta.tag}`)
    rmSync(upstream, { recursive: true, force: true })
    await run('git', ['clone', '--branch', meta.tag, '--depth', '1', meta.url, upstream])
  }
  const head = (await execText('git', ['-C', upstream, 'rev-parse', 'HEAD'])).trim()
  if (head !== meta.commit) {
    throw new Error(`upstream HEAD ${head} is not ${meta.commit}`)
  }
}

function execText(command, args) {
  return new Promise((resolve, reject) => {
    let out = ''
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'inherit'] })
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve(out)
      else reject(new Error(`${command} exited ${code}`))
    })
  })
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'docs', '.github', '.devcontainer', 'bookmarks/tests', 'bookmarks/tests_e2e', '.venv', 'data'])

function copyUpstream() {
  rmSync(buildDir, { recursive: true, force: true })
  mkdirSync(buildDir, { recursive: true })
  function copy(from, to, relBase) {
    for (const name of readdirSync(from)) {
      const rel = relBase ? `${relBase}/${name}` : name
      if (SKIP_DIRS.has(rel) || SKIP_DIRS.has(name) && relBase === '') continue
      if (SKIP_DIRS.has(rel)) continue
      const src = path.join(from, name)
      const dest = path.join(to, name)
      if (statSync(src).isDirectory()) {
        if (SKIP_DIRS.has(rel)) continue
        mkdirSync(dest, { recursive: true })
        copy(src, dest, rel)
      } else {
        cpSync(src, dest)
      }
    }
  }
  copy(upstream, buildDir, '')
}

async function applyPatches() {
  const patches = readdirSync(path.join(root, 'patches')).filter((name) => name.endsWith('.patch')).sort()
  for (const name of patches) {
    log(`applying ${name}`)
    await run('patch', ['-p1', '--forward', '--batch', '-d', buildDir, '-i', path.join(root, 'patches', name)])
  }
}

function copyOverlay() {
  const overlay = path.join(root, 'overlay')
  function copy(from, to) {
    mkdirSync(to, { recursive: true })
    for (const name of readdirSync(from)) {
      const src = path.join(from, name)
      const dest = path.join(to, name)
      if (statSync(src).isDirectory()) copy(src, dest)
      else cpSync(src, dest)
    }
  }
  copy(path.join(overlay, 'bookmarks'), path.join(buildDir, 'bookmarks'))
}

async function buildFrontend() {
  const bundle = path.join(buildDir, 'bookmarks/static/bundle.js')
  const css = path.join(buildDir, 'bookmarks/static/theme-light.css')
  if (existsSync(bundle) && existsSync(css)) {
    log('frontend bundle already present')
  }
  log('installing frontend packages')
  await run('bun', ['install'], { cwd: buildDir })
  log('building frontend bundle')
  await run('bun', ['run', 'build'], { cwd: buildDir })
  rmSync(path.join(buildDir, 'node_modules'), { recursive: true, force: true })
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function ensurePython() {
  const stamp = path.join(runtimePython, '.deps-stamp')
  const reqHash = hashFile(path.join(root, 'python/requirements.txt'))
  if (existsSync(path.join(runtimePython, 'bin/python3')) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === reqHash) {
    log('Python runtime is up to date')
    return
  }
  mkdirSync(cacheDir, { recursive: true })
  const tarball = path.join(cacheDir, 'cpython.tar.gz')
  if (!existsSync(tarball) || (await sha256(tarball)) !== PYTHON_SHA256) {
    log('downloading CPython 3.13.18')
    await run('curl', ['-fL', '--retry', '3', '-o', tarball, PYTHON_URL])
  }
  const digest = await sha256(tarball)
  if (digest !== PYTHON_SHA256) throw new Error(`Python tarball sha256 ${digest} != ${PYTHON_SHA256}`)
  rmSync(runtimePython, { recursive: true, force: true })
  mkdirSync(path.join(root, 'runtime'), { recursive: true })
  log('extracting CPython')
  await run('tar', ['-xzf', tarball, '-C', path.join(root, 'runtime')])
  const py = path.join(runtimePython, 'bin/python3')
  log('installing Python dependencies')
  await run(py, ['-m', 'pip', 'install', '--no-cache-dir', '-r', path.join(root, 'python/requirements.txt')])
  writeFileSync(stamp, reqHash)
}

async function collectStatic() {
  const py = path.join(runtimePython, 'bin/python3')
  const data = path.join(root, 'runtime/collectstatic-data')
  rmSync(data, { recursive: true, force: true })
  log('collecting static files')
  await run(py, [path.join(buildDir, 'manage.py'), 'collectstatic', '--noinput'], {
    cwd: buildDir,
    env: {
      ...process.env,
      LD_DATA_DIR: data,
      DJANGO_SETTINGS_MODULE: 'bookmarks.settings.prod',
      PYTHONPATH: buildDir,
      PYTHONDONTWRITEBYTECODE: '1',
    },
  })
  rmSync(data, { recursive: true, force: true })
}

const appStampPath = path.join(root, 'build/.app-stamp')
const appStamp = [
  meta.commit,
  hashTree(path.join(root, 'patches')),
  hashTree(path.join(root, 'overlay')),
].join('\n')

await ensureUpstream()
if (existsSync(appStampPath) && readFileSync(appStampPath, 'utf8') === appStamp && existsSync(path.join(buildDir, 'static/bundle.js'))) {
  log('linkding build is up to date')
} else {
  log('assembling linkding')
  copyUpstream()
  await applyPatches()
  copyOverlay()
  await buildFrontend()
  await ensurePython()
  await collectStatic()
  mkdirSync(path.dirname(appStampPath), { recursive: true })
  writeFileSync(appStampPath, appStamp)
}
await ensurePython()
log('done')
