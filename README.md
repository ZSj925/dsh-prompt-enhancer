# dsh-prompt-enhancer

把会话输入框里的草稿一键改写成更强的提示词。改写结果**回填到输入框**，你确认后再按 Enter 发送——插件从不替你发送。

## 它做什么

在输入框工具行（模型选择器左侧）加一个「增强」按钮。点一下：

1. 插件把当前草稿发给 Harness 的 Host 端；
2. Host 用**当前会话正在使用的模型**做一次辅助调用，把草稿改写成目标、约束、输出格式与验收标准都更明确的提示词；
3. 改写结果回到同一个输入框，原稿留在内存里，旁边的「撤销」可以一键还原。

草稿里的具体事实（文件路径、标识符、命令、版本号、数字、专有名词、引用原文）会被保留；模型不会凭空增加需求，遇到确实缺失的信息会把它变成提示词里的开放问题。

## 为什么不用自己配置模型

路由按以下顺序解析，通常第一种就命中，无需任何配置：

1. 请求体里显式给出的 `provider` / `model`；
2. 目标会话最后一次请求用的路由（`session.requestHeader()`），即**你正在用的那个模型**；
3. 插件行 `cordis.patch.yml` 里配置的固定路由；
4. 本机默认模型选择。

## 不会做什么

- **不会自动发送**。改写只改草稿，发送始终是你按 Enter 的动作。
- **不写会话日志**。改写是草稿期辅助，不产生 `session` 事件，会话记录仍然只是你真正发出去的内容。
- **不改动含引用或命令的草稿**。带引用 chip 或 `/命令` 的草稿，按钮直接禁用——那种草稿的序列化属于输入框本身，改写会有丢失引用的风险。
- **不覆盖你新输入的内容**。改写期间你继续打字的话，结果会被丢弃并提示，不会吞掉你的编辑。

## 安装

插件已经安装在 `desktop` profile 里（通过 `link:` 指向本目录，改代码即时生效）。其他 profile：

```
plugin_manager install_bundle  target=<本目录绝对路径>
```

## 配置（可选）

`cordis.patch.yml` 的插件行可以固定一个改写用的模型。留空表示跟随当前会话：

```yaml
- insert:
    - id: prompt-enhancer
      name: dsh-prompt-enhancer
      config:
        provider: ''
        model: ''
```

## HTTP 接口

同源浏览器请求，跨站请求会被拒绝。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/dsh-prompt/api/ping` | 存活与版本 |
| `GET` | `/dsh-prompt/api/config` | 默认风格、可选风格、各项限额 |
| `POST` | `/dsh-prompt/api/enhance` | `{ text, style?, sessionId?, provider?, model? }` → `{ ok, enhanced, style, route, unchanged }` |

增强方向（`style`）：`general`（默认，按钮使用）、`structured`、`technical`、`writing`、`research`。

限额：草稿 ≤ 12000 字符 / 24 KB，输出 ≤ 2400 tokens，单次调用 45 秒超时。

## 验证

```
node test/host-harness.mjs     # 23 项：路由、鉴权、限额、脱壳、错误映射
node test/client-harness.mjs   # 13 项：禁用条件、改写回填、撤销、竞态
```

两套 harness 都不需要浏览器，也不访问任何 provider。

## 许可

MIT
