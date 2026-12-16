import test from "node:test"
import assert from "node:assert/strict"
import { cookieValue, callJSON, getMe, accessKey, verifyKeyCookie, marketStats, buildUsage, toModel } from "./api.mjs"
const response = data => new Response(JSON.stringify({code:0,data}), {headers:{"content-type":"application/json"}})
test("cookie validation and exact-origin requests prevent credential leaks", async () => {
  for (const c of ["", "a;b", "x\ny", "tb_portal_session=abc"]) assert.throws(()=>cookieValue(c))
  let called=false; await assert.rejects(callJSON("https://bank.skillpie.cn.evil.test",{cookie:"secret",fetchImpl:async()=>{called=true}})); assert.equal(called,false)
  await callJSON("https://bank.skillpie.cn/api/portal/me",{cookie:"opaque",fetchImpl:async (url,init)=>{assert.equal(init.headers.get("cookie"),"tb_portal_session=opaque");assert.equal(init.redirect,"error");return response({})}})
})
test("API error text never exposes credentials or server response", async()=>{
  await assert.rejects(callJSON("https://bank.skillpie.cn/api/portal/me",{fetchImpl:async()=>{throw Error("sk-private-secret")}}),e=>!e.message.includes("private"))
})
test("portal identities require a stable user id and revoked sessions expire",async()=>{
  await assert.rejects(getMe("cookie",{fetchImpl:async()=>response({user:{email:"x"}})}))
  await assert.rejects(getMe("cookie",{fetchImpl:async()=>new Response("{}",{status:401})}),e=>e.signIn==="expired")
})
test("retrieves own existing access key without mutation",async()=>{
  const result=await accessKey("cookie",{fetchImpl:async(url,init)=>{assert.equal(init.method,"GET");return response(url.endsWith("/key")?{key:"sk-own"}:{keys:[{id:3,status:"active"}]})}})
  assert.equal(result.key,"sk-own")
})
test("pasted API key cannot be linked to another portal account",async()=>{
  await assert.rejects(verifyKeyCookie("sk-other","cookie",{fetchImpl:async url=>response(url.endsWith("/me")?{user:{id:7}}:url.endsWith("/key")?{key:"sk-own"}:{keys:[{id:3}]})}),/不匹配/)
})
test("MT units and four-hour return use genuine quote not inverse price",()=>{
  const now=1800000000000; const s=marketStats({quote_micros:621600000,wc_per_mt:40,bucket_start_ms:now,history:[{bucket_start_ms:now-14400000,quote_micros:600000000},{bucket_start_ms:now,quote_micros:621600000}]})
  assert.equal(s.price,15.54);assert.ok(Math.abs(s.change-3.6)<1e-8)
  assert.equal(marketStats({quote_micros:621600000,history:[{bucket_start_ms:now,quote_micros:621600000}]}).change,undefined)
})
test("investment windows never affect routing and missing data is not zero",()=>{
  const out=buildUsage({user:{id:7},account:{balance_nano_usd:3100000000,total_earned_nano_usd:500000000}}, {quote_micros:621600000,wc_per_mt:40}, {balance_nano_wc:80000000000})
  assert.equal(out.windows[0].balance,3.1)
  assert.equal(out.windows.find(w=>w.name==="MT 持仓").balance,2)
  for(const w of out.windows.slice(1))assert.equal(w.aside,true)
  assert.equal(buildUsage({user:{id:7}},undefined,undefined).windows[0].balance,undefined)
})
test("unreported prices and rates remain unknown rather than free",()=>{
  const model=toModel({id:"test"});assert.equal(model.cost,undefined);assert.equal(model.free,undefined);assert.equal(model.rate,undefined)
  assert.equal(toModel({id:"test",rate:0.5}).rate,0.5)
})
