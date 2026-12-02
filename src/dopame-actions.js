// Registered on every Linkding page so the Dopame manager can call the app.
import { actions } from 'acde:actions'

if (!globalThis.__linkdingDopameActions) {
  globalThis.__linkdingDopameActions = true

  function csrf() {
    const match = document.cookie.match(/(?:^|;\s*)ld_csrftoken=([^;]+)/)
    return match ? decodeURIComponent(match[1]) : ''
  }

  async function call(path, args, callInfo, method) {
    const headers = { accept: 'application/json' }
    const init = { method, headers, credentials: 'same-origin', redirect: 'manual', signal: callInfo.signal }
    if (method !== 'GET') {
      headers['content-type'] = 'application/json'
      headers['x-csrftoken'] = csrf()
      init.body = JSON.stringify(args)
    }
    let response
    try {
      response = await fetch(path, init)
    } catch (error) {
      return { error: { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
    }
    let data = {}
    try {
      data = await response.json()
    } catch {
      data = {}
    }
    if (response.type === 'opaqueredirect' || response.status === 0) {
      return { error: { code: 'unauthorized', message: '还没有登录。请先 create_admin 或 login。' } }
    }
    if (!response.ok) {
      return {
        error: {
          code: typeof data.code === 'string' ? data.code : 'failed',
          message: typeof data.message === 'string' ? data.message : `HTTP ${response.status}`,
        },
      }
    }
    return { ok: true, output: data }
  }

  actions.handle('create_admin', async (args, callInfo) => {
    if (typeof args.username !== 'string' || typeof args.password !== 'string') {
      return { error: { code: 'bad_args', message: 'username 和 password 都必须是字符串' } }
    }
    return call('/dopame/api/admin', args, callInfo, 'POST')
  })

  actions.handle('login', async (args, callInfo) => {
    if (typeof args.username !== 'string' || typeof args.password !== 'string') {
      return { error: { code: 'bad_args', message: 'username 和 password 都必须是字符串' } }
    }
    return call('/dopame/api/login', args, callInfo, 'POST')
  })

  actions.handle('add_bookmark', async (args, callInfo) => {
    if (typeof args.url !== 'string' || !args.url) {
      return { error: { code: 'bad_args', message: 'url 必须是非空字符串' } }
    }
    return call('/dopame/api/bookmarks', args, callInfo, 'POST')
  })

  actions.handle('search_bookmarks', async (args, callInfo) => {
    if (typeof args.q !== 'string') {
      return { error: { code: 'bad_args', message: 'q 必须是字符串' } }
    }
    const query = new URLSearchParams({ q: args.q })
    return call(`/dopame/api/search?${query.toString()}`, args, callInfo, 'GET')
  })

  actions.handle('archive_bookmark', async (args, callInfo) => {
    const hasId = typeof args.id === 'number' || (typeof args.id === 'string' && args.id !== '')
    const hasUrl = typeof args.url === 'string' && args.url !== ''
    if (!hasId && !hasUrl) {
      return { error: { code: 'bad_args', message: '需要 id 或 url' } }
    }
    return call('/dopame/api/archive', args, callInfo, 'POST')
  })
}
