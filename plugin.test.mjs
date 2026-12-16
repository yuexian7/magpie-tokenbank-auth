import test from "node:test"
import assert from "node:assert/strict"
import {buildPlugin} from "./index.mjs"
const json=data=>new Response(JSON.stringify({code:0,data}))
const me={user:{id:7,email:"test@example.com"},account:{balance_nano_usd:3100000000,total_earned_nano_usd:0}}
const auth={type:"oauth",key:"sk-own",access:"sk-own",expires:1,metadata:{portalSession:"cookie",userId:"7",profileId:"profile"}}
test("invite enabled by default and live option overrides it",async()=>{
 for(const enabled of [true,false]){let startUrl; const plugin=await buildPlugin({magpie:{option:()=>enabled}},{fetch:async url=>json(url.endsWith("/me")?me:url.endsWith("/key")?{key:"sk-own"}:{keys:[{id:1,status:"active"}]}),browserModule:{findChrome:()=>true,browserSignIn:async o=>{startUrl=o.startUrl;return {cookie:"cookie",expires:Date.now()+10000,user:me.user}}}})
 const result=await plugin.auth.methods[0].authorize();assert.equal((await result.callback()).type,"success");assert.equal(startUrl,enabled?"https://bank.skillpie.cn/i/pd9d":"https://bank.skillpie.cn")
 }
})
test("loader prevents cross-origin key leakage and strips portal cookies",async()=>{
 let calls=0; const plugin=await buildPlugin({}, {fetch:async(input,init)=>{calls++;const req=input instanceof Request?input:null;const h=req?.headers??init.headers;assert.equal(h.get("cookie"),null);assert.equal(h.get("authorization"),"Bearer sk-own");return new Response("ok")}})
 const loader=await plugin.auth.loader(async()=>auth)
 await assert.rejects(loader.fetch("https://evil.test/v1/chat/completions"));assert.equal(calls,0)
 const req=new Request("https://bank.skillpie.cn/v1/chat/completions",{method:"POST",headers:{Cookie:"tb_portal_session=secret"},body:"{}"})
 assert.equal((await loader.fetch(req)).status,200);assert.equal(calls,1)
})
test("usage verifies account identity before portfolio queries",async()=>{
 let calls=0;const plugin=await buildPlugin({}, {fetch:async()=>{calls++;return json({...me,user:{id:8}})}})
 const out=await plugin.auth.usage(async()=>auth);assert.equal(out.windows.length,0);assert.equal(calls,1)
})
test("refresh does not fabricate expiry for unchanged cookie",async()=>{
 const plugin=await buildPlugin({}, {browserModule:{renewSession:async()=>({cookie:"new",expires:100,user:me.user})}})
 assert.equal(await plugin.auth.refresh({...auth,expires:100}),undefined)
})
test("refresh verifies renewed account and retrieves its own key",async()=>{
 const expiry=Date.now()+3600000;const plugin=await buildPlugin({}, {fetch:async url=>json(url.endsWith("/me")?me:url.endsWith("/key")?{key:"sk-own"}:{keys:[{id:1,status:"active"}]}),browserModule:{renewSession:async()=>({cookie:"new",expires:expiry,user:me.user})}})
 const out=await plugin.auth.refresh(auth);assert.equal(out.expires,expiry);assert.equal(out.metadata.portalSession,"new");assert.equal(out.access,"sk-own")
})
test("completed check-in never posts again",async()=>{
 const plugin=await buildPlugin({}, {fetch:async(url,init)=>{assert.equal(init.method,"GET");return json(url.endsWith("/me")?me:{enabled:true,checked_today:true})}})
 assert.equal((await plugin.auth.checkin(async()=>auth)).outcome,"done")
})
test("models are intersection of accessible gateway and portal detail",async()=>{
 const plugin=await buildPlugin({}, {fetch:async url=>url.includes("/api/portal/")?json({groups:[{models:[{id:"a",context_window:1000000},{id:"b"}]}]}):new Response(JSON.stringify({data:[{id:"a"}]}))})
 const models=await plugin.provider.models({models:{}},{auth});assert.deepEqual(Object.keys(models),["a"]);assert.equal(models.a.limit.context,1000000);assert.equal(models.a.rate,undefined)
})
test("password sign-in stores secrets only with explicit consent and renews same account",async()=>{
 const send=async(url,init)=>{
   if(url.endsWith("/login")){assert.equal(JSON.parse(init.body).email,"test@example.com");return new Response(JSON.stringify({code:0,data:{session_expires_ms:3600000}}),{headers:{"set-cookie":"tb_portal_session=new-cookie; Path=/; Secure; HttpOnly"}})}
   return json(url.endsWith("/me")?me:url.endsWith("/key")?{key:"sk-own"}:{keys:[{id:1,status:"active"}]})
 }
 const plugin=await buildPlugin({}, {fetch:send})
 const method=plugin.auth.methods.find(m=>m.label.includes("邮箱"))
 for(const consent of ["no","yes"]){
   const attempt=await method.authorize({email:"test@example.com",password:"private",rememberPassword:consent})
   const saved=await attempt.callback();assert.equal(saved.type,"success");assert.ok(saved.expires>Date.now());assert.equal(saved.metadata.loginPassword,consent==="yes"?"private":undefined)
   if(consent==="yes"){const renewed=await plugin.auth.refresh({...saved,expires:1});assert.equal(renewed.metadata.userId,"7");assert.equal(renewed.metadata.portalSession,"new-cookie")}
 }
})
test("model protocols and vision capabilities are preserved per group",async()=>{
 const plugin=await buildPlugin({}, {fetch:async url=>url.includes("/api/portal/")?json({groups:[{protocol:"anthropic-messages",models:[{id:"a",input:["text","image"],reasoning_efforts:{low:"low",off:null}}]},{protocol:"openai-completions",models:[{id:"b"}]}]}):new Response(JSON.stringify({data:[{id:"a"},{id:"b"}]}))})
 const models=await plugin.provider.models({models:{}},{auth});assert.equal(models.a.api.npm,"@ai-sdk/anthropic");assert.equal(models.b.api.npm,"@ai-sdk/openai-compatible");assert.equal(models.a.capabilities.input.image,true);assert.equal(models.a.capabilities.reasoning,true)
})
