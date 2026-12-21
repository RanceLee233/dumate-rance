import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { desktopUserDataDir } from "./paths.mjs"
import { importModels } from "./models.mjs"
import { normalizeReasoningBody } from "./reasoning.mjs"

export function clientHeaders(version = process.env.DUMATE_APP_VERSION?.trim()) {
  return {
    "dumate-version": /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ? version : "1.0.102",
    "X-Dumate-Client-Type": "desktop",
  }
}

export function gatewayHeaders(auth, token) {
  const headers = new Headers({
    ...clientHeaders(),
    "X-Dumate-Prd-Source": "personal",
    Authorization: "Bearer " + token,
  })
  if (auth.source === "desktop") {
    if (/^[a-z0-9_-]{1,100}$/i.test(auth.accountId || "")) headers.set("X-Dumate-Account-Id", auth.accountId)
    try {
      const path = join(desktopUserDataDir(), "qianfan_desk_xdg/data/sts/device_id.json")
      const stat = statSync(path)
      if (stat.isFile() && stat.size < 4096) {
        const id = JSON.parse(readFileSync(path, "utf8")).device_id
        if (typeof id === "string" && /^1\|[a-z]+\.[a-f0-9]{64}$/i.test(id)) headers.set("X-Dumate-Device-Id", id)
      }
    } catch { /* Older installations may not have a device id. */ }
  }
  return headers
}

export function liveModels(rows) {
  if (!Array.isArray(rows)) throw new Error("DuMate 模型目录格式异常")
  const source = Object.fromEntries(rows.filter(m => typeof m?.id === "string").map(m => [m.id, {
    id: m.id, limit: m.limit, modalities: m.modalities, tool_call: m.tool_call,
    reasoning: m.reasoning === true || ["always", "optional", "enabled", "auto"].includes(m.thinking?.mode),
  }]))
  const { models } = importModels({ provider: { QianfanPersonalQuota: { models: source } } })
  for (const m of Object.values(models)) {
    m.capabilities = {
      reasoning: m.reasoning, toolcall: m.tool_call, attachment: m.attachment,
      input: Object.fromEntries(m.modalities.input.map(type => [type, true])),
    }
  }
  return models
}

// Estimate text only. Leave smaller caller budgets and the conversation intact.
export function prepareBody(body, models) {
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) body = new TextDecoder().decode(body)
  let request
  try { request = JSON.parse(body) } catch { return { body } }
  const model = request?.model
  if (typeof model !== "string") return { body }
  const limit = models?.[model]?.limit
  const large = ["deepseek-v41-flash", "model-text"].includes(model)
  const context = limit?.context ?? (large ? 1_000_000 : 0)
  if (context) {
    let cap = limit?.output ?? context
    if (large) cap = Math.min(cap, 128_000)
    const keys = ["max_tokens", "max_completion_tokens"].filter(k => Number.isSafeInteger(request[k]) && request[k] > 0)
    if (keys.length) {
      const text = JSON.stringify([request.messages, request.tools, request.response_format])
      const nonAscii = text.replace(/[\x00-\x7f]/g, "").length
      const estimate = Math.ceil((text.length - nonAscii) / 3 + nonAscii + 8 * (request.messages?.length || 0))
      const remaining = Math.max(1024, context - estimate - 2048)
      for (const k of keys) request[k] = Math.min(request[k], cap, remaining)
      body = JSON.stringify(request)
    }
  }
  return { model, body: normalizeReasoningBody(body) }
}

export function modelTag(real) {
  if (!real || !/^[a-z0-9._/-]{1,160}$/i.test(real)) return ""
  return real.replace(/^deepseek-v4\.?1-flash/i, "DS4.1F").replace(/-low-latency/i, "")
    .replace(/^(.{10}).+(-\d{4})$/, "$1$2").slice(0, 16)
}

export async function explainError(res) {
  if (![400, 403, 404, 429].includes(res.status)) return res
  const data = await res.clone().json().catch(() => null)
  const error = data?.error
  const detail = [error?.code, error?.message].join(" ")
  let hint
  if (res.status === 429) hint = "请求受限，请稍后重试并检查个人积分及并发限制"
  else if (/model_access_denied|model_not_found/i.test(detail)) hint = "当前账号无权使用此模型或模型已下线，请刷新模型列表，或手动选择 dumate/model-text 自动路由"
  else if (res.status === 403) hint = "访问被拒绝，请检查账号权限和客户端版本"
  else if (/required headers invalid/i.test(detail)) hint = "桌面信息校验失败，请更新 DuMate 并重新导入桌面登录态"
  else if (/invalid_argument|context_length_exceeded/i.test(detail)) hint = "请检查请求参数，长对话可缩短历史或降低最大输出"
  if (!hint) return res
  const headers = new Headers({ "X-Magpie-Sign-In": "kept" })
  if (res.headers.has("retry-after")) headers.set("retry-after", res.headers.get("retry-after"))
  return Response.json({ error: {
    ...(typeof error === "object" ? error : {}),
    message: hint + (error?.message ? "（" + error.message + "）" : ""),
  } }, { status: res.status, headers })
}
