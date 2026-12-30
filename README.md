# magpie-index-tools

让 Bilibili 的 Index 模型在 [magpie](https://usemagpie.ai) 里支持工具调用的网关中间件。实验性质，默认只对 `Index-Nailong-9B` 生效。

## 解决什么问题

`https://index-translate.bilibili.com/v1` 收到带 `tools` 的请求会直接返回 400，所以 omp 这类 agent 用不了。但只要 `tool_choice` 是 `"none"`，接口就会接受 `tools`，模型也看得到工具说明，并用文字写出调用。

| 阶段 | 中间件做的事 |
| --- | --- |
| 请求 | 把 `tool_choice` 改成 `"none"`；压低过大的 `max_tokens`；合并多条 system 消息 |
| 回复 | 把 `<tool_call><function=…>` 文字还原成标准的 `tool_calls`，流式和非流式都支持 |

只有完整、工具名存在、参数类型正确、不在代码块里、后面也没有其他正文的调用才会还原；其余一律按普通文字原样返回。

## 安装

```bash
git clone https://github.com/4sh0u0/magpie-index-tools.git
magpie plugin add ./magpie-index-tools
```

中间件只处理 Chat Completions 协议，所以要让这个模型走 Chat：

```bash
magpie model api bilibili/Index-Nailong-9B chat
```

最后启动 omp：

```bash
omp --approval-mode=always-ask --model magpie/bilibili/Index-Nailong-9B
```

## 选项

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `models` | `["Index-Nailong-9B"]` | 对哪些模型生效（不含供应商前缀） |
| `maxOutput` | `32768` | `max_tokens` 的上限 |

`Index-Translate-35B-A3B` 不建议加进来：实测它会编造文件内容，写出的调用也缺标签。

## 安全提醒

omp 默认不执行模型用文字写出的调用，因为文件或网页里的恶意内容可能诱导模型写出一条。经过本中间件后，omp 看到的已经是正常调用，这层拦截不再起作用。请搭配 `--approval-mode=always-ask` 使用，不要让它自动执行命令。

## 已知限制

- 模型偶尔会写出格式错误的调用，这时会显示为普通文字，重试即可。
- 上游不支持强制调用，`tool_choice` 为 `required` 或指定工具时，只能由模型自己决定是否调用。

## 测试

```bash
npm test
```
