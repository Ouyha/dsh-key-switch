/**
 * dsh-key-switch — Host 半。
 *
 * 三件事：注册几条本机 HTTP 路由、校验调用来自本机同源页面、把请求转给账号仓库。
 * 提供商清单每次请求都从 DSH 的实时配置里重新发现，所以「模型」页加了或删了提供商，
 * 这一页立刻跟着变。
 *
 * 不引第三方依赖，也不引 `@deepseek-ai/*`：所需服务（`webServer`、`credentials`、`settings`）
 * 都从 cordis 上下文上取，插件在 profile 的 node_modules 里是自足的。
 * @module dsh-key-switch
 */

import { isIP } from 'node:net'

import { REPOSITORY, VERSION, rawPackageUrl, repositoryUrl } from './meta.js'
import { discoverProviders } from './providers.js'
import { syncRoutes } from './routes.js'
import {
  KeySwitchError, accountsOf, addAccount, adoptCurrent, anchorOf, buildState, clearSessionBaseName,
  deleteAccount, listEntries, readEntry, renameAccount, restoreAccount, setSessionRoutes, subscribeProvider,
  switchAccount, unsubscribeProvider,
} from './store.js'
import { checkForUpdate } from './update.js'

/** 路由前缀。 */
const PREFIX = '/api/dsh-key-switch'
/** 只有带上这个头的请求才认，配合同源校验挡住跨站表单与随手 curl。 */
const TRUSTED_HEADER = 'x-dsh-key-switch'
/** 一个请求体最多这么多字节：这里只有备注名和密钥。 */
const MAX_BODY = 8 * 1024

/** 需要宿主提供的服务；`credentials` / `settings` 走 `ctx.get`，缺了也只影响单次请求。 */
export const inject = ['webServer']

/** 取请求头里的单值。 */
function header(request, name) {
  const value = request.headers?.[name]
  return Array.isArray(value) ? value[0] : value
}

/** 本机地址判定；只接受真正的 loopback IP 或精确的 localhost。 */
function isLoopback(value) {
  const address = typeof value === 'string'
    ? value.toLowerCase().replace(/^\[|\]$/g, '').replace(/%[^:]+$/, '')
    : ''
  if (address === 'localhost' || address === 'localhost.') return true
  if (isIP(address) === 4) return address.split('.')[0] === '127'
  if (isIP(address) !== 6) return false

  // 将 IPv6（含 IPv4 尾段）规范化为 8 个 16-bit 分组。
  const dotted = address.lastIndexOf('.')
  let text = address
  if (dotted !== -1) {
    const colon = address.lastIndexOf(':', dotted)
    if (colon === -1) return false
    const octets = address.slice(colon + 1).split('.')
    if (octets.length !== 4 || octets.some(item => !/^\d+$/.test(item) || Number(item) > 255)) return false
    text = `${address.slice(0, colon)}${((Number(octets[0]) << 8) | Number(octets[1])).toString(16)}:${((Number(octets[2]) << 8) | Number(octets[3])).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return false
  const left = halves[0] === '' ? [] : halves[0].split(':')
  const right = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : []
  const valid = group => /^[0-9a-f]{1,4}$/.test(group)
  if (left.some(group => !valid(group)) || right.some(group => !valid(group))) return false
  const missing = 8 - left.length - right.length
  if (halves.length === 1 && missing !== 0) return false
  if (missing < 0) return false
  const groups = [...left, ...Array(missing).fill('0'), ...right].map(group => parseInt(group, 16))
  if (groups.length !== 8) return false
  const numeric = groups.reduce((result, group) => (result << 16n) | BigInt(group), 0n)
  if (numeric === 1n) return true
  const mapped = numeric >> 32n
  return mapped === 0xffffn && Number((numeric >> 24n) & 0xffn) === 127
}

/**
 * 这条路由只服务「本机页面自己发起的同源请求」：
 * 自带标记头 + 连接来自回环地址 + `sec-fetch-site` 不是跨站 + Host/Origin 一致。
 * 少任何一条都拒绝——写密钥的接口不该给别的来源留口子。
 */
function isTrusted(request) {
  if (header(request, TRUSTED_HEADER) !== '1') return false
  if (!isLoopback(request.socket?.remoteAddress)) return false
  const site = header(request, 'sec-fetch-site')
  if (site !== undefined && site !== 'same-origin') return false
  const host = header(request, 'host')
  if (host === undefined || host === '') return false
  const origin = header(request, 'origin')
  if (origin === undefined || origin === '') {
    try {
      return isLoopback(new URL(`http://${host}`).hostname)
    } catch {
      return false
    }
  }
  try {
    const url = new URL(origin)
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && isLoopback(url.hostname) && url.host.toLowerCase() === host.toLowerCase()
  } catch {
    return false
  }
}

/** 写一个 JSON 响应；路由自己拥有整个响应生命周期。 */
function sendJson(response, status, body) {
  if (response.headersSent) return
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.end(JSON.stringify(body))
}

/** 读一个小 JSON 请求体。 */
async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY) throw new KeySwitchError(413, '请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('not an object')
    return value
  } catch {
    throw new KeySwitchError(400, '请求体不是合法的 JSON 对象')
  }
}

/**
 * 插件入口。
 * @param ctx - 宿主上下文。
 * @returns 卸载函数：撤销全部路由。
 */
export function apply(ctx) {
  const disposers = []

  /** 每次请求现读一次提供商清单：读的永远是当前配置，不是启动时的快照。 */
  const providersNow = () => discoverProviders(ctx.get('settings'))
  /** 配置服务：既能读也能写，写会话路由走它。 */
  const settingsNow = () => ctx.get('settings')

  /**
   * 一条订阅开了「会话级路由」时，把它名下的账号同步成「模型」里的影子路由。
   * 没开、或已经一致时一个字节都不写——每次写都会让引擎重载路由。
   * @param credentials - `ctx.credentials`：要拿它判断「当前生效」是哪个账号。
   * @param providerId - 原路由键。
   * @param discoveryInput - 可复用的同一份实时配置快照。
   */
  const syncProviderRoutes = async (credentials, providerId, discoveryInput = undefined) => {
    let discovery = discoveryInput ?? providersNow()
    let entry = await readEntry(providerId)
    // 自愈：开关开着但没记过原名（老版本留下的状态），补记一次，好让基路由也能带上尾号。
    if (entry !== undefined && entry.routes === true && entry.baseName === undefined) {
      const source = discovery.sources.find(item => item.id === providerId)
      if (source !== undefined) {
        await setSessionRoutes(credentials, discovery.providers, {
          provider: providerId,
          enabled: true,
          baseName: { text: source.label, explicit: typeof source.profile?.displayName === 'string' },
        })
        entry = await readEntry(providerId)
      }
    }
    const accounts = entry === undefined ? [] : accountsOf(entry)
    const live = discovery.providers.find(item => item.id === providerId)
    const anchor = await anchorOf(credentials, entry, live?.ref)
    await syncRoutes(settingsNow(), discovery, providerId, entry, accounts, anchor, ctx.get('agentDefaultModel'))
  }

  /** 同步所有已开启的订阅；用于发现用户在「模型」页或外部凭据存储中的改动。 */
  const syncAllProviderRoutes = async credentials => {
    if (credentials === undefined || credentials === null || typeof credentials.resolve !== 'function') return
    const settings = settingsNow()
    if (settings === undefined || settings === null || typeof settings.mutate !== 'function') return
    const discovery = providersNow()
    for (const [providerId, entry] of await listEntries()) {
      if (entry?.routes === true) await syncProviderRoutes(credentials, providerId, discovery)
    }
  }

  /** 同步失败时尽量恢复业务状态，并保留原始错误。 */
  const withRollback = async (error, rollback) => {
    try {
      await rollback()
    } catch (rollbackError) {
      const message = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      throw new KeySwitchError(500, `${error instanceof Error ? error.message : String(error)}；回滚失败：${message}`, 'key-switch/rollback-failed')
    }
    throw error
  }

  /**
   * 撤掉某个提供商名下的全部影子路由（不管订阅还在不在）。
   * 只删本插件造的键，用户自己配的路由与密钥一概不碰。
   * @param providerId - 原路由键。
   */
  const pruneProviderRoutes = async providerId => {
    // 传一份「开关已关」的订阅进去，好让同步顺手把基路由的显示名还原。
    const entry = await readEntry(providerId)
    const off = entry === undefined ? undefined : { ...entry, routes: false }
    await syncRoutes(settingsNow(), providersNow(), providerId, off, [], null, ctx.get('agentDefaultModel'))
  }

  /**
   * 包一条路由的公共部分：来源校验、错误映射、日志。
   * @param path - 前缀之后的路径段。
   * @param handler - 拿到请求体后返回响应体的函数。
   */
  const route = (path, handler) => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/${path}`,
      handler: async (request, response) => {
        try {
          if (!isTrusted(request)) {
            sendJson(response, 403, {
              ok: false,
              error: { code: 'key-switch/forbidden', message: '该接口只接受本机 Harness 页面发起的同源请求' },
            })
            return
          }
          const payload = await handler({ request, credentials: ctx.get('credentials') })
          sendJson(response, 200, { ok: true, ...payload })
        } catch (error) {
          const known = error instanceof KeySwitchError
          const status = known ? error.status : 500
          const message = error instanceof Error ? error.message : String(error)
          if (!known || status >= 500) console.error(`[dsh-key-switch] ${request.method} ${request.url}: ${message}`)
          sendJson(response, status, {
            ok: false,
            error: { code: known ? error.code : 'key-switch/internal', message },
          })
        }
      },
    })
    disposers.push(() => { try { dispose() } catch { /* 已经撤销过 */ } })
  }

  /** 统一的响应体：一份最新状态，外加界面要展示的版本与仓库地址。 */
  const stateOf = async (credentials, reconcile = true) => {
    if (reconcile) await syncAllProviderRoutes(credentials)
    const discovery = providersNow()
    return {
      state: await buildState(credentials, discovery, discovery.reason),
      version: VERSION,
      repo: repositoryUrl(REPOSITORY),
      source: rawPackageUrl(REPOSITORY),
    }
  }

  route('state', async ({ credentials }) => stateOf(credentials))

  route('update', async () => ({
    update: await checkForUpdate({ version: VERSION, repository: REPOSITORY }),
  }))

  route('add-provider', async ({ request, credentials }) => {
    const body = await readJson(request)
    await subscribeProvider(credentials, providersNow().providers, { provider: body.provider })
    return stateOf(credentials, false)
  })

  route('remove-provider', async ({ request, credentials }) => {
    const body = await readJson(request)
    if (credentials === undefined || credentials === null) {
      throw new KeySwitchError(
        503,
        '凭据服务不可用：当前组合没有挂载 @deepseek-ai/dsh-credentials-local，密钥无法读写',
        'key-switch/no-credentials',
      )
    }
    const before = await readEntry(body.provider)
    await pruneProviderRoutes(body.provider)
    try {
      await unsubscribeProvider(credentials, { provider: body.provider })
    } catch (error) {
      if (before !== undefined) {
        await withRollback(error, () => syncProviderRoutes(credentials, body.provider))
      }
      throw error
    }
    return stateOf(credentials, false)
  })

  route('accounts', async ({ request, credentials }) => {
    const body = await readJson(request)
    const result = await addAccount(credentials, providersNow().providers, {
      provider: body.provider, label: body.label, key: body.key,
    })
    try {
      // 账号表变了，影子路由跟着变（这条订阅没开会话路由时这里什么都不做）。
      await syncProviderRoutes(credentials, body.provider)
    } catch (error) {
      await withRollback(error, () => deleteAccount(credentials, providersNow().providers, {
        provider: body.provider, accountId: result.id,
      }))
    }
    return stateOf(credentials, false)
  })

  route('switch', async ({ request, credentials }) => {
    const body = await readJson(request)
    const discovery = providersNow()
    const provider = discovery.providers.find(item => item.id === body.provider)
    const previous = provider?.ref === undefined ? undefined : await credentials.resolve(provider.ref)
    await switchAccount(credentials, discovery.providers, { provider: body.provider, accountId: body.accountId })
    try {
      // 换了当前密钥，「当前生效」的账号就变了：影子路由要跟着挪一条。
      await syncProviderRoutes(credentials, body.provider, discovery)
    } catch (error) {
      await withRollback(error, async () => {
        if (provider?.ref === undefined) return
        if (previous?.source === 'file' && typeof previous.value === 'string' && previous.value !== '') {
          await credentials.set(provider.ref, previous.value)
        } else {
          await credentials.unset(provider.ref)
        }
      })
    }
    return stateOf(credentials, false)
  })

  route('rename', async ({ request, credentials }) => {
    const body = await readJson(request)
    const before = await readEntry(body.provider)
    const old = accountsOf(before).find(row => row.id === body.accountId)?.label
    await renameAccount(credentials, providersNow().providers, {
      provider: body.provider, accountId: body.accountId, label: body.label,
    })
    try {
      // 备注名决定模型框里的后缀，改了就得重写一遍。
      await syncProviderRoutes(credentials, body.provider)
    } catch (error) {
      if (typeof old === 'string') {
        await withRollback(error, () => renameAccount(credentials, providersNow().providers, {
          provider: body.provider, accountId: body.accountId, label: old,
        }))
      }
      throw error
    }
    return stateOf(credentials, false)
  })

  route('delete', async ({ request, credentials }) => {
    const body = await readJson(request)
    const before = await readEntry(body.provider)
    const account = accountsOf(before).find(row => row.id === body.accountId)
    if (account === undefined) throw new KeySwitchError(404, '账号不存在')
    const value = /^KEYSWITCH_[A-Z0-9_]+$/.test(account.ref) && typeof credentials?.resolve === 'function'
      ? await credentials.resolve(account.ref)
      : undefined
    await deleteAccount(credentials, providersNow().providers, { provider: body.provider, accountId: body.accountId })
    try {
      await syncProviderRoutes(credentials, body.provider)
    } catch (error) {
      if (account !== undefined) {
        await withRollback(error, () => restoreAccount(credentials, {
          provider: body.provider,
          account,
          value: value?.source === 'file' && typeof value.value === 'string' ? value.value : undefined,
        }))
      }
      throw error
    }
    return stateOf(credentials, false)
  })

  route('adopt', async ({ request, credentials }) => {
    const body = await readJson(request)
    const result = await adoptCurrent(credentials, providersNow().providers, { provider: body.provider })
    if (result.already === true) return stateOf(credentials, false)
    try {
      await syncProviderRoutes(credentials, body.provider)
    } catch (error) {
      await withRollback(error, () => deleteAccount(credentials, providersNow().providers, {
        provider: body.provider, accountId: result.id,
      }))
    }
    return stateOf(credentials, false)
  })

  /**
   * 开关「会话级路由」：一条订阅 -> 每个账号一条「模型」里的路由。
   * 开启时记下基路由原本的显示名（关掉时还原），写不进配置就把开关回滚，
   * 不留一个骗人的状态。
   */
  route('session-routes', async ({ request, credentials }) => {
    const body = await readJson(request)
    const enabled = body.enabled === true
    const entry = await readEntry(body.provider)
    const discovery = providersNow()
    const source = discovery.sources.find(item => item.id === body.provider)
    // 仅在从关闭状态重新开启时读取当前名称；已开启状态才沿用历史原名用于恢复。
    const remembered = enabled && entry?.routes === true ? entry?.baseName : undefined
    const baseName = remembered !== undefined && typeof remembered.text === 'string' && remembered.text !== ''
      ? remembered
      : source === undefined
        ? null
        : { text: source.label, explicit: typeof source.profile?.displayName === 'string' }
    await setSessionRoutes(credentials, discovery.providers, { provider: body.provider, enabled, baseName })
    try {
      await syncProviderRoutes(credentials, body.provider)
    } catch (error) {
      await setSessionRoutes(credentials, providersNow().providers, { provider: body.provider, enabled: !enabled })
        .catch(() => undefined)
      if (enabled) await clearSessionBaseName(credentials, body.provider).catch(() => undefined)
      throw error
    }
    if (!enabled) await clearSessionBaseName(credentials, body.provider).catch(() => undefined)
    return stateOf(credentials, false)
  })

  return () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
}
