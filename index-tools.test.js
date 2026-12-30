import test from "node:test"
import assert from "node:assert/strict"
import { onProvider, onEvent, onResponse } from "./index-tools.middleware.js"

const fn = (name, properties) => ({ type: "function", function: { name, parameters: { type: "object", properties } } })
const TOOLS = [
  fn("read", { path: { type: "string" }, limit: { type: "integer" } }),
  fn("write", { path: { type: "string" }, content: { type: "string" } }),
]
const call = (name, args) =>
  `<tool_call>\n<function=${name}>\n${Object.entries(args).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join("")}</function>\n</tool_call>`

function start(extra = {}, model = "Index-Nailong-9B", protocol = "chat") {
  const ctx = { protocol, model: "bilibili/" + model, provider: { id: "bilibili", model }, options: {}, state: {} }
  const body = { model, messages: [], tools: TOOLS, ...extra }
  return { ctx, out: onProvider(body, ctx) }
}

// 每 size 个字符切一块，模拟流式回复
function stream(text, size, finish = "stop") {
  const { ctx } = start()
  const evs = []
  for (let i = 0; i < text.length; i += size) evs.push({ choices: [{ index: 0, delta: { content: text.slice(i, i + size) }, finish_reason: null }] })
  evs.push({ choices: [{ index: 0, delta: { content: "" }, finish_reason: finish }] })
  let content = "", calls = [], reason
  for (const e of evs) {
    const r = onEvent(e, ctx)
    if (r === null) continue
    const c = (r ?? e).choices[0]
    content += c.delta.content ?? ""
    calls.push(...(c.delta.tool_calls ?? []))
    reason = c.finish_reason ?? reason
  }
  return { content, calls, reason }
}
const args = (c) => JSON.parse(c.function.arguments)

test("只改选定模型的 tool_choice", () => {
  assert.equal(start().out.tool_choice, "none")
  assert.equal(start({ tool_choice: "auto" }).out.tool_choice, "none")
  assert.equal(start({}, "Index-Translate-35B-A3B").out, undefined)
  assert.equal(start({ tools: [] }).out, undefined)
  assert.equal(start({ tool_choice: "none" }).out, undefined)
  assert.equal(start({}, "Index-Nailong-9B", "responses").out, undefined)
})

test("无论怎样切块都能还原调用，且保留前面的正文", () => {
  const text = "先看看。\n" + call("read", { path: "/tmp/a.txt", limit: "20" })
  for (let size = 1; size <= text.length; size++) {
    const r = stream(text, size)
    assert.equal(r.content, "先看看。\n")
    assert.equal(r.reason, "tool_calls")
    assert.deepEqual(args(r.calls[0]), { path: "/tmp/a.txt", limit: 20 })
  }
})

test("多行内容、缩进、引号和标签文字原样保留", () => {
  const content = "\n  def f():\n    return \"</function>\"\n\n# </parameter> 注释\n"
  const r = stream(call("write", { path: "a.py", content }), 7)
  assert.equal(args(r.calls[0])?.content, content)
})

test("一次多个调用，id 不重复", () => {
  const r = stream(call("read", { path: "a" }) + "\n" + call("read", { path: "b" }), 5)
  assert.deepEqual(r.calls.map((c) => [c.index, args(c).path]), [[0, "a"], [1, "b"]])
  assert.notEqual(r.calls[0].id, r.calls[1].id)
})

test("不合法的调用按普通文字原样返回", () => {
  const ok = call("read", { path: "a" })
  for (const text of [
    call("rm", { path: "a" }), // 没有这个工具
    call("toString", {}),
    ok.slice(0, -25), // 没写完
    "```xml\n" + ok + "\n```", // 代码块里的示例
    ok + "\n以上是示例", // 后面还有正文
    call("read", { limit: "abc" }), // 类型不对
    "a < b，普通文字 <tool",
  ]) {
    const r = stream(text, 4)
    assert.deepEqual(r.calls, [])
    assert.equal(r.content, text)
    assert.equal(r.reason, "stop")
  }
  assert.deepEqual(stream(ok, 4, "length").calls, [])
})

test("非流式回复", () => {
  const { ctx } = start()
  const body = { choices: [{ message: { content: call("read", { path: "a" }) }, finish_reason: "stop" }] }
  const c = onResponse(body, ctx).choices[0]
  assert.equal(c.finish_reason, "tool_calls")
  assert.equal(c.message.content, null)
  assert.deepEqual(args(c.message.tool_calls[0]), { path: "a" })
})

test("没有启用时不碰回复", () => {
  const { ctx } = start({}, "Index-Translate-9B")
  assert.equal(onEvent({ choices: [{ delta: { content: "<tool_call>" } }] }, ctx), undefined)
})

test("压低过大的 max_tokens，合并多条 system 消息", () => {
  const messages = [
    { role: "system", content: "甲" },
    { role: "user", content: "hi" },
    { role: "developer", content: [{ type: "text", text: "乙" }] },
  ]
  const { out } = start({ tools: undefined, max_tokens: 262144, messages })
  assert.equal(out.max_tokens, 32768)
  assert.deepEqual(out.messages, [{ role: "system", content: "甲\n\n乙" }, { role: "user", content: "hi" }])
  assert.equal(start({ tools: undefined, max_tokens: 100 }).out, undefined)
})
