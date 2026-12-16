// TokenBank uses an HttpOnly tb_portal_session cookie, not a localStorage JWT.
// The key was verified by the API research agent on bank.skillpie.cn (2026-12-17).
// Never attach to the user's everyday browser or enumerate unrelated cookies.
import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { existsSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"

export const ORIGIN = "https://bank.skillpie.cn"
export const COOKIE_NAME = "tb_portal_session"
const activeProfiles = new Set()
const failure = (code, message) => Object.assign(new Error(message), { code })

export function isTokenBankUrl(value) {
  try {
    const url = new URL(value)
    return url.origin === ORIGIN && !url.username && !url.password
  } catch { return false }
}

export function chromeCandidates(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean)
    return roots.flatMap(root => [
      ["Google", "Chrome", "Application", "chrome.exe"],
      ["Microsoft", "Edge", "Application", "msedge.exe"],
      ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
    ].map(parts => join(root, ...parts)))
  }
  if (platform === "darwin") return [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ]
  return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium",
    "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge", "/usr/bin/brave-browser"]
}

export function findChrome({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  for (const key of ["TOKENBANK_BROWSER_PATH", "CHROME_PATH"]) {
    const custom = env[key]
    if (custom) {
      const path = String(custom).replace(/^~(?=$|[\\/])/, homedir())
      if (exists(path)) return path
    }
  }
  return chromeCandidates(env, platform).find(exists) || null
}

export function profileDir(home = homedir(), accountId) {
  const key = accountId == null ? "default" : String(accountId)
  if (!key.trim()) throw failure("invalid_account", "accountId 不能为空")
  const hash = createHash("sha256").update(key).digest("hex")
  return join(home, ".magpie-tokenbank-auth", "browser-profiles", hash)
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

export function launchBrowser({ chrome, port, dir, url = ORIGIN, headless = false, spawnImpl = spawn }) {
  if (!isTokenBankUrl(url)) throw failure("invalid_origin", "只允许 TokenBank 精确 origin")
  const args = ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=" + port,
    "--user-data-dir=" + dir, "--no-first-run", "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter", "--new-window"]
  if (headless) args.push("--headless=new")
  args.push(url)
  const child = spawnImpl(chrome, args, { stdio: "ignore", windowsHide: headless, detached: false })
  child.on?.("error", () => {})
  return child
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(signal.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve() }, ms)
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
  })
}

async function getJson(url, timeoutMs = 1500, signal) {
  const response = await fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) })
  if (!response.ok) return null
  return response.json()
}

function isLocalSocket(value, port) {
  try {
    const url = new URL(value)
    return url.protocol === "ws:" && url.hostname === "127.0.0.1" && !url.username && !url.password &&
      (!port || url.port === String(port))
  } catch { return false }
}

export async function waitForDevtools(port, { timeoutMs = 25000, pollMs = 250, get = getJson, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    try {
      const info = await get("http://127.0.0.1:" + port + "/json/version", 1200, signal)
      if (isLocalSocket(info?.webSocketDebuggerUrl, port)) return info
    } catch { signal?.throwIfAborted() }
    await sleep(pollMs, signal)
  }
  return null
}

export async function cdp(url, method, params = {}, { timeoutMs = 8000, signal, WebSocketImpl = WebSocket } = {}) {
  if (!isLocalSocket(url)) throw failure("invalid_debugger", "调试接口必须是 127.0.0.1")
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const socket = new WebSocketImpl(url)
    let settled = false
    const done = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      try { socket.close() } catch {}
      if (error) reject(error); else resolve(value)
    }
    const abort = () => done(signal.reason)
    const timer = setTimeout(() => done(failure("cdp_timeout", "CDP 超时")), timeoutMs)
    signal?.addEventListener("abort", abort, { once: true })
    socket.addEventListener("open", () => {
      try { socket.send(JSON.stringify({ id: 1, method, params })) } catch (error) { done(error) }
    })
    socket.addEventListener("message", event => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (message?.id !== 1) return
      if (message.error) done(failure("cdp_error", message.error.message || "CDP 失败"))
      else done(null, message.result)
    })
    socket.addEventListener("error", () => done(failure("cdp_error", "CDP 连接失败")))
    socket.addEventListener("close", () => done(failure("cdp_closed", "CDP 连接关闭")))
    if (signal?.aborted) abort()
  })
}

export async function pageTarget(port, get = getJson, signal) {
  const list = await get("http://127.0.0.1:" + port + "/json/list", 1200, signal)
  if (!Array.isArray(list)) return null
  return list.find(target => target?.type === "page" && isTokenBankUrl(target.url) &&
    isLocalSocket(target.webSocketDebuggerUrl, port)) || null
}

function sessionFromCookies(cookies) {
  const matches = (Array.isArray(cookies) ? cookies : []).filter(cookie => cookie.name === COOKIE_NAME &&
    ["bank.skillpie.cn", ".bank.skillpie.cn"].includes(cookie.domain) && cookie.path === "/" &&
    cookie.secure === true && typeof cookie.value === "string" && cookie.value &&
    !/[;\r\n]/.test(cookie.value))
  // Ambiguous duplicate cookies must never pick an arbitrary account.
  if (matches.length !== 1) return null
  const cookie = matches[0]
  const expires = Number.isFinite(cookie.expires) && cookie.expires > 0 ? cookie.expires * 1000 : 0
  if (expires && expires <= Date.now()) return null
  return { cookie: cookie.value, expires }
}

export function cookieHeaderFromCookies(cookies) {
  const session = sessionFromCookies(cookies)
  return session ? COOKIE_NAME + "=" + session.cookie : undefined
}

export async function readSession(webSocketDebuggerUrl, cdpImpl = cdp, options = {}) {
  const result = await cdpImpl(webSocketDebuggerUrl, "Network.getCookies", { urls: [ORIGIN + "/"] }, options)
  return sessionFromCookies(result?.cookies)
}

function bounded(operation, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = (fn, value) => { signal.removeEventListener("abort", abort); fn(value) }
    const abort = () => finish(reject, signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve().then(operation).then(value => finish(resolve, value), error => finish(reject, error))
  })
}

/** takeSession(cookie) must validate server-side and return a user or { user }. */
export async function browserSignIn({
  startUrl = ORIGIN, takeSession, accountId, profileId, expectedUserId, home = homedir(), chrome,
  timeoutMs = 300000, pollMs = 1000, signal, onStatus, headless = false,
  findChromeImpl = findChrome, freePortImpl = freePort, launchImpl = launchBrowser,
  waitImpl = waitForDevtools, pageTargetImpl = pageTarget, readSessionImpl = readSession,
  cdpImpl = cdp, mkdirImpl = mkdirSync, sleepImpl = sleep,
} = {}) {
  if (!isTokenBankUrl(startUrl)) throw failure("invalid_origin", "只允许 TokenBank 精确 origin")
  if (typeof takeSession !== "function") throw failure("validation_required", "必须提供 takeSession 验证")
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw failure("invalid_timeout", "timeoutMs 必须大于 0")
  signal?.throwIfAborted()
  const exe = chrome || findChromeImpl()
  if (!exe) throw failure("no_browser", "未找到 Chrome、Edge 或 Brave；请设置 TOKENBANK_BROWSER_PATH")
  if (accountId != null && profileId != null && String(accountId) !== String(profileId))
    throw failure("profile_mismatch", "accountId 与 profileId 不一致")
  const dir = profileDir(home, profileId ?? accountId)
  if (activeProfiles.has(dir)) throw failure("profile_busy", "此账户浏览器登录正在进行")
  activeProfiles.add(dir)
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(failure("login_timeout", "等待 TokenBank 登录超时")), timeoutMs)
  const combined = AbortSignal.any([deadline.signal, ...(signal ? [signal] : [])])
  const run = operation => bounded(operation, combined)
  let child, exited = false, info
  try {
    mkdirImpl(dir, { recursive: true, mode: 0o700 })
    const port = await run(() => freePortImpl())
    combined.throwIfAborted()
    child = launchImpl({ chrome: exe, port, dir, url: startUrl, headless })
    child?.once?.("exit", () => { exited = true })
    child?.once?.("error", () => deadline.abort(failure("browser_failed", "浏览器启动失败")))
    onStatus?.({ stage: "opened" })
    const candidate = await run(() => waitImpl(port, { signal: combined, timeoutMs: Math.min(timeoutMs, 25000) }))
    if (!candidate || !isLocalSocket(candidate.webSocketDebuggerUrl, port) || exited)
      throw failure("no_debugger", "专用浏览器调试接口未响应（可能 profile 已被占用）")
    info = candidate
    while (true) {
      combined.throwIfAborted()
      if (exited) throw failure("browser_closed", "登录浏览器已关闭")
      let snapshot
      try {
        const page = await run(() => pageTargetImpl(port, undefined, combined))
        if (page && isTokenBankUrl(page.url) && isLocalSocket(page.webSocketDebuggerUrl, port))
          snapshot = await run(() => readSessionImpl(page.webSocketDebuggerUrl, cdpImpl, { signal: combined }))
      } catch { combined.throwIfAborted() }
      if (snapshot?.cookie) {
        let validated
        try { validated = await run(() => takeSession(snapshot.cookie)) } catch { combined.throwIfAborted() }
        const user = validated?.user || validated
        if (user && typeof user === "object" && user.id != null) {
          if (expectedUserId != null && String(user.id) !== String(expectedUserId))
            throw failure("account_mismatch", "专用浏览器登录账户与预期账户不一致")
          onStatus?.({ stage: "validated" })
          return { cookie: snapshot.cookie, expires: snapshot.expires, user }
        }
      }
      await run(() => sleepImpl(pollMs, combined))
    }
  } finally {
    clearTimeout(timer)
    // Only the child launched above can be closed. Never taskkill by executable name.
    if (child && !exited) {
      if (info?.webSocketDebuggerUrl) {
        try {
          const cleanupSignal = AbortSignal.timeout(1000)
          await bounded(() => cdpImpl(info.webSocketDebuggerUrl, "Browser.close", {},
            { timeoutMs: 1000, signal: cleanupSignal }), cleanupSignal)
        } catch {}
      }
      if (!exited && child.exitCode == null && child.signalCode == null) { try { child.kill() } catch {} }
    }
    activeProfiles.delete(dir)
  }
}

/** Renewal reopens ONLY an account-specific plugin profile and verifies identity. */
export async function renewSession(options = {}) {
  const profileId = options.profileId ?? options.accountId ?? options.auth?.profileId
  const expectedUserId = options.expectedUserId ?? options.auth?.user?.id
  if (profileId == null || expectedUserId == null)
    throw failure("account_required", "续期必须提供原 profileId 与 expectedUserId")
  if (options.auth?.profileId != null && String(profileId) !== String(options.auth.profileId))
    throw failure("profile_mismatch", "续期必须使用原 profileId")
  if (options.auth?.user?.id != null && String(expectedUserId) !== String(options.auth.user.id))
    throw failure("account_mismatch", "续期必须使用原账户 id")
  try {
    return await browserSignIn({ ...options, profileId, expectedUserId, headless: true,
      timeoutMs: options.timeoutMs ?? 30000 })
  } catch (error) {
    if (["account_mismatch", "login_timeout"].includes(error?.code)) return undefined
    throw error
  }
}
