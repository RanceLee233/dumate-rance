import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../index.mjs"
import { gatewayHeaders, prepareBody, explainError, clientHeaders } from "../gateway.mjs"

const auth = {type:"oauth", cookies:[{name:"session", value:"fixture", domain:".baidu.com"}]}
const get = async () => auth
const model = { id:"model-text", limit:{input:1000000,output:384000}, headers:{private:true} }

test("live catalog replaces obsolete choices, scopes failures and tags the unchanged SSE stream", async t => {
  let fail = false, tag
  const hooks = await plugin({magpie:{tag:(provider, tags) => { tag = [provider, tags] }}})
  const config = { models: { obsolete:{} } }
  const stream = new Response("data: [DONE]\n\n", {headers:{"x-dumate-gw-realmodel":"deepseek-v4.1-flash-low-latency-1214"}})
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect,"error")
    if (url.endsWith("token/get")) return Response.json({code:0,result:{token:"fixture"}})
    assert.equal(init.headers.get("x-dumate-prd-source"),"personal")
    if (url.endsWith("/models")) return fail ? new Response("",{status:503}) :
      Response.json({data:[model,{...model,id:"model-tm-deepseek"}]})
    assert.equal(JSON.parse(init.body).model,"model-text")
    return stream
  })
  const list = await hooks.provider.models(config,{auth})
  assert.deepEqual(Object.keys(list),["deepseek-1017-1m","deepseek-1017-200k","model-text"])
  assert.equal(list["model-text"].headers,undefined)
  assert.equal(list["model-text"].limit.context,1000000)
  fail = true
  const cached = await hooks.provider.models(config,{auth})
  assert.equal(cached[Symbol.for("magpie.fellBack")],true)
  assert.deepEqual(Object.keys(cached),["deepseek-1017-1m","deepseek-1017-200k","model-text"])
  const other = await hooks.provider.models(config,{auth:{...auth,cookies:[{name:"other",value:"2"}]}})
  assert.deepEqual(Object.keys(other),["obsolete"])
  const loader = await hooks.auth.loader(get)
  const res = await loader.fetch(loader.baseURL+"/chat/completions",{body:JSON.stringify({model:"model-text",stream:true})})
  assert.equal(res,stream)
  assert.deepEqual(tag,["dumate",{"model-text":"DS4.1F-1214"}])
  assert.equal(await res.text(),"data: [DONE]\n\n")
})

test("limit both output fields without rewriting history or small budgets", () => {
  const body = {model:"deepseek-v41-flash",max_tokens:384000,max_completion_tokens:512,messages:[]}
  const prepare = () => JSON.parse(prepareBody(JSON.stringify(body)).body)
  assert.equal(prepare().max_tokens,128000)
  body.messages.push({role:"user",content:"测".repeat(930000)})
  const long = prepare()
  assert.ok(long.max_tokens > 60000 && long.max_tokens < 70000)
  assert.equal(long.max_completion_tokens,512)
  assert.deepEqual(long.messages,body.messages)
})

test("desktop device metadata is validated and not used for manual sign-in", t => {
  const root = mkdtempSync(join(tmpdir(),"dumate-fixture-"))
  const old = process.env.DUMATE_USER_DATA_DIR
  process.env.DUMATE_USER_DATA_DIR = root
  t.after(() => {
    if (old === undefined) delete process.env.DUMATE_USER_DATA_DIR
    else process.env.DUMATE_USER_DATA_DIR = old
    rmSync(root,{recursive:true,force:true})
  })
  const path = join(root,"qianfan_desk_xdg/data/sts")
  mkdirSync(path,{recursive:true})
  const file = join(path,"device_id.json")
  const id = "1|macos."+"a".repeat(64)
  writeFileSync(file,JSON.stringify({device_id:id}))
  const read = source => gatewayHeaders({source},"test").get("x-dumate-device-id")
  assert.equal(read("desktop"),id)
  assert.equal(read("manual"),null)
  writeFileSync(file,'{"device_id":"bad"}')
  assert.equal(read("desktop"),null)
})

test("status and retry metadata survive explanations", async () => {
  for (const [status,code,match] of [[403,"model_access_denied",/model-text/],[429,"rate_limit_exceeded",/稍后/],[400,"required headers invalid",/桌面/]]) {
    const r = await explainError(Response.json({error:{code}},{status,headers:{"Retry-After":"45"}}))
    assert.equal(r.status,status)
    assert.equal(r.headers.get("Retry-After"),"45")
    const {error} = await r.json()
    assert.equal(error.code,code)
    assert.match(error.message,match)
  }
})

test("check-in sends version on all legs, verifies actual credit and avoids a second POST", async t => {
  const hooks = await plugin()
  const requests = []
  let issued = false
  t.mock.method(globalThis,"fetch",async (url, init) => {
    requests.push(new Headers(init.headers))
    if (init.method === "POST") issued = true
    return Response.json({code:0,result:{hasIssued:issued,totalPoints:issued?72:30}})
  })
  const result = await hooks.auth.checkin(get)
  assert.equal(result.outcome,"claimed")
  assert.equal(result.credit,42)
  assert.equal((await hooks.auth.checkin(get)).outcome,"done")
  assert.equal(requests.length,4)
  for (const h of requests) {
    assert.equal(h.get("dumate-version"),clientHeaders()["dumate-version"])
    assert.equal(h.get("x-dumate-client-type"),"desktop")
  }
  assert.equal(clientHeaders("1.0.109")["dumate-version"],"1.0.109")
  assert.equal(clientHeaders("invalid")["dumate-version"],"1.0.102")
})

test("strict IDs select distinct upstream routes and reject unverified bytes before delivery", async t => {
  const hooks = await plugin()
  const loader = await hooks.auth.loader(get)
  const url = loader.baseURL + "/chat/completions"
  const exact = "deepseek-v4.1-flash-low-latency-1017"
  let real = exact, sent, calls = 0, cancelled = 0
  t.mock.method(globalThis, "fetch", async (target, init) => {
    if (target.endsWith("token/get")) return Response.json({code:0,result:{token:"fixture"}})
    calls++
    sent = JSON.parse(init.body)
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("private payload")) },
      cancel() { cancelled++ },
    })
    return new Response(body, {headers:real ? {"x-dumate-gw-realmodel":real} : {}})
  })
  for (const [id, upstream, cap] of [
    ["deepseek-1017-1m", "model-text", 128000],
    ["deepseek-1017-200k", "model-tm-deepseek", 32000],
  ]) {
    real = exact
    const request = new Request(url, {method:"POST", body:JSON.stringify({model:id, max_tokens:400000})})
    const ok = await loader.fetch(request)
    assert.equal(sent.model, upstream)
    assert.equal(sent.max_tokens, cap)
    assert.equal(ok.status, 200)
    await ok.body.cancel()
    for (real of [null, "kimi-k3.1-pro", exact.replace("1017","1214"), exact + "-other"]) {
      const before = cancelled
      const res = await loader.fetch(url, {body:JSON.stringify({model:id, stream:!!real})})
      assert.equal(sent.model, upstream)
      assert.equal(res.status, 409)
      assert.equal(cancelled, before + 1)
      const data = await res.json()
      assert.equal(data.error.code, "dumate_version_mismatch")
      assert.doesNotMatch(JSON.stringify(data), /private payload/)
    }
  }
  assert.equal(calls, 10)
})
