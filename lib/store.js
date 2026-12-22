/**
 * 账号仓库：管理「这个页面订阅了哪些提供商」，以及每个提供商名下的多把 API Key。
 *
 * 设计要点
 * - **订阅制**：`state.json` 里的 `providers` 既是账号表，也是「这一页要显示谁」的名单。
 *   只有用户主动加进来的提供商才有卡片——不会把「模型」里的配置全铺出来占地方。
 * - 加提供商时从 DSH 的实时配置里挑（`providers.js` 负责发现），挑完把 `label`/`ref`
 *   存一份快照；之后「模型」里改了显示名或删了整个提供商，这里仍有据可查。
 * - **移除只影响插件**：删掉一条不会碰「模型」的配置，也不会还原提供商正在用的那把密钥，
 *   只是把插件里记的账号清掉（它们各自的密钥引用一并 unset）。
 * - 密钥本身交给 Harness 自己的凭据存储（`ctx.credentials` → `$DSH_HOME/.credentials.yaml`），
 *   每个账号占一个独立引用（`KEYSWITCH_<PROVIDER>_<ID>`）。插件不另存明文密钥。
 * - 切换 = 把某个账号的密钥值写进提供商自己的引用（如 `SHUSHENG_API_KEY`）。
 *   模型适配器每次请求都会重新解析该引用，所以切换后下一次请求立即生效，无需重启。
 * - 「当前是哪个账号」不持久化，每次把提供商引用与各账号引用的值比对得出；
 *   用户在「模型」页手动改过密钥，界面也不会谎报。
 * @module dsh-key-switch/store
 */

import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { routeIdFor, routesUnsupported, tagsFor } from './shadow.js'

/** 可见 ASCII，且不含空白：与「模型」页对密钥的校验保持一致。 */
const LEGAL_KEY = /^[\x21-\x7E]+$/
const MAX_LABEL = 40

/** 带 HTTP 状态码的业务错误，路由层直接映射成响应。 */
export class KeySwitchError extends Error {
  /**
   * @param {number} status - HTTP 状态码。
   * @param {string} message - 给用户看的中文说明。
   * @param {string} [code] - 机器可读的错误码。
   */
  constructor(status, message, code = 'key-switch/error') {
    super(message)
    this.name = 'KeySwitchError'
    this.status = status
    this.code = code
  }
}

/** 运行目录 `$DSH_HOME`，与宿主其余状态同源。 */
export function dshHome() {
  const custom = process.env.DSH_HOME
  return typeof custom === 'string' && custom.trim() !== '' ? custom.trim() : join(homedir(), '.dsh')
}

/** 本插件的元数据文件。 */
export function statePath() {
  return join(dshHome(), 'key-switch', 'state.json')
}

/** 空文档。providers 用无原型对象，免得 `__proto__` 之类的键把原型改掉。 */
function emptyDoc() {
  return { version: 4, providers: Object.create(null) }
}

/** 串行化本进程内的写入，避免两次点击互相覆盖。 */
let writeQueue = Promise.resolve()
function serialize(task) {
  const next = writeQueue.then(task, task)
  writeQueue = next.then(() => undefined, () => undefined)
  return next
}

/** 读取元数据；文件不存在或损坏时给空文档（损坏文件留一份副本）。 */
async function readDoc() {
  const file = statePath()
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyDoc()
    throw new KeySwitchError(500, `读取 ${file} 失败：${error?.message ?? error}`)
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('not an object')
    // v1/v2 把提供商标成 `slots` 或没有快照字段；原样搬过来，账号一把都不丢。
    const source = parsed.providers ?? parsed.slots
    const providers = Object.create(null)
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      for (const [id, entry] of Object.entries(source)) {
        providers[id] = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : { accounts: [] }
      }
    }
    return { version: 4, providers }
  } catch {
    await copyFile(file, `${file}.corrupt-${Date.now()}`).catch(() => undefined)
    return emptyDoc()
  }
}

/** 原子写入元数据。 */
async function writeDoc(doc) {
  const file = statePath()
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/** 某条订阅里的账号数组。 */
export function accountsOf(entry) {
  const list = entry && Array.isArray(entry.accounts) ? entry.accounts : []
  return list.filter(row => row && typeof row.id === 'string' && typeof row.ref === 'string')
}

/**
 * 把 `discoverProviders()` 的结果（或单纯一份提供商数组）归一化。
 * 老调用方与测试传的是数组，这里不许它们改签名。
 */
function discoveryOf(discovered) {
  if (Array.isArray(discovered)) return { providers: discovered, shadow: [], sources: [] }
  if (discovered !== null && typeof discovered === 'object' && Array.isArray(discovered.providers)) {
    return {
      providers: discovered.providers,
      shadow: Array.isArray(discovered.shadow) ? discovered.shadow : [],
      sources: Array.isArray(discovered.sources) ? discovered.sources : [],
    }
  }
  return { providers: [], shadow: [], sources: [] }
}

/**
 * 找一条订阅，并把「配置里的最新样子」和「加入时的快照」合成它当前的地址。
 * @param doc - 已读出的文档。
 * @param discovered - 本次从「模型」配置里发现的提供商。
 * @param providerId - 路由键。
 * @returns `{ id, label, ref, hint, available, entry }`。
 * @throws {KeySwitchError} 这条订阅不存在。
 */
function subscriptionOf(doc, discovered, providerId) {
  if (typeof providerId !== 'string' || !Object.hasOwn(doc.providers, providerId)) {
    throw new KeySwitchError(404, `「${providerId}」不在这一页的提供商里，先在上面添加它`)
  }
  const entry = doc.providers[providerId]
  const live = discovered.find(item => item.id === providerId)
  const snapshot = { label: entry.label, ref: entry.ref, hint: entry.hint }
  // 会话路由开着时，基路由的显示名会被加上「· 尾号」后缀；卡片标题要用原来的名字，
  // 否则标题会变成「书生 · 1719」，看起来像账号名而不是提供商名。
  const remembered = entry.routes === true
    && typeof entry.baseName?.text === 'string' && entry.baseName.text !== '' ? entry.baseName.text : null
  const label = remembered ?? live?.label ?? (typeof snapshot.label === 'string' && snapshot.label !== '' ? snapshot.label : providerId)
  const ref = live?.ref ?? (typeof snapshot.ref === 'string' && snapshot.ref !== '' ? snapshot.ref : undefined)
  const hint = live?.hint ?? (typeof snapshot.hint === 'string' && snapshot.hint !== '' ? snapshot.hint : null)
  return { id: providerId, label, ref, hint, available: live !== undefined, entry }
}

/** 掩码：保留前 7 位和后 4 位，中间省略，和「模型」页的观感一致。 */
export function maskSecret(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  if (value.length <= 12) return `${value.slice(0, 3)}…`
  if (value.length <= 20) return `${value.slice(0, 4)}…${value.slice(-2)}`
  return `${value.slice(0, 7)}${'·'.repeat(6)}${value.slice(-4)}`
}

/** 生成一个不会撞车的账号引用；非字母数字一律换成下划线，保证符合引用语法。 */
function accountRef(providerId, id) {
  return `KEYSWITCH_${providerId.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}_${id.toUpperCase()}`
}

/**
 * 这个引用是不是本插件写的。
 * 删除账号时会 unset 它——只认自己造的引用，防止状态文件被改坏后误删
 * 提供商正在用的 `SHUSHENG_API_KEY` 之类。
 */
function ownsRef(ref) {
  return typeof ref === 'string' && /^KEYSWITCH_[A-Z0-9_]+$/.test(ref)
}

/** 给新账号起一个不撞车的默认名：删过账号也不会和现有名字重复。 */
function nextLabel(accounts) {
  const used = new Set(accounts.map(account => account.label))
  let n = accounts.length + 1
  while (used.has(`账号 ${n}`)) n += 1
  return `账号 ${n}`
}

/** 规整用户输入的备注名。 */
function cleanLabel(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return fallback
  return text.length > MAX_LABEL ? text.slice(0, MAX_LABEL) : text
}

/** 校验用户输入的密钥。 */
function cleanKey(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') throw new KeySwitchError(400, '请填写 API 密钥')
  if (!LEGAL_KEY.test(text)) throw new KeySwitchError(400, '密钥只能是可见 ASCII 字符，不能带空格或换行')
  return text
}

/** 取凭据服务，缺了就说明缺少哪个插件。 */
function seam(credentials) {
  if (credentials === undefined || credentials === null) {
    throw new KeySwitchError(
      503,
      '凭据服务不可用：当前组合没有挂载 @deepseek-ai/dsh-credentials-local，密钥无法读写',
      'key-switch/no-credentials',
    )
  }
  return credentials
}

/** 读一个引用的值，未配置时给 undefined。 */
async function resolveValue(credentials, ref) {
  if (typeof ref !== 'string' || ref === '') return undefined
  try {
    const hit = await credentials.resolve(ref)
    return typeof hit?.value === 'string' && hit.value !== '' ? hit.value : undefined
  } catch {
    return undefined
  }
}

/** 破坏性操作前读取凭据；读取失败时停止删除，避免无法回滚。 */
async function resolveForMutation(credentials, ref) {
  if (typeof ref !== 'string' || ref === '') return undefined
  try {
    return await credentials.resolve(ref)
  } catch (error) {
    throw new KeySwitchError(502, `读取凭据引用「${ref}」失败：${error?.message ?? error}`, 'key-switch/credentials')
  }
}

/** 恢复一个凭据引用；回滚失败必须显式暴露。 */
async function restoreCredential(credentials, ref, value) {
  if (typeof value === 'string' && value !== '') await credentials.set(ref, value)
  else await credentials.unset(ref)
}

/** 执行凭据回滚；若回滚也失败，返回包含两次错误的明确诊断。 */
async function rollbackThenThrow(error, rollback) {
  try {
    await rollback()
  } catch (rollbackError) {
    const original = error instanceof Error ? error.message : String(error)
    const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
    throw new KeySwitchError(500, `${original}；凭据回滚失败：${rollbackMessage}`, 'key-switch/rollback-failed')
  }
  throw error
}

/** 删除插件拥有的凭据；存储失败时不应继续删元数据。 */
async function unsetCredential(credentials, ref) {
  try {
    await credentials.unset(ref)
  } catch (error) {
    throw new KeySwitchError(502, `删除凭据引用「${ref}」失败：${error?.message ?? error}`, 'key-switch/credentials')
  }
}

export async function buildState(credentials, discovered, reason = null) {
  const credentialsSeam = seam(credentials)
  const discovery = discoveryOf(discovered)
  const doc = await readDoc()
  const providers = []
  for (const providerId of Object.keys(doc.providers)) {
    const target = subscriptionOf(doc, discovery.providers, providerId)
    const current = await resolveValue(credentialsSeam, target.ref)
    const rows = accountsOf(target.entry)
    const tags = tagsFor(rows)
    const routesEnabled = target.entry.routes === true
    // 能不能复制，看的是「模型」里那条原路由的配置：没有 models 清单或没声明 api 就复制不出来。
    const blocked = routesUnsupported(discovery.sources.find(item => item.id === providerId)?.profile)
    const accounts = []
    let claimed = false
    let anchorTag = null
    for (const account of rows) {
      const value = await resolveValue(credentialsSeam, account.ref)
      const active = !claimed && value !== undefined && current !== undefined && value === current
      if (active) {
        claimed = true
        anchorTag = tags.get(account.id) ?? ''
      }
      accounts.push({
        id: account.id,
        label: typeof account.label === 'string' ? account.label : account.id,
        masked: maskSecret(value),
        missing: value === undefined,
        active,
        addedAt: typeof account.addedAt === 'string' ? account.addedAt : null,
        // 会话路由开着时才有标记与路由键：界面拿它们显示后缀，也用来核对是否一致。
        // **当前生效的那个账号不复制路由**——它的钥匙就是基路由（如「书生」）正在用的，
        // 再复制一条就成了同一把钥匙两个分组。
        tag: routesEnabled && blocked === null ? (tags.get(account.id) ?? '') : null,
        route: routesEnabled && blocked === null && !active ? routeIdFor(providerId, account.id) : null,
      })
    }
    providers.push({
      id: target.id,
      label: target.label,
      ref: target.ref ?? null,
      hint: target.hint,
      available: target.available,
      current: { configured: current !== undefined, masked: maskSecret(current) },
      accounts,
      claiming: current !== undefined && !claimed,
      routes: {
        enabled: routesEnabled,
        supported: blocked === null,
        reason: blocked,
        // 基路由被改名成「书生 · 1719」时给出那个后缀，界面据此换成「全都带后缀」的说法。
        baseTag: routesEnabled && blocked === null && anchorTag !== null && target.entry.baseName !== undefined
          ? anchorTag
          : null,
      },
    })
  }
  const available = discovery.providers
    .filter(item => !Object.hasOwn(doc.providers, item.id))
    .map(item => ({ id: item.id, label: item.label, ref: item.ref, hint: item.hint }))
  return { providers, available, reason }
}

/** 把「模型」里的一个提供商加进这一页。 */
export async function subscribeProvider(credentials, discovered, input) {
  const provider = discovered.find(item => item.id === input?.provider)
  if (provider === undefined) {
    throw new KeySwitchError(404, `「模型」里没有叫「${input?.provider}」的提供商，或者它不支持 API Key 认证`)
  }
  seam(credentials)
  return serialize(async () => {
    const doc = await readDoc()
    if (Object.hasOwn(doc.providers, provider.id)) return { id: provider.id, already: true }
    doc.providers[provider.id] = {
      label: provider.label,
      ref: provider.ref,
      hint: provider.hint,
      addedAt: new Date().toISOString(),
      accounts: [],
    }
    await writeDoc(doc)
    return { id: provider.id }
  })
}

/**
 * 把提供商从这一页移除：清掉插件里记的账号与它们的密钥引用。
 * 「模型」里的配置、以及提供商当前正在用的那把密钥都不动。
 */
export async function unsubscribeProvider(credentials, input) {
  const credentialsSeam = seam(credentials)
  return serialize(async () => {
    const doc = await readDoc()
    if (typeof input?.provider !== 'string' || !Object.hasOwn(doc.providers, input.provider)) {
      throw new KeySwitchError(404, '这一页没有这个提供商，可能已经被移除')
    }
    const entry = doc.providers[input.provider]
    const owned = accountsOf(entry).filter(account => ownsRef(account.ref))
    const previous = new Map()
    for (const account of owned) {
      const hit = await resolveForMutation(credentialsSeam, account.ref)
      previous.set(account.ref, hit?.source === 'file' && typeof hit.value === 'string' ? hit.value : undefined)
    }
    const removed = []
    try {
      for (const account of owned) {
        await unsetCredential(credentialsSeam, account.ref)
        removed.push(account)
      }
      delete doc.providers[input.provider]
      await writeDoc(doc)
    } catch (error) {
      await rollbackThenThrow(error, async () => {
        const failures = []
        for (const account of removed) {
          const value = previous.get(account.ref)
          if (value === undefined) continue
          try { await restoreCredential(credentialsSeam, account.ref, value) } catch (rollbackError) { failures.push(rollbackError) }
        }
        if (failures.length > 0) throw failures[0]
      })
    }
    return { id: input.provider }
  })
}

/** 新增账号：密钥写进它自己的引用，元数据追加到订阅里。 */
export async function addAccount(credentials, discovered, input) {
  const credentialsSeam = seam(credentials)
  const key = cleanKey(input?.key)
  return serialize(async () => {
    const doc = await readDoc()
    const target = subscriptionOf(doc, discovered, input?.provider)
    if (target.ref === undefined) {
      throw new KeySwitchError(409, `「${target.label}」在配置里已经没有密钥引用了，请先在「模型」页确认它还能用`)
    }
    const id = randomUUID().replace(/-/g, '').slice(0, 8)
    const ref = accountRef(target.id, id)
    const label = cleanLabel(input?.label, nextLabel(accountsOf(target.entry)))
    await credentialsSeam.set(ref, key)
    target.entry.accounts = [...accountsOf(target.entry), { id, label, ref, addedAt: new Date().toISOString() }]
    // 顺手把快照刷新成配置里的最新样子，日后「模型」里删了也还认得它。
    target.entry.label = target.label
    target.entry.ref = target.ref
    target.entry.hint = target.hint
    try {
      await writeDoc(doc)
    } catch (error) {
      await rollbackThenThrow(error, () => restoreCredential(credentialsSeam, ref, undefined))
    }
    return { id }
  })
}

/** 把某个账号设为当前使用中：把它的密钥复制进提供商的引用。 */
export async function switchAccount(credentials, discovered, input) {
  const credentialsSeam = seam(credentials)
  return serialize(async () => {
    const doc = await readDoc()
    const target = subscriptionOf(doc, discovered, input?.provider)
    if (target.ref === undefined) {
      throw new KeySwitchError(409, `「${target.label}」在配置里已经没有密钥引用了，切不了`)
    }
    const account = accountsOf(target.entry).find(row => row.id === input?.accountId)
    if (account === undefined) throw new KeySwitchError(404, '账号不存在，可能已被删除')
    const value = await resolveValue(credentialsSeam, account.ref)
    if (value === undefined) throw new KeySwitchError(409, `账号「${account.label}」的密钥已丢失，请重新添加`)
    await credentialsSeam.set(target.ref, value)
    return { accountId: account.id }
  })
}

/** 改备注名。 */
export async function renameAccount(credentials, discovered, input) {
  seam(credentials)
  const label = cleanLabel(input?.label, '')
  if (label === '') throw new KeySwitchError(400, '备注名不能为空')
  return serialize(async () => {
    const doc = await readDoc()
    const target = subscriptionOf(doc, discovered, input?.provider)
    const accounts = accountsOf(target.entry)
    const account = accounts.find(row => row.id === input?.accountId)
    if (account === undefined) throw new KeySwitchError(404, '账号不存在')
    account.label = label
    target.entry.accounts = accounts
    await writeDoc(doc)
    return { accountId: account.id }
  })
}

/** 删除账号：先清掉它的密钥引用，再摘掉元数据。 */
export async function deleteAccount(credentials, discovered, input) {
  const credentialsSeam = seam(credentials)
  return serialize(async () => {
    const doc = await readDoc()
    const target = subscriptionOf(doc, discovered, input?.provider)
    const accounts = accountsOf(target.entry)
    const account = accounts.find(row => row.id === input?.accountId)
    if (account === undefined) throw new KeySwitchError(404, '账号不存在')
    const hit = ownsRef(account.ref) ? await resolveForMutation(credentialsSeam, account.ref) : undefined
    const value = hit?.source === 'file' && typeof hit.value === 'string' ? hit.value : undefined
    if (ownsRef(account.ref)) await unsetCredential(credentialsSeam, account.ref)
    target.entry.accounts = accounts.filter(row => row.id !== account.id)
    try {
      await writeDoc(doc)
    } catch (error) {
      await rollbackThenThrow(error, async () => {
        if (ownsRef(account.ref) && value !== undefined) {
          await restoreCredential(credentialsSeam, account.ref, value)
        }
      })
    }
    return { accountId: account.id }
  })
}

/**
 * 读一条订阅（不经界面组装）。路由同步要用它判断开关与账号表。
 * @param providerId - 路由键。
 * @returns 订阅条目，或 undefined（没订阅）。
 */
export async function readEntry(providerId) {
  if (typeof providerId !== 'string' || providerId === '') return undefined
  const doc = await readDoc()
  return Object.hasOwn(doc.providers, providerId) ? doc.providers[providerId] : undefined
}

/** 列出所有订阅，供 Host 在状态刷新时同步开启的会话路由。 */
export async function listEntries() {
  const doc = await readDoc()
  return Object.entries(doc.providers)
}

/** 成功关闭会话路由后清除旧的基路由名称快照。 */
export async function clearSessionBaseName(credentials, providerId) {
  seam(credentials)
  return serialize(async () => {
    const doc = await readDoc()
    if (!Object.hasOwn(doc.providers, providerId)) return
    const entry = doc.providers[providerId]
    if (entry !== null && typeof entry === 'object' && Object.hasOwn(entry, 'baseName')) {
      delete entry.baseName
      await writeDoc(doc)
    }
  })
}

/** 删除操作在路由同步失败后恢复精确的账号 id、引用和元数据。 */
export async function restoreAccount(credentials, input) {
  const credentialsSeam = seam(credentials)
  return serialize(async () => {
    const doc = await readDoc()
    const entry = doc.providers[input?.provider]
    if (entry === undefined) throw new KeySwitchError(404, '提供商不存在，无法恢复账号')
    const account = input?.account
    if (account === null || typeof account !== 'object' || typeof account.id !== 'string' || typeof account.ref !== 'string') {
      throw new KeySwitchError(400, '恢复账号数据无效')
    }
    const accounts = accountsOf(entry)
    if (accounts.some(row => row.id === account.id)) return { accountId: account.id, already: true }
    if (ownsRef(account.ref) && typeof input?.value === 'string' && input.value !== '') {
      await credentialsSeam.set(account.ref, input.value)
    }
    entry.accounts = [...accounts, account]
    try {
      await writeDoc(doc)
    } catch (error) {
      await rollbackThenThrow(error, async () => {
        if (ownsRef(account.ref) && typeof input?.value === 'string' && input.value !== '') {
          await restoreCredential(credentialsSeam, account.ref, undefined)
        }
      })
    }
    return { accountId: account.id }
  })
}

/** 找出当前生效的账号。 */
export async function anchorOf(credentials, entry, liveRef = undefined) {
  if (entry === null || entry === undefined) return null
  const current = await resolveValue(credentials, liveRef ?? entry.ref)
  if (current === undefined) return null
  for (const account of accountsOf(entry)) {
    if (await resolveValue(credentials, account.ref) === current) return account.id
  }
  return null
}

/**
 * 开关某条订阅的「会话级路由」。
 * 只改 state.json 里的标记，真正去写「模型」配置的是 `routes.js`。
 * @param discovered - 本次发现的提供商数组。
 * @param input - `{ provider, enabled, baseName }`；`baseName` 只在开启时记一次，
 *   用来在关掉时把基路由的显示名还原回去。
 * @returns `{ enabled }`。
 */
export async function setSessionRoutes(credentials, discovered, input) {
  seam(credentials)
  return serialize(async () => {
    const doc = await readDoc()
    const target = subscriptionOf(doc, discovered, input?.provider)
    const enabled = input?.enabled === true
    target.entry.routes = enabled
    // 开启时记下基路由原本的显示名；关掉时不清，留着给还原失败后重试用。
    if (enabled && typeof input?.baseName?.text === 'string' && input.baseName.text !== '') {
      target.entry.baseName = { text: input.baseName.text, explicit: input.baseName.explicit === true }
    }
    await writeDoc(doc)
    return { enabled }
  })
}

/** 把提供商当前正在用的密钥收编成一个账号，省得重新粘一遍。 */
export async function adoptCurrent(credentials, discovered, input) {
  const credentialsSeam = seam(credentials)
  return serialize(async () => {
    const doc = await readDoc()
    const target = subscriptionOf(doc, discovered, input?.provider)
    const current = await resolveValue(credentialsSeam, target.ref)
    if (current === undefined) throw new KeySwitchError(409, '当前没有可保存的密钥，请先在「模型」页填一个，或直接添加账号')
    const accounts = accountsOf(target.entry)
    // 去重也放在队列里：两次并发点「存为账号」不会造出两条一样的。
    for (const account of accounts) {
      if (await resolveValue(credentialsSeam, account.ref) === current) return { id: account.id, already: true }
    }
    const id = randomUUID().replace(/-/g, '').slice(0, 8)
    const ref = accountRef(target.id, id)
    const label = cleanLabel(input?.label, nextLabel(accounts))
    await credentialsSeam.set(ref, current)
    target.entry.accounts = [...accounts, { id, label, ref, addedAt: new Date().toISOString() }]
    target.entry.label = target.label
    target.entry.ref = target.ref
    target.entry.hint = target.hint
    try {
      await writeDoc(doc)
    } catch (error) {
      await rollbackThenThrow(error, () => restoreCredential(credentialsSeam, ref, undefined))
    }
    return { id }
  })
}
