// 让 Bilibili Index 模型支持工具调用的 magpie 网关中间件。
//
// 上游接口只要收到 tools 且 tool_choice 不是 "none" 就返回 400，但设成 "none"
// 时仍会把工具说明写进提示词，模型会用文字写出调用：
//   <tool_call><function=名称><parameter=参数>值</parameter></function></tool_call>
// 所以请求时改 tool_choice，回复时再把这段文字还原成标准的 tool_calls。
//
// 只处理 Chat Completions 协议，其他协议原样放行。

// 能用工具的模型：还原调用
const TOOL_MODELS = ["Index-Nailong-9B", "Index-Translate-9B"]
// 不适合用工具的模型：去掉工具，只聊天和翻译。
// 实测 2B 模型连打招呼都会乱执行命令，35B 不读文件就编造内容，Homura-9B 从不调用工具
const CHAT_MODELS = ["Index-Translate-35B-A3B", "Index-Translate-2B", "Index-Nailong-2B", "Index-Homura-2B", "Index-Homura-9B"]
// 上下文长度，没列出的按 32768 算
const CONTEXT = { "index-nailong-9b": 262144, "index-nailong-2b": 262144, "index-translate-35b-a3b": 24576 }
const DEFAULT_MAX_OUTPUT = 32768
const TAG = /<\/?(?:tool_call>|function\b|parameter\b)/
const OPENERS = ["<tool_call>", "<function="]

export function onProvider(body, ctx) {
  // 换供应商重试时会再次调用，先清掉上一次的状态
  ctx.state.indexTools = null
  if (ctx.protocol !== "chat") return
  const name = modelName(ctx)
  const useTools = listed(ctx.options?.models, TOOL_MODELS, name)
  if (!useTools && !listed(ctx.options?.chatModels, CHAT_MODELS, name)) return
  const fixed = fitUpstream(body, ctx, name)
  return (useTools ? offerTools(body, ctx) : dropTools(body)) || fixed ? body : undefined
}

// 上游还有两条限制，不满足同样只回一个笼统的 400：
// 输入加 max_tokens 不能超过上下文长度；system 消息只能有一条，且在最前面
function fitUpstream(body, ctx, name) {
  let changed = false
  // 回复最多占上下文的八分之一，其余留给输入
  const limit = Math.min(Number(ctx.options?.maxOutput) || DEFAULT_MAX_OUTPUT, (CONTEXT[name] ?? 32768) / 8)
  for (const k of ["max_tokens", "max_completion_tokens"]) {
    if (body[k] > limit) {
      body[k] = limit
      changed = true
    }
  }
  const isSystem = (m) => m?.role === "system" || m?.role === "developer"
  const msgs = Array.isArray(body.messages) ? body.messages : []
  if (msgs.some((m, i) => i > 0 && isSystem(m))) {
    const content = msgs.filter(isSystem).map((m) => textOf(m.content)).filter(Boolean).join("\n\n")
    body.messages = [{ role: "system", content }, ...msgs.filter((m) => !isSystem(m))]
    changed = true
  }
  return changed
}

function textOf(content) {
  if (typeof content === "string") return content
  return Array.isArray(content) ? content.map((p) => p?.text ?? "").join("\n") : ""
}

function dropTools(body) {
  let changed = false
  for (const k of ["tools", "tool_choice", "parallel_tool_calls"]) {
    if (k in body) {
      delete body[k]
      changed = true
    }
  }
  return changed
}

function offerTools(body, ctx) {
  if (!Array.isArray(body.tools) || !body.tools.length || body.tool_choice === "none") return

  const allowed = allowedNames(body.tool_choice)
  if (!allowed) return
  const tools = {}
  for (const t of body.tools) {
    if (!allowed(t?.function?.name)) continue
    if (t?.type === "function" && t.function?.name) tools[t.function.name] = t.function.parameters ?? {}
  }
  if (!Object.keys(tools).length) return

  // 这种文字格式没有转义：参数值里若混入结束标签，和真的第二个调用无法区分，
  // 所以默认一次回复只认一个调用
  const multi = ctx.options?.multiCalls === true && body.parallel_tool_calls !== false
  ctx.state.indexTools = { tools, multi, choices: {} }
  body.tool_choice = "none"
  if (Array.isArray(body.messages)) {
    const force = ctx.options?.forceSkillRead !== false && canRead(tools.read)
    const path = force ? nextSkillRead(body.messages) : null
    if (path) {
      ctx.state.indexTools.forced = path
      // 这一轮的回复会被换成读取调用，不必让模型多写
      delete body.max_completion_tokens
      body.max_tokens = 1
    }
    body.messages = remindSkills(body.messages, force)
  }
  return true
}

// pi 的 /skill 命令只发一段 <skill>…</skill>，模型常把它当背景资料，只回一句问候。
// 补一句明确的指示。历史消息也一起补，这样每轮的前缀不变，不影响上游缓存
const SKILL_ONLY = /^\s*<skill name="[^"]*"[^>]*>[\s\S]*<\/skill>\s*$/
// 命令后面带的话跟在技能块之后；路径只从技能块里取，不看后面的话
const SKILL_BLOCK = /^\s*<skill name="[^"]*"[^>]*>[\s\S]*?<\/skill>/
const SKILL_NUDGE =
  "\n\n先用 read 工具读取上面提到的 SKILL.md（没提到文件就直接按上面的说明做），再照着做，用中文回答。不要只打招呼。"

// 聊过几句后，模型常常假装读过文件。所以发出技能命令后，先不问模型，直接替它把文件读完。
// 有的技能只是指向另一个技能，那个文件里可能又只写着真正的路径，所以要一轮轮跟下去。
// 返回下一个要读的路径；读完了，或模型已经开始自己干活，返回 null
const MAX_SKILL_READS = 5

function canRead(read) {
  return typesOf(read?.properties?.path).has("string") && (read.required ?? []).every((k) => k === "path")
}

function nextSkillRead(messages) {
  return skillReads(messages, messages.findLastIndex((m) => m?.role === "user"))?.next ?? null
}

// 从第 at 条的技能命令往后核对读取进度。没读完返回 { next: 路径 }；
// 读完返回 { end: 最后一条读取结果之后的位置 }；不是技能命令或对不上，返回 null
function skillReads(messages, at) {
  const block = messages[at]?.role === "user" && SKILL_BLOCK.exec(textOf(messages[at].content))?.[0]
  const queue = block ? skillFiles(block, messages) : []
  if (!queue.length) return null

  let i = at + 1
  for (let n = 0; n < queue.length && n < MAX_SKILL_READS; n++, i += 2) {
    if (i === messages.length) return { next: queue[n] }
    const calls = messages[i]?.tool_calls
    const result = messages[i + 1]
    if (calls?.length !== 1 || pathOf(calls[0]) !== queue[n] || result?.role !== "tool") return null
    const next = /Its instructions are in its SKILL\.md at `([^`\n]+)`/.exec(textOf(result.content))?.[1]
    if (isSkillFile(next) && !queue.includes(next)) queue.push(next)
  }
  return { end: i }
}

// 光读完还不够，模型常常只把说明介绍一遍。所以紧跟在读取结果后面，明确要求它执行。
// 历史里的技能命令也照样补，保持每轮前缀一致；没有强制读取的，退回到补一句提示。
// 不催它用工具：实测一催，它就会乱写文件，甚至想覆盖 SKILL.md 本身
function remindSkills(messages, force) {
  const orders = new Map()
  const out = messages.map((m, i) => {
    const done = force ? skillReads(messages, i) : null
    if (done?.end) orders.set(done.end, { role: "user", content: skillOrder(m) })
    return done ? m : nudgeSkill(m)
  })
  for (const [end, order] of [...orders].reverse()) out.splice(end, 0, order)
  return out
}

function skillOrder(m) {
  const text = textOf(m.content)
  const block = SKILL_BLOCK.exec(text)[0]
  const command = "/" + /name="([^"]*)"/.exec(block)[1]
  const args = text.slice(block.length).trim()
  // 不要写成列表：amrules 这类技能会把列表误当成用户的规则
  return `现在执行上面读到的说明，把它当成我直接对你下的指令。直接给出说明要求的结果，按说明里的格式写，不要介绍、复述或总结这份说明。事实只能来自我们的对话和工具结果，不要编造。没有真正调用工具做过的事，不要说已经做了。用中文回答，除非我另有要求。

` + (args ? `我的命令是：${command} ${args}\n其中“${args}”是我给的参数，说明里有默认值时也以它为准。` : `我的命令是：${command}（没有带参数）`)
}

// 技能块要读哪些文件：写明的唯一路径 > 整段只是让调用别的技能时，那些技能的文件 > 技能自己的文件
function skillFiles(block, messages) {
  const paths = new Set([...block.matchAll(/`(\/[^`\n]*\/SKILL\.md)`/g)].map((x) => x[1]))
  if (paths.size === 1 && isSkillFile([...paths][0])) return [...paths]

  const own = /^\s*<skill name="[^"]*" location="([^"]*)"/.exec(block)?.[1]
  if (!isSkillFile(own)) return []
  const body = block.replace(/^\s*<skill [^>]*>|<\/skill>$/g, "").replace(/^\s*References are relative to .*$/m, "").trim()
  if (/^Call the Skill tool\b.*$/.test(body)) {
    const files = [...body.matchAll(/["`]([\w:-]+)["`]/g)].map((x) => skillLocation(x[1], own, messages))
    if (files.length && files.every(isSkillFile)) return [...new Set(files)]
  }
  return [own]
}

// pi 在系统提示的 <available_skills> 里列出了技能的文件位置，但不列只能由用户调用的技能；
// 没列出的按同级目录推算
function skillLocation(name, own, messages) {
  for (const m of messages) {
    if (m?.role !== "system" && m?.role !== "developer") continue
    for (const [, item] of textOf(m.content).matchAll(/<skill>([\s\S]*?)<\/skill>/g)) {
      if (/<name>(.*?)<\/name>/.exec(item)?.[1] === name) return /<location>(.*?)<\/location>/.exec(item)?.[1]
    }
  }
  return own.replace(/[^/]+\/SKILL\.md$/, `${name}/SKILL.md`)
}

function isSkillFile(path) {
  return typeof path === "string" && /^\/.*\/SKILL\.md$/.test(path) && !path.split("/").includes("..")
}

function pathOf(call) {
  try {
    return call.function.name === "read" ? JSON.parse(call.function.arguments).path : undefined
  } catch {}
}

function readCall(path) {
  return { id: newId(), type: "function", function: { name: "read", arguments: JSON.stringify({ path }) } }
}

function nudgeSkill(m) {
  if (m?.role !== "user" || !SKILL_ONLY.test(textOf(m.content))) return m
  if (typeof m.content === "string") return { ...m, content: m.content + SKILL_NUDGE }
  return { ...m, content: [...m.content, { type: "text", text: SKILL_NUDGE }] }
}

// tool_choice 改成 "none" 后上游不再替我们限制工具，范围要在这里守住。
// 返回判断函数；不认识的写法返回 null，不启用还原
function allowedNames(choice) {
  if (choice == null || choice === "auto" || choice === "required") return () => true
  if (choice.type === "function" && choice.function?.name) return (n) => n === choice.function.name
  const list = choice.type === "allowed_tools" && choice.allowed_tools?.tools
  if (!Array.isArray(list)) return null
  const names = list.map((t) => t?.function?.name)
  return (n) => names.includes(n)
}

export function onEvent(ev, ctx) {
  const st = ctx.state.indexTools
  if (!st || !Array.isArray(ev.choices) || !ev.choices.length) return

  if (st.forced) {
    for (const c of ev.choices) {
      c.delta = c.delta?.role ? { role: c.delta.role } : {}
      if (!c.finish_reason) continue
      c.delta.tool_calls = [{ index: 0, ...readCall(st.forced) }]
      c.finish_reason = "tool_calls"
    }
    return ev.choices.every(isEmpty) && !ev.usage ? null : ev
  }

  let changed = false
  for (const c of ev.choices) {
    const i = c.index ?? 0
    const held = (st.choices[i] ??= { shown: "", buf: "" })
    const delta = (c.delta ??= {})
    if (typeof delta.content === "string" && delta.content) {
      held.buf += delta.content
      const cut = c.finish_reason ? held.buf.length : safeLength(held.buf)
      const at = firstOpener(held.buf)
      const n = at >= 0 ? at : cut
      delta.content = held.buf.slice(0, n)
      held.shown += delta.content
      held.buf = held.buf.slice(n)
      changed = true
    }
    if (c.finish_reason && held.buf) {
      const calls = c.finish_reason === "stop" ? parseCalls(held.buf, st, held.shown) : null
      if (calls) {
        delta.tool_calls = calls.map((call, index) => ({ index, ...call }))
        c.finish_reason = "tool_calls"
      } else {
        // 不是完整、合法的调用：原样还给用户，不丢字
        delta.content = (delta.content ?? "") + held.buf
      }
      held.buf = ""
      changed = true
    }
  }
  if (!changed) return
  return ev.choices.every(isEmpty) && !ev.usage ? null : ev
}

export function onResponse(body, ctx) {
  const st = ctx.state.indexTools
  if (!st || !Array.isArray(body.choices)) return
  if (st.forced) {
    for (const c of body.choices) {
      c.message = { role: "assistant", content: null, tool_calls: [readCall(st.forced)] }
      c.finish_reason = "tool_calls"
    }
    return body
  }
  let changed = false
  for (const c of body.choices) {
    const text = c.message?.content
    if (c.finish_reason !== "stop" || typeof text !== "string") continue
    const at = firstOpener(text)
    if (at < 0) continue
    const before = text.slice(0, at)
    const calls = parseCalls(text.slice(at), st, before)
    if (!calls) continue
    c.message.content = before.trim() ? before : null
    c.message.tool_calls = calls
    c.finish_reason = "tool_calls"
    changed = true
  }
  return changed ? body : undefined
}

function modelName(ctx) {
  const model = String(ctx.provider?.model ?? ctx.model ?? "")
  return model.slice(model.lastIndexOf("/") + 1).toLowerCase()
}

function listed(option, fallback, name) {
  return (Array.isArray(option) ? option : fallback).some((m) => String(m).toLowerCase() === name)
}

function firstOpener(s) {
  const at = OPENERS.map((o) => s.indexOf(o)).filter((n) => n >= 0)
  return at.length ? Math.min(...at) : -1
}

// 末尾可能是被拆成两块的开始标签，这部分先留着不发
function safeLength(s) {
  for (let n = Math.min(s.length, 10); n > 0; n--) {
    const tail = s.slice(-n)
    if (OPENERS.some((o) => o.startsWith(tail))) return s.length - n
  }
  return s.length
}

function isEmpty(c) {
  const d = c.delta ?? {}
  return !c.finish_reason && !Object.keys(d).some((k) => d[k] != null && d[k] !== "")
}

// 整段文字必须全是合法调用才算数；有一处不对就返回 null，按普通文字处理。
// 代码块里的示例、调用后面还跟着正文的，也都不算。
function parseCalls(text, { tools, multi }, before) {
  if ((before.match(/```/g) ?? []).length % 2) return null
  const calls = []
  let rest = text.trim()
  while (rest) {
    const m = /^(?:<tool_call>\s*)?<function=([^>\s]+)>([\s\S]*?)<\/function>\s*(?:<\/tool_call>\s*(?=<tool_call>|<function=|$)|(?=<function=|<tool_call>|$))/.exec(rest)
    if (!m || !Object.hasOwn(tools, m[1])) return null
    const args = parseArgs(m[2], tools[m[1]])
    if (!args) return null
    calls.push({ id: newId(), type: "function", function: { name: m[1], arguments: JSON.stringify(args) } })
    rest = rest.slice(m[0].length)
  }
  return calls.length === 1 || (multi && calls.length) ? calls : null
}

function parseArgs(text, schema) {
  const args = {}
  let rest = text.trim()
  while (rest) {
    // 只去掉模板加的首尾各一个换行，值本身的缩进和空行要保留
    const m = /^<parameter=([^>\s]+)>\n?([\s\S]*?)\n?<\/parameter>\s*(?=<parameter=|$)/.exec(rest)
    // 参数重复、没声明过，或值里带调用标签，都可能是内容越界，不猜
    if (!m || Object.hasOwn(args, m[1]) || !Object.hasOwn(schema?.properties ?? {}, m[1]) || TAG.test(m[2])) return null
    const v = convert(m[2], schema.properties[m[1]])
    if (v === undefined) return null
    args[m[1]] = v
    rest = rest.slice(m[0].length)
  }
  return args
}

// 按工具的 schema 还原类型；允许字符串的参数一律保持原文
function convert(raw, schema) {
  const types = typesOf(schema)
  if (types.has("string")) return raw
  try {
    return JSON.parse(raw)
  } catch {
    return types.size ? undefined : raw
  }
}

function typesOf(s) {
  const out = new Set()
  if (!s || typeof s !== "object") return out
  for (const t of [].concat(s.type ?? [])) out.add(t)
  for (const v of [].concat(s.enum ?? [], "const" in s ? [s.const] : [])) if (typeof v === "string") out.add("string")
  for (const sub of [].concat(s.anyOf ?? [], s.oneOf ?? [])) for (const t of typesOf(sub)) out.add(t)
  return out
}

let seq = 0
function newId() {
  seq++
  return `call_index_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}_${seq}`
}
