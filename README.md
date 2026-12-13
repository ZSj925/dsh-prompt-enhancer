# dsh-prompt-enhancer

[![CI](https://github.com/ZSj925/dsh-prompt-enhancer/actions/workflows/ci.yml/badge.svg)](https://github.com/ZSj925/dsh-prompt-enhancer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)

把会话输入框里的草稿一键改写成更强的提示词。改写结果**回填到输入框**，你确认后再按 Enter 发送——插件从不替你发送。

这是一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件，纯 ESM，无构建步骤。

## 目录

- [它做什么](#它做什么)
- [为什么不用自己配置模型](#为什么不用自己配置模型)
- [不会做什么](#不会做什么)
- [安装](#安装)
- [配置（可选）](#配置可选)
- [HTTP 接口](#http-接口)
- [目录结构](#目录结构)
- [开发与测试](#开发与测试)
- [贡献](#贡献)
- [许可](#许可)

## 它做什么

在输入框工具行（模型选择器左侧）加一个「增强」按钮。点一下：

1. 插件把当前草稿发给 Harness 的 Host 端；
2. Host 用**当前会话正在使用的模型**做一次辅助调用，把草稿改写成目标、约束、输出格式与验收标准都更明确的提示词；
3. 改写结果回到同一个输入框，原稿留在内存里，旁边的「撤销」可以一键还原。

草稿里的具体事实（文件路径、标识符、命令、版本号、数字、专有名词、引用原文）会被保留；模型不会凭空增加需求，遇到确实缺失的信息会把它变成提示词里的开放问题。

### 效果示例

输入：

```text
帮我写个登录页
```

改写后（节选）：

```text
帮我写一个登录页。

在动手前，请先明确以下几点；如果不确定，就直接提问，不要自行假定：

1. 技术栈：使用哪个框架或形态（React、Vue、原生 HTML+CSS+JS 等）？样式方案？
2. 表单内容：至少包含账号（用户名或邮箱）和密码输入框、登录按钮。是否还需要
   “记住我”、“忘记密码”链接、第三方登录入口、注册入口？
3. 交互与校验：必填、格式、长度等校验规则是什么？错误提示显示在哪里？
...

交付形式：提供可直接运行的完整文件，或组件文件加上最小可运行示例。

验收标准：页面能正常打开；输入框可编辑；点击登录后有明确反馈；窄屏下布局不破。
```

注意它补的是**问题**，不是替你选答案：模型不知道你要 React 还是 Vue，所以列成待确认项。

## 为什么不用自己配置模型

路由按以下顺序解析，通常第二种就命中，无需任何配置：

1. 请求体里显式给出的 `provider` / `model`；
2. 目标会话最后一次请求用的路由（`session.requestHeader()`），即**你正在用的那个模型**；
3. 插件行 `cordis.patch.yml` 里配置的固定路由；
4. 本机默认模型选择。

## 不会做什么

- **不会自动发送**。改写只改草稿，发送始终是你按 Enter 的动作。
- **不写会话日志**。改写是草稿期辅助，不产生 `session` 事件，会话记录仍然只是你真正发出去的内容。
- **改写附件时不看附件内容**。拖入的文件会以 chip 形式留在草稿里，改写只针对你打的文字，附件 chip 原样保留；模型不会读取文件内容，也不会改写文件路径。
- **不改动含会话引用或命令的草稿**。引用会话片段的 chip 或 `/命令` 会让按钮禁用——那种草稿的序列化属于输入框本身，改写会有丢失引用的风险。
- **不覆盖你新输入的内容**。改写期间你继续打字的话，结果会被丢弃并提示，不会吞掉你的编辑。

## 安装

通过插件管理器安装（推荐）：

```text
plugin_manager install_bundle  target=github:ZSj925/dsh-prompt-enhancer
```

本地开发时也可以用目录安装，此时修改代码即时生效：

```text
plugin_manager install_bundle  target=<本目录绝对路径>
```

安装后需要重启一次 Harness，Client 控件才会出现。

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

## 目录结构

```text
.
├── lib/
│   ├── index.js              Host 半：HTTP 路由 + 一次性模型调用
│   └── client.js             Client 半：输入框控件、回填与撤销
├── locale/
│   ├── zh.json               插件管理页的中文标题与描述
│   └── en.json               英文标题与描述
├── test/
│   ├── host-harness.mjs      Host 侧 23 项检查
│   └── client-harness.mjs    Client 侧 24 项检查
├── cordis.patch.yml          Bundle patch：插入插件行
├── icon.svg                  插件图标
├── package.json              清单与 dsh.client 声明
└── CHANGELOG.md              版本记录
```

## 开发与测试

环境要求：Node.js >= 20（见 `package.json` 的 `engines`）。

```bash
npm run check   # 语法检查：node --check 两个入口文件
npm test        # 运行两套 harness
```

单独运行某一侧：

```bash
node test/host-harness.mjs     # 23 项：路由、鉴权、限额、脱壳、错误映射
node test/client-harness.mjs   # 24 项：禁用条件、改写回填、附件 chip、撤销、竞态
```

两套 harness 都不需要浏览器，也不访问任何 provider：Host 侧的模型调用被桩替换，Client 侧的 `fetch`、React 与 Cordis 上下文都是本地替身。

## 贡献

1. Fork 并新建分支；
2. 修改后确保 `npm run check && npm test` 通过；
3. 提交 PR，说明动机与验证方式。

改动 `lib/client.js` 或 `lib/index.js` 后，需要在插件管理器里卸载重装才能加载新代码（HMR 只覆盖部分场景）。

## 许可

[MIT](LICENSE)
