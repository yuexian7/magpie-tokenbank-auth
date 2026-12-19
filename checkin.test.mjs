import test from "node:test"
import assert from "node:assert/strict"
import {buildPlugin} from "./index.mjs"
const auth={metadata:{portalSession:"cookie",userId:"7"}}
const me={user:{id:7},account:{balance_nano_usd:1e9}}
const json=data=>new Response(JSON.stringify({code:0,data}))
test("official bodyless POST confirmation survives failed status reread",async()=>{
 let reads=0,posts=0
 const p=await buildPlugin({}, {fetch:async(url,init)=>{
  if(url.endsWith("/me")) return json(me)
  if(url.endsWith("/status")){reads++;if(reads>1)throw Error("offline");return json({enabled:true,checked_today:false})}
  posts++;assert.equal(init.method,"POST");assert.equal(init.body,undefined);return json({checked_today:true,streak:2})
 }})
 const out=await p.auth.checkin(async()=>auth);assert.equal(out.outcome,"claimed");assert.equal(out.streak,2);assert.equal(posts,1);assert.equal(reads,1);assert.equal(out.credit,undefined)
})
test("disabled or removed activity is inactive, not retryable failure",async()=>{
 for(const status of [0,404,405,410]){let posts=0;const p=await buildPlugin({}, {fetch:async(url,init)=>{if(init.method==="POST")posts++;return url.endsWith("/me")?json(me):status?new Response("{}",{status}):json({enabled:false})}});assert.equal((await p.auth.checkin(async()=>auth)).outcome,"inactive");assert.equal(posts,0)}
})
test("expired session tells user to relogin without exposing credentials",async()=>{
 const p=await buildPlugin({}, {fetch:async()=>new Response("{}",{status:401})});const out=await p.auth.checkin(async()=>auth);assert.equal(out.signIn,"expired");assert.match(out.message,/重新登录/);assert.ok(!out.message.includes("cookie"))
})
test("key-only and mismatched accounts cannot claim",async()=>{
 let calls=0;const p=await buildPlugin({}, {fetch:async()=>{calls++;return json({...me,user:{id:8}})}});assert.equal((await p.auth.checkin(async()=>({key:"sk-x"}))).outcome,"ineligible");assert.equal(calls,0);assert.equal((await p.auth.checkin(async()=>auth)).outcome,"failed");assert.equal(calls,1)
})
test("unconfirmed successful post requires a verified status before claiming",async()=>{
 let statusReads=0;const p=await buildPlugin({}, {fetch:async url=>json(url.endsWith("/me")?me:url.endsWith("/status")?{enabled:true,checked_today:++statusReads>1}:{})});assert.equal((await p.auth.checkin(async()=>auth)).outcome,"claimed");assert.equal(statusReads,2)
})