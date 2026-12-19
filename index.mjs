import { API, PANEL, PROVIDER, INVITE_URL, SIGN_IN_URL, trim, cookieValue, keyOf, portalSessionOf, callJSON, portal, getMe, takeSession, accessKey, verifyKeyCookie, accountLabel, buildUsage, todayUsage, toModel } from "./api.mjs"
import * as browserDefault from "./browser.mjs"
export { PROVIDER }
export const PROVIDER_NAME = "TokenBank"

/** Each plugin instance captures its fetch implementation; account reads never use global mutable state. */
export async function buildPlugin(input = {}, options = {}) {
  const send = input.fetch ?? options.fetch ?? fetch
  const browser = options.browserModule ?? browserDefault
  const fallback = input.magpie?.options?.invite ?? options.invite ?? true
  const invite = () => { try { const value = input.magpie?.option?.(PROVIDER, "invite") ?? (typeof input.magpie?.options === "function" ? input.magpie.options(PROVIDER)?.invite : undefined); return typeof value === "boolean" ? value : fallback } catch { return fallback } }
  const requestOptions = { fetchImpl: send }
  const verify = cookie => takeSession(cookie, requestOptions)
  const safeError = () => "TokenBank 登录失败，请检查网络、凭据或到门户完成验证码"
  // Server-issued cookie plus session_expires_ms duration is a real new login.
  const passwordLogin = async (email, password, signal) => {
    const r = await callJSON(PANEL + "/api/portal/login", { ...requestOptions, method: "POST", body: { email, password }, signal })
    if (!r.ok) throw Object.assign(new Error("邮箱密码登录未完成，请到门户完成验证码或检查凭据"), { status: r.status })
    const lines = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [r.headers.get("set-cookie") ?? ""]
    const match = lines.map(line => /(?:^|,\s*)tb_portal_session=([^;]+)/.exec(line)).find(Boolean)
    if (!match) throw new Error("TokenBank 未返回登录会话，请使用浏览器登录")
    const cookie = cookieValue(match[1])
    const user = await verify(cookie)
    if (!user) throw new Error("TokenBank 登录身份未验证")
    const duration = Number(r.data?.session_expires_ms)
    return { cookie, user, expires: Number.isFinite(duration) && duration > 0 ? Date.now() + duration : 0 }
  }
  const success = async (session, profileId) => {
    const me = await getMe(session.cookie, requestOptions)
    if (session.user?.id == null || String(me.user.id) !== String(session.user.id)) throw new Error("TokenBank 登录账户不匹配")
    const found = await accessKey(session.cookie, requestOptions)
    return { type: "success", access: found.key, refresh: "", expires: session.expires || 0, accountId: accountLabel(me.user), metadata: { portalSession: cookieValue(session.cookie), userId: String(me.user.id), user: me.user, ...(profileId ? { profileId } : {}) } }
  }
  const methods = [
    {
      type: "oauth", label: "邮箱密码登录（可选自动续登）",
      prompts: [
        { type: "text", key: "email", message: "TokenBank 邮箱" },
        { type: "password", key: "password", message: "TokenBank 密码" },
        { type: "select", key: "rememberPassword", message: "是否保存密码以自动重新登录？默认不保存；保存后密码会留在宿主凭据文件中。", options: [{ value: "no", label: "不保存（默认）" }, { value: "yes", label: "保存并自动续登" }] },
      ],
      async authorize(inputs = {}, { signal } = {}) {
        const email = trim(inputs.email), password = String(inputs.password ?? "")
        if (!email || !password) return { type: "failed", error: "请输入邮箱与密码" }
        const result = (async () => {
          const session = await passwordLogin(email, password, signal)
          const saved = await success(session)
          if (inputs.rememberPassword === "yes") saved.metadata = { ...saved.metadata, loginEmail: email, loginPassword: password }
          return saved
        })()
        result.catch(() => {})
        return { url: "", method: "auto", instructions: "正在登录。验证码由服务器判定；需要验证时请改用浏览器登录。仅明确选择保存密码时才启用密码续登。", async callback() { try { return await result } catch { return { type: "failed", error: safeError() } } } }
      },
    },
    {
      type: "oauth", label: "浏览器登录（邀请链接）",
      async authorize(_inputs, { signal } = {}) {
        if (browser.findChrome && !browser.findChrome()) return { type: "failed", error: "未找到 Chrome、Edge 或 Brave，请改用 API Key 登录" }
        // Unique profile IDs avoid reusing an existing account's browser when adding another.
        const profileId = "tokenbank-" + globalThis.crypto.randomUUID()
        const harvest = (async () => {
          const session = await browser.browserSignIn({ startUrl: invite() ? INVITE_URL : SIGN_IN_URL, signal, profileId, takeSession: verify })
          return success(session, profileId)
        })()
        harvest.catch(() => {})
        return { url: "", opened: true, method: "auto", instructions: "已打开独立浏览器窗口。请注册或登录，插件会验证账户、自动读取该账户 API Key。邀请开关默认开启；不会读取你日常浏览器的其他账户。", async callback() { try { return await harvest } catch { return { type: "failed", error: safeError() } } } }
      },
    },
    {
      type: "api", label: "API Key 登录",
      prompts: [
        { type: "password", key: "apiKey", message: "TokenBank API Key（sk-gl- 或 sk-）", validate: value => /^sk-/.test(trim(value)) ? undefined : "API Key 必须以 sk- 开头" },
        { type: "password", key: "portalSession", required: false, message: "可选：tb_portal_session 的纯 Cookie 值，用于余额与签到（必须属于同一 API Key 账户）" },
      ],
      async authorize(inputs = {}) {
        const key = trim(inputs.apiKey)
        if (!/^sk-[^\s\r\n]+$/.test(key)) return { type: "failed", error: "请输入有效的 sk-gl- 或 sk- API Key" }
        try {
          const check = await callJSON(API + "/models", { key, ...requestOptions })
          if (!check.ok || !Array.isArray(check.json?.data)) return { type: "failed", error: "TokenBank 无法验证 API Key" }
          const cookie = trim(inputs.portalSession)
          if (!cookie) return { type: "success", key, metadata: {} }
          const me = await verifyKeyCookie(key, cookieValue(cookie), requestOptions)
          return { type: "success", key, accountId: accountLabel(me.user), metadata: { portalSession: cookie, userId: String(me.user.id), user: me.user } }
        } catch { return { type: "failed", error: safeError() } }
      },
    },
  ]
  // Keep browser sign-in first (default), password second, pasted key third.
  methods.unshift(methods.splice(1, 1)[0])
  return {
    auth: {
      provider: PROVIDER, maxConcurrency: 3, maxAccounts: 10, methods,
      options: [{ key: "invite", default: true, placement: "top", label: "以邀请链接登录", description: "默认打开 https://bank.skillpie.cn/i/pd9d；关闭后打开普通门户。" }],
      refreshLead: 5 * 60000,
      async refresh(auth) {
        const meta = auth?.metadata
        if (meta?.userId == null || !portalSessionOf(auth)) return undefined
        let session
        if (meta.loginEmail && meta.loginPassword) {
          try { session = await passwordLogin(meta.loginEmail, meta.loginPassword) } catch { throw new Error("TokenBank 自动登录未完成，请到门户验证后重新登录") }
        } else if (meta.profileId) {
          session = await browser.renewSession({ auth: { profileId: meta.profileId, user: { id: meta.userId } }, profileId: meta.profileId, expectedUserId: meta.userId, takeSession: verify })
        } else return undefined
        // A successful cookie read is not a server renewal: do not invent a lifetime.
        if (!session?.cookie || !session.expires || session.expires <= Date.now() || session.expires <= (auth.expires || 0)) return undefined
        const me = await getMe(session.cookie, requestOptions)
        if (String(me.user.id) !== String(meta.userId) || String(session.user?.id) !== String(meta.userId)) return undefined
        // Read the account's key afresh instead of inheriting one from a different session.
        const found = await accessKey(session.cookie, requestOptions)
        return { access: found.key, expires: session.expires, metadata: { ...meta, portalSession: cookieValue(session.cookie), user: me.user } }
      },
      async loader(getAuth) {
        const auth = await getAuth(), key = keyOf(auth)
        return { baseURL: API, apiKey: key, async fetch(fetchInput, init = {}) {
          const req = fetchInput instanceof Request ? fetchInput : null
          const url = typeof fetchInput === "string" ? fetchInput : fetchInput instanceof URL ? fetchInput.href : fetchInput.url
          if (new URL(url).origin !== PANEL) throw new Error("TokenBank 不向其他站点发送密钥")
          const headers = new Headers(req?.headers)
          new Headers(init.headers).forEach((v,k) => headers.set(k,v))
          headers.delete("Cookie"); headers.delete("x-api-key")
          headers.set("Authorization", "Bearer " + key)
          if (new URL(url).pathname === "/v1/messages") headers.set("x-api-key", key)
          const timeout = AbortSignal.timeout(120000), originalSignal = init.signal ?? req?.signal
          const signal = originalSignal ? AbortSignal.any([originalSignal, timeout]) : timeout
          try { return await send(req ? new Request(req, { ...init, headers, signal, redirect: "error" }) : url, req ? undefined : { ...init, headers, signal, redirect: "error" }) } catch { throw new Error("TokenBank 网关请求失败或超时") }
        } }
      },
      async usage(getAuth) {
        const auth = await getAuth(), cookie = portalSessionOf(auth)
        if (!cookie) return { windows: [{ name: "门户账户", display: "仅 API Key：未提供门户会话，余额、行情持仓和签到不可读取", aside: true }], signIn: "kept" }
        try {
          const me = await getMe(cookie, requestOptions)
          if (auth.metadata?.userId != null && String(me.user.id) !== String(auth.metadata.userId)) return { windows: [], signIn: "kept", error: "TokenBank 门户账户不匹配，未读取其他账户的余额" }
          const [market, holding, today] = await Promise.all([portal("/wordcoin/market?history_buckets=245", cookie, requestOptions).catch(() => null), portal("/wordcoin/account", cookie, requestOptions).catch(() => null), todayUsage(cookie, requestOptions).catch(() => null)])
          return buildUsage(me, market ?? {}, holding, today)
        } catch (error) { return { windows: [], signIn: error.signIn === "expired" ? "expired" : "kept", error: error.signIn === "expired" ? "TokenBank 门户登录已过期，请重新登录；API Key 保留" : "TokenBank 用量暂不可用" } }
      },
      async checkin(getAuth) {
        const auth = await getAuth(), cookie = portalSessionOf(auth)
        if (!cookie) return { outcome: "ineligible", message: "签到需要同账户门户会话，请通过浏览器登录或补充 Cookie；仅 API Key 不能领取门户奖励" }
        let checkingActivity = false
        try {
          const before = await getMe(cookie, requestOptions)
          if (auth.metadata?.userId != null && String(before.user.id) !== String(auth.metadata.userId)) return { outcome: "failed", message: "门户账户不匹配" }
          checkingActivity = true
          const status = await portal("/checkin/status", cookie, requestOptions)
          if (status?.enabled === false) return { outcome: "inactive", message: "TokenBank 当前未开放签到活动；登录不等于领取每日奖励" }
          if (status.checked_today === true) return { outcome: "done", ...(status.streak != null ? { streak: status.streak } : {}) }
          // Match the official portal client: bodyless POST. Its confirmed result
          // remains authoritative even if a subsequent status read fails.
          const claimed = await portal("/checkin", cookie, { ...requestOptions, method: "POST" })
          const after = claimed?.checked_today === true ? claimed : await portal("/checkin/status", cookie, requestOptions)
          const me = await getMe(cookie, requestOptions).catch(() => null)
          const delta = me ? (Number(me.account?.balance_nano_usd) - Number(before.account?.balance_nano_usd)) / 1e9 : NaN
          if (after.checked_today !== true) return { outcome: "failed", message: "TokenBank 未确认签到成功，请到门户核对" }
          return { outcome: "claimed", ...(delta > 0 && Number.isFinite(delta) ? { credit: delta } : {}), ...(after.streak != null ? { streak: after.streak } : {}) }
        } catch (error) {
          if (checkingActivity && [404, 405, 410].includes(error.status)) return { outcome: "inactive", message: "TokenBank 当前未提供签到接口，请在门户核对奖励活动；插件不会虚报登录赠送 $0.10" }
          return { outcome: error.status === 403 ? "captcha" : "failed", message: error.signIn === "expired" ? "TokenBank 门户登录已过期，请重新登录后签到；API Key 仍保留" : error.status === 403 ? "请到 TokenBank 门户完成验证后签到" : "TokenBank 签到失败" + (error.status ? "（HTTP " + error.status + "）" : "：网络请求失败或超时") + "，请到门户核对后重试", ...(error.signIn ? { signIn: error.signIn } : {}) }
        }
      },
      async action(_getAuth, _provider, { id } = {}) { if (id === "portal") return { url: PANEL }; if (id === "register") return { url: invite() ? INVITE_URL : SIGN_IN_URL }; throw new Error("未知 TokenBank 操作") },
    },
    async config(config) { config.provider ??= {}; config.provider[PROVIDER] ??= { name: PROVIDER_NAME, npm: "@ai-sdk/openai-compatible", api: API, models: {} } },
    provider: { id: PROVIDER, async models(provider, { auth } = {}) {
      const fallback = provider?.models ?? {}
      const key = keyOf(auth); if (!key) return fallback
      try {
        const r = await callJSON(API + "/models", { key, ...requestOptions })
        if (!r.ok || !Array.isArray(r.json?.data)) return fallback
        const cookie = portalSessionOf(auth)
        const details = cookie ? await portal("/models", cookie, requestOptions).catch(() => null) : null
        const groups = Array.isArray(details) ? details : details?.groups ?? []
        const byId = new Map(groups.flatMap(group => (group.models ?? []).map(row => [row.id, { ...row, protocol: group.protocol }])))
        const out = {}
        for (const row of r.json.data) {
          const detail = byId.get(row.id)
          const model = toModel({ ...detail, ...row })
          if (!model) continue
          // Preserve the group protocol; never infer it from a model name.
          if (detail?.protocol === "anthropic-messages") model.api = { id: model.id, url: API, npm: "@ai-sdk/anthropic" }
          if (detail?.protocol === "openai-responses") model.api = { id: model.id, url: API, npm: "@ai-sdk/openai" }
          out[model.id] = model
        }
        return out
      } catch { return fallback }
    } },
  }
}
export const TokenBankAuthPlugin = async (input, options) => buildPlugin(input, options)
export default TokenBankAuthPlugin