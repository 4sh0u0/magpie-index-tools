# magpie-index-tools

让 Bilibili 的 Index 模型在 [magpie](https://usemagpie.ai) 里支持工具调用的网关中间件。实验性质。

## 支持的模型

| 模型 | 模式 | 实测 |
| --- | --- | --- |
| `Index-Nailong-9B` | 工具 + 聊天 | 能读写小文件，上下文 262K，首选 |
| `Index-Translate-9B` | 工具 + 聊天 | 能读写小文件，上下文 32K |
| `Index-Translate-35B-A3B` | 仅聊天和翻译 | 用工具时不读文件就编造内容 |
| `Index-Homura-9B` | 仅聊天和翻译 | 从不调用工具 |
| `Index-Translate-2B`、`Index-Nailong-2B`、`Index-Homura-2B` | 仅聊天和翻译 | 用工具时会乱调用 |
| `Index-Echo-S2TT-2B`、`Index-Echo-S2TT-9B` | 不处理 | 普通文字对话也返回 400 |

“仅聊天和翻译”是指中间件会去掉请求里的工具，避免 400，也避免乱执行命令。

## 解决什么问题

`https://index-translate.bilibili.com/v1` 收到带 `tools` 的请求会直接返回 400，所以 omp 这类 agent 用不了。但只要 `tool_choice` 是 `"none"`，接口就会接受 `tools`，模型也看得到工具说明，并用文字写出调用。

| 阶段 | 中间件做的事 |
| --- | --- |
| 请求 | 把 `tool_choice` 改成 `"none"`；压低过大的 `max_tokens`；合并多条 system 消息；给单独的 `/skill` 命令补一句“读取并执行”，免得模型只回问候 |
| 回复 | 把 `<tool_call><function=…>` 文字还原成标准的 `tool_calls`，流式和非流式都支持 |

只有完整、工具在允许范围内、参数已声明且类型正确、参数值里没有调用标签、不在代码块里、后面也没有其他正文的调用才会还原；其余一律按普通文字原样返回。

## 安装

```bash
git clone https://github.com/4sh0u0/magpie-index-tools.git
magpie plugin add ./magpie-index-tools
```

中间件只处理 Chat Completions 协议，所以要让这些模型走 Chat：

```bash
magpie model api bilibili/Index-Nailong-9B bilibili/Index-Translate-9B bilibili/Index-Translate-35B-A3B bilibili/Index-Homura-9B bilibili/Index-Translate-2B bilibili/Index-Nailong-2B bilibili/Index-Homura-2B chat
```

最后启动 omp：

```bash
omp --approval-mode=always-ask --model magpie/bilibili/Index-Nailong-9B
```

## 选项

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `models` | 见上表 | 开放工具的模型（不含供应商前缀） |
| `chatModels` | 见上表 | 去掉工具、只聊天的模型 |
| `maxOutput` | `32768` | `max_tokens` 的上限，且不超过上下文的八分之一 |
| `multiCalls` | `false` | 是否允许一次回复包含多个调用，见下方安全提醒 |

## 安全提醒

omp 默认不执行模型用文字写出的调用，因为文件或网页里的恶意内容可能诱导模型写出一条。经过本中间件后，omp 看到的已经是正常调用，这层拦截不再起作用。请搭配 `--approval-mode=always-ask` 使用，不要让它自动执行命令。

模型写出的调用格式没有转义。如果参数值里混入伪造的结束标签，后面的内容可能被当成另一个调用，仅凭文字无法区分。所以默认一次回复只认一个调用，多个时按普通文字返回；打开 `multiCalls` 就要承担这个风险。

## 已知限制

- 参数值里含有 `<function`、`</parameter>` 这类标签时不会还原，所以不能用它写包含这些标签的文件。
- 模型偶尔会写出格式错误的调用，这时会显示为普通文字，重试即可。
- 上游不支持强制调用，`tool_choice` 为 `required` 或指定工具时，只能由模型自己决定是否调用。

## 测试

```bash
npm test
```
