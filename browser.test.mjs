import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { ORIGIN, COOKIE_NAME, chromeCandidates, findChrome, profileDir, isTokenBankUrl,
  freePort, launchBrowser, pageTarget, readSession, cookieHeaderFromCookies, cdp,
  browserSignIn, renewSession, waitForDevtools } from "./browser.mjs"

const ws = "ws://127.0.0.1:9222/devtools/page/owned"
const cookie = (overrides = {}) => ({ name: COOKIE_NAME, value: "opaque-session",
  domain: "bank.skillpie.cn", path: "/", secure: true, expires: Date.now() / 1000 + 3600, ...overrides })
function fixture(overrides = {}) {
  const child = new EventEmitter()
  const state = { kills: 0, launches: [], calls: [] }
  child.kill = () => { state.kills++; child.emit("exit", 0); return true }
  const options = { chrome: "/fake/chrome", home: "/fake/home", timeoutMs: 100, pollMs: 1,
    mkdirImpl() {}, freePortImpl: async () => 9222,
    launchImpl: args => { state.launches.push(args); return child },
    waitImpl: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/owned" }),
    pageTargetImpl: async () => ({ type: "page", url: ORIGIN, webSocketDebuggerUrl: ws }),
    readSessionImpl: async () => ({ cookie: "session-value", expires: 12345678900000 }),
    cdpImpl: async (...args) => { state.calls.push(args); return {} },
    takeSession: async () => ({ id: 7, username: "tester" }), ...overrides }
  return { options, child, state }
}

 test("only exact HTTPS origin without credentials is accepted", () => {
  assert.equal(isTokenBankUrl(ORIGIN + "/portal"), true)
  for (const value of ["https://bank.skillpie.cn.evil.test", "http://bank.skillpie.cn",
    "https://evil.test/bank.skillpie.cn", "https://bank.skillpie.cn:444", "https://user@bank.skillpie.cn", "garbage"])
    assert.equal(isTokenBankUrl(value), false)
})

 test("profile is isolated and account IDs cannot traverse paths", () => {
  const first = profileDir("/home/test", "../account")
  assert.ok(first.includes(".magpie-tokenbank-auth"))
  assert.ok(!first.endsWith("account"))
  assert.equal(first, profileDir("/home/test", "../account"))
  assert.notEqual(first, profileDir("/home/test", "other"))
  assert.throws(() => profileDir("/home/test", " "), { code: "invalid_account" })
})

 test("browser discovery honors TOKENBANK_BROWSER_PATH", () => {
  assert.equal(findChrome({ env: { TOKENBANK_BROWSER_PATH: "/custom/browser" },
    exists: path => path === "/custom/browser" }), "/custom/browser")
  assert.equal(findChrome({ env: {}, exists: () => false }), null)
  assert.ok(chromeCandidates({ PROGRAMFILES: "C:/Programs" }, "win32").some(path => path.endsWith("msedge.exe")))
})

 test("launch binds debugger to loopback and only dedicated profile", () => {
  let observed
  launchBrowser({ chrome: "/fake", port: 9222, dir: "/dedicated", headless: true,
    spawnImpl: (...args) => { observed = args; return new EventEmitter() } })
  assert.ok(observed[1].includes("--remote-debugging-address=127.0.0.1"))
  assert.ok(observed[1].includes("--user-data-dir=/dedicated"))
  assert.ok(observed[1].includes("--headless=new"))
  assert.equal(observed[2].stdio, "ignore")
  assert.throws(() => launchBrowser({ url: "https://evil.test" }), { code: "invalid_origin" })
})

 test("freePort allocates a loopback port", async () => {
  const port = await freePort()
  assert.ok(Number.isInteger(port) && port > 0)
})

 test("page selection never falls back to unrelated or remote targets", async () => {
  const valid = { type: "page", url: ORIGIN + "/login", webSocketDebuggerUrl: ws }
  const list = [{ ...valid, url: ORIGIN + ".evil.test" }, { ...valid,
    webSocketDebuggerUrl: "ws://evil.test:9222/page" }, valid]
  assert.equal(await pageTarget(9222, async () => list), valid)
  assert.equal(await pageTarget(9222, async () => list.slice(0, 2)), null)
})

 test("cookie CDP query is scoped; output is pure value and milliseconds", async () => {
  const wanted = cookie({ expires: 4102444800 })
  const session = await readSession(ws, async (url, method, params) => {
    assert.equal(url, ws)
    assert.equal(method, "Network.getCookies")
    assert.deepEqual(params, { urls: [ORIGIN + "/"] })
    return { cookies: [cookie({ name: "unrelated" }), wanted] }
  })
  assert.deepEqual(session, { cookie: "opaque-session", expires: 4102444800000 })
  assert.equal(cookieHeaderFromCookies([wanted]), "tb_portal_session=opaque-session")
  assert.equal((await readSession(ws, async () => ({ cookies: [cookie({ expires: -1 })] }))).expires, 0)
})

 test("foreign, expired, unsafe and ambiguous cookies are rejected", async () => {
  for (const item of [cookie({ domain: ".skillpie.cn" }), cookie({ domain: "evil.test" }),
    cookie({ expires: 1 }), cookie({ secure: false }), cookie({ path: "/other" }),
    cookie({ value: "x; another=y" }), cookie({ value: "x\r\ny" })]) {
    assert.equal(await readSession(ws, async () => ({ cookies: [item] })), null)
    assert.equal(cookieHeaderFromCookies([item]), undefined)
  }
  assert.equal(await readSession(ws, async () => ({ cookies: [cookie(), cookie()] })), null)
})

 test("CDP settles on reply and closes its own socket", async () => {
  class Socket extends EventTarget {
    constructor() { super(); Socket.last = this; queueMicrotask(() => this.dispatchEvent(new Event("open"))) }
    send(value) { this.sent = JSON.parse(value); queueMicrotask(() =>
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id: 1, result: { ok: true } }) }))) }
    close() { this.closed = true }
  }
  assert.deepEqual(await cdp(ws, "Example", {}, { WebSocketImpl: Socket }), { ok: true })
  assert.equal(Socket.last.closed, true)
  await assert.rejects(cdp("ws://evil.test/a", "Example"), { code: "invalid_debugger" })
})

 test("CDP handles premature close, timeout and cancellation", async () => {
  class Socket extends EventTarget {
    close() { this.closed = true }
  }
  await assert.rejects(cdp(ws, "Example", {}, { WebSocketImpl: Socket, timeoutMs: 5 }), { code: "cdp_timeout" })
  class Closed extends Socket {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event("close"))) }
  }
  await assert.rejects(cdp(ws, "Example", {}, { WebSocketImpl: Closed }), { code: "cdp_closed" })
  const controller = new AbortController()
  const pending = cdp(ws, "Example", {}, { WebSocketImpl: Socket, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
})

 test("sign-in validates cookie and cleans up only owned child", async () => {
  const { options, state } = fixture({ expectedUserId: "7", accountId: "account-7",
    takeSession: async value => { assert.equal(value, "session-value"); return { id: 7 } } })
  assert.deepEqual(await browserSignIn(options), { cookie: "session-value", expires: 12345678900000, user: { id: 7 } })
  assert.equal(state.kills, 1)
  assert.ok(state.launches[0].dir.endsWith(profileDir("/fake/home", "account-7").split(/[\\/]/).pop()))
  assert.equal(state.calls[0][1], "Browser.close")
})

 test("validation required, mismatched account and pre-cancel do not leak", async () => {
  await assert.rejects(browserSignIn({}), { code: "validation_required" })
  const mismatch = fixture({ expectedUserId: 8 })
  await assert.rejects(browserSignIn(mismatch.options), { code: "account_mismatch" })
  assert.equal(mismatch.state.kills, 1)
  const controller = new AbortController(); controller.abort()
  const cancelled = fixture({ signal: controller.signal })
  await assert.rejects(browserSignIn(cancelled.options), { name: "AbortError" })
  assert.equal(cancelled.state.launches.length, 0)
})

 test("timeout and cancellation interrupt hung validation/startup and release profile", async () => {
  const timed = fixture({ timeoutMs: 10, takeSession: () => new Promise(() => {}) })
  await assert.rejects(browserSignIn(timed.options), { code: "login_timeout" })
  assert.equal(timed.state.kills, 1)
  const controller = new AbortController()
  const cancelled = fixture({ signal: controller.signal, waitImpl: () => new Promise(() => {}) })
  const pending = browserSignIn(cancelled.options)
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(pending, { name: "AbortError" })
  assert.equal(cancelled.state.kills, 1)
  assert.ok(await browserSignIn(fixture().options))
})

 test("unrelated target never exposes a cookie to validation", async () => {
  let reads = 0, validations = 0
  const { options, state } = fixture({ timeoutMs: 10,
    pageTargetImpl: async () => ({ url: "https://evil.test", webSocketDebuggerUrl: ws }),
    readSessionImpl: async () => { reads++; return {} }, takeSession: async () => { validations++ } })
  await assert.rejects(browserSignIn(options), { code: "login_timeout" })
  assert.equal(reads, 0); assert.equal(validations, 0); assert.equal(state.kills, 1)
})

 test("renew uses original profile, headless and mandatory stable account identity", async () => {
  await assert.rejects(renewSession({}), { code: "account_required" })
  const valid = fixture({ auth: { profileId: "old-profile", user: { id: 7 } } })
  assert.ok(await renewSession(valid.options))
  assert.equal(valid.state.launches[0].headless, true)
  assert.equal(valid.state.launches[0].dir, profileDir("/fake/home", "old-profile"))
  assert.equal(await renewSession(fixture({ accountId: "old-profile", expectedUserId: 9 }).options), undefined)
})

test("same profile concurrency is rejected and a finished profile can be reused", async () => {
  const controller = new AbortController()
  const first = fixture({ signal: controller.signal, waitImpl: () => new Promise(() => {}) })
  const pending = browserSignIn(first.options)
  await assert.rejects(browserSignIn(fixture().options), { code: "profile_busy" })
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.ok(await browserSignIn(fixture().options))
})

test("untrusted debugger is not closed; exited child is not killed", async () => {
  const remote = fixture({ waitImpl: async () => ({ webSocketDebuggerUrl: "ws://evil.test:9222/browser" }) })
  await assert.rejects(browserSignIn(remote.options), { code: "no_debugger" })
  assert.equal(remote.state.calls.length, 0)
  const exited = fixture()
  exited.options.waitImpl = async () => { exited.child.emit("exit", 0); return { webSocketDebuggerUrl: ws } }
  await assert.rejects(browserSignIn(exited.options), { code: "no_debugger" })
  assert.equal(exited.state.kills, 0)
})

test("renewal cannot override original auth profile or identity", async () => {
  await assert.rejects(renewSession({ auth: { profileId: "original", user: { id: 7 } },
    profileId: "different" }), { code: "profile_mismatch" })
  await assert.rejects(renewSession({ auth: { profileId: "original", user: { id: 7 } },
    expectedUserId: 8 }), { code: "account_mismatch" })
})

test("DevTools rejects remote endpoints and respects cancellation", async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(waitForDevtools(9222, { signal: controller.signal }), { name: "AbortError" })
  assert.equal(await waitForDevtools(9222, { timeoutMs: 5, pollMs: 1,
    get: async () => ({ webSocketDebuggerUrl: "ws://evil.test:9222/browser" }) }), null)
})
