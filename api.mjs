// TokenBank endpoints and fields confirmed from skillpie/dsh-plugins/dsh-tokenbank/lib/tb.js.
export const PROVIDER = "tokenbank"
export const PANEL = "https://bank.skillpie.cn"
export const API = PANEL + "/v1"
export const INVITE_URL = PANEL + "/i/pd9d"
export const SIGN_IN_URL = PANEL
export const trim = value => String(value ?? "").trim()
export const number = value => value === null || value === undefined || value === "" ? undefined : Number.isFinite(Number(value)) ? Number(value) : undefined
export const dollars = value => { const n = number(value); return n === undefined ? undefined : n / 1e9 }
export const portalSessionOf = auth => trim(auth?.metadata?.portalSession)
export const keyOf = auth => trim(auth?.key || auth?.access)

/** Accept a pure cookie value only; never forward a caller-supplied cookie header. */
export function cookieValue(value) {
  const s = trim(value)
  if (!s || /[;\r\n\s]/.test(s) || s.startsWith("tb_portal_session=")) throw new Error("TokenBank 门户会话格式无效（请输入纯 Cookie 值）")
  return s
}

/** Bounded JSON call. fetchImpl is injectable; errors never include credentials or response bodies. */
export async function callJSON(url, { cookie, key, method = "GET", body, fetchImpl = fetch, timeout = 20000, signal } = {}) {
  const target = new URL(url)
  if (target.origin !== PANEL) throw new Error("TokenBank 请求地址不受信任")
  const headers = new Headers({ Accept: "application/json" })
  if (cookie) headers.set("Cookie", "tb_portal_session=" + cookieValue(cookie))
  if (key) headers.set("Authorization", "Bearer " + trim(key))
  if (body !== undefined) headers.set("Content-Type", "application/json")
  let response, json
  try {
    response = await fetchImpl(target.href, { method, headers, redirect: "error", body: body === undefined ? undefined : JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) })
    const text = await response.text()
    try { json = JSON.parse(text) } catch { json = null }
  } catch { throw new Error("TokenBank 网络请求失败或超时，请稍后重试") }
  return { ok: response.ok && (json?.code === undefined || json.code === 0), status: response.status, json, headers: response.headers, data: json?.data ?? json }
}

/** Portal envelope {code,message,data}; code=0 succeeds. 401 alone marks expired. */
export async function portal(path, cookie, options = {}) {
  const r = await callJSON(PANEL + "/api/portal" + path, { ...options, cookie })
  if (!r.ok) throw Object.assign(new Error(r.status === 401 ? "TokenBank 门户登录已过期，请重新登录" : r.status === 403 ? "TokenBank 拒绝操作，请到门户完成验证" : "TokenBank 请求失败（HTTP " + r.status + "）"), { status: r.status, ...(r.status === 401 ? { signIn: "expired" } : {}) })
  return r.data
}

/** GET /me returns {user,account,...}; only verified user IDs identify accounts. */
export async function getMe(cookie, options = {}) {
  const me = await portal("/me", cookie, options)
  if (me?.user?.id == null) throw new Error("TokenBank 未返回可验证的账户身份")
  return me
}
export const takeSession = async (cookie, options = {}) => { try { return (await getMe(cookie, options)).user } catch { return null } }
export const accountLabel = user => trim(user?.email) || trim(user?.display_name) || String(user?.id ?? "TokenBank")

/** Read an existing own access key; never create a key or reuse another account's cached key. */
export async function accessKey(cookie, options = {}) {
  const list = await portal("/access-keys", cookie, options)
  const keys = Array.isArray(list?.keys) ? list.keys : []
  const item = keys.find(k => k.status === "active") ?? keys[0]
  if (item?.id == null) throw new Error("TokenBank 账户没有 API Key，请在门户创建后再登录")
  const result = await portal("/access-keys/" + encodeURIComponent(item.id) + "/key", cookie, options)
  const key = trim(result?.key)
  if (!/^sk-/.test(key)) throw new Error("TokenBank 未返回有效的 API Key")
  return { key, id: item.id }
}

/** A pasted key plus optional cookie must be owned by that verified portal account. */
export async function verifyKeyCookie(key, cookie, options = {}) {
  const me = await getMe(cookie, options)
  const list = await portal("/access-keys", cookie, options)
  for (const item of list?.keys ?? []) {
    if (item?.id == null) continue
    const found = await portal("/access-keys/" + encodeURIComponent(item.id) + "/key", cookie, options)
    if (trim(found?.key) === key) return me
  }
  throw new Error("API Key 与门户账户不匹配，未保存该会话")
}

/** Portal balance ledger page, newest first: {entries,total,page,page_size}. */
export async function ledgerPage(cookie, page, pageSize, options = {}) {
  return portal(`/ledger?page=${page}&page_size=${pageSize}`, cookie, options)
}

/** Today usage = today last ledger balance - last ledger balance before local midnight. */
export async function todayUsage(cookie, options = {}, now = Date.now()) {
  const d = new Date(now), todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const pageSize = 100
  const entries = []
  for (let page = 1; page <= 50; page++) {
    const data = await ledgerPage(cookie, page, pageSize, options)
    const batch = Array.isArray(data?.entries) ? data.entries : []
    entries.push(...batch)
    if (batch.length < pageSize) break
    const oldest = Math.min(...batch.map(e => number(e.created_at_ms) ?? Infinity))
    if (oldest < todayStart) break
  }
  const valid = entries.filter(e => number(e.created_at_ms) !== undefined && number(e.balance_after_nano_usd) !== undefined)
  if (!valid.length) return undefined
  valid.sort((a, b) => Number(b.created_at_ms) - Number(a.created_at_ms))
  const today = valid.find(e => Number(e.created_at_ms) >= todayStart)
  const base = valid.find(e => Number(e.created_at_ms) < todayStart)
  if (!base) return undefined
  const current = Number(today ? today.balance_after_nano_usd : base.balance_after_nano_usd)
  return { used: (current - Number(base.balance_after_nano_usd)) / 1e9, baseAt: Number(base.created_at_ms), at: today ? Number(today.created_at_ms) : todayStart }
}

/** Quote is MT per dollar after quote_micros/(wc_per_mt*1e6), not inverse nanoUSD price. */
export function marketStats(market = {}) {
  const wc = number(market.wc_per_mt) ?? 40
  const quote = number(market.quote_micros)
  const history = Array.isArray(market.history) ? market.history : []
  const starts = history.map(h => number(h.bucket_start_ms)).filter(n => n !== undefined)
  const current = number(market.bucket_start_ms) ?? (starts.length ? Math.max(...starts) : undefined)
  const interval = Math.max(60000, number(market.snapshot_interval_ms) ?? 60000)
  const target = current === undefined ? undefined : current - 4 * 3600000
  const baseline = target === undefined ? undefined : history.filter(h => {
    const start = number(h.bucket_start_ms)
    return start !== undefined && start <= target && start >= target - interval && number(h.quote_micros) > 0
  }).sort((a,b) => b.bucket_start_ms - a.bucket_start_ms)[0]
  return { wc, price: wc > 0 && quote !== undefined ? quote / wc / 1e6 : undefined, change: quote !== undefined && baseline ? (quote / Number(baseline.quote_micros) - 1) * 100 : undefined }
}

/** Build Magpie quota windows, keeping unknown quantities unknown and investments aside. */
export function buildUsage(me, market, holding, today) {
  const stats = marketStats(market)
  const balance = dollars(me?.account?.balance_nano_usd)
  const earned = dollars(me?.account?.total_earned_nano_usd)
  const windows = []
  if (balance !== undefined) windows.push({ name: "账户余额", balance, unit: "$", display: "$" + balance.toFixed(4) + " · 未提供到期时间" })
  else windows.push({ name: "账户余额", display: "未提供余额" })
  // Today's spend = today's last ledger balance minus the last balance before today.
  if (today && Number.isFinite(today.used)) windows.push({ name: "今日用量", display: (today.used < 0 ? "-$" : "$") + Math.abs(today.used).toFixed(4), aside: true })
  else windows.push({ name: "今日用量", display: "未知（余额流水不足）", aside: true })
  if (earned !== undefined) windows.push({ name: "托管累计收益", balance: earned, unit: "$", aside: true })
  const rate = number(me?.deposit_rate_micros)
  if (rate !== undefined) windows.push({ name: "托管收益率", display: ((rate / 1e6 - 1) * 100).toFixed(3) + "%（按上游消耗返还，非定期利息）", aside: true })
  windows.push({ name: "MT 价格", display: stats.price === undefined ? "未知" : stats.price.toFixed(2) + " MT/$", aside: true })
  windows.push({ name: "较 4 小时前", display: stats.change === undefined ? "未知（缺少完整 4 小时真实报价）" : (stats.change >= 0 ? "+" : "") + stats.change.toFixed(2) + "%", aside: true })
  const pos = number(holding?.balance_nano_wc)
  windows.push({ name: "MT 持仓", ...(pos !== undefined && stats.wc > 0 ? { balance: pos / stats.wc / 1e9, unit: "MT" } : { display: "未知" }), aside: true })
  return { user: accountLabel(me?.user), windows, signIn: "kept", actions: [{ id: "portal", label: "打开门户" }, { id: "register", label: "邀请注册" }] }
}

/** Convert only supplied model facts; no capabilities or zero-price guesses. */
export function toModel(row) {
  const id = trim(row?.id); if (!id) return null
  const model = { id, providerID: PROVIDER, name: trim(row.display_name || row.name) || id, api: { id, url: API, npm: "@ai-sdk/openai-compatible" } }
  if (row.cost && typeof row.cost === "object") model.cost = { ...row.cost }
  if (row.rate !== undefined && row.rate !== null && row.rate !== 0) model.rate = row.rate
  if (row.free === true) model.free = true
  const context = number(row.context_window), output = number(row.max_tokens)
  if (context !== undefined || output !== undefined) model.limit = { ...(context !== undefined ? { context } : {}), ...(output !== undefined ? { output } : {}) }
  if (Array.isArray(row.input)) model.modalities = { input: row.input, output: ["text"] }
  const efforts = Array.isArray(row.reasoning_efforts) ? row.reasoning_efforts.map(e => [e,e]) : Object.entries(row.reasoning_efforts ?? {})
  if (efforts.length) { model.reasoning = true; model.variants = Object.fromEntries(efforts.map(([label,value]) => [label, value === null ? { reasoningEffort: "none" } : { reasoningEffort: value }])) }
  model.capabilities = {
    ...(Array.isArray(row.input) ? { input: Object.fromEntries(row.input.map(kind => [kind,true])), attachment: row.input.some(kind => kind !== "text"), output: { text: true } } : {}),
    ...(efforts.length ? { reasoning: true } : {}),
  }
  return model
}
