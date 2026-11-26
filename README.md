<div align="center">

<img src="./icon.png" alt="Magpie Cursor Bridge" width="88" height="88" />

# Magpie Cursor Bridge

**把 Cursor IDE 原生 Agent 的模型请求接到 Magpie**

*基于 [Hill-1024/Magpie-cursor-agent](https://github.com/Hill-1024/Magpie-cursor-agent) 改造，MIT*

<p>
  <img src="https://img.shields.io/badge/version-v0.5.0-18181b?style=flat-square" alt="Version v0.5.0" />
  <img src="https://img.shields.io/badge/dependencies-0_runtime_deps-10b981?style=flat-square" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/runtime-Node.js_%7C_Magpie_Bun-0ea5e9?style=flat-square" alt="Runtime" />
  <img src="https://img.shields.io/badge/platform-macOS_%7C_Windows-6366f1?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/license-MIT-f59e0b?style=flat-square" alt="License MIT" />
</p>

</div>

---

## 与上游的关系

上游 [Hill-1024/Magpie-cursor-agent](https://github.com/Hill-1024/Magpie-cursor-agent) 是这个项目的基础。协议转换、模型目录、分角色模型、CA 与 TLS 拦截等核心实现都来自上游；这个仓库只按个人使用习惯做了一轮裁剪，核心功劳属于上游作者。

| 方面 | 上游 | 本仓库 |
| :--- | :--- | :--- |
| 安装方式 | 独立安装脚本（`setup.command` / `setup.cmd`）+ Magpie 插件 | 只支持 Magpie 插件安装，不复制发行版、不注册 LaunchAgent |
| 卸载 | 运行 `setup.command uninstall` | 插件侧栏「彻底卸载」，可移除 CA、配置和插件本身 |
| 协议范围 | 同时支持 `AgentService/RunSSE` 与 `RunInference` | 只保留 `RunInference` / `RunInferenceSSE`，不再兼容旧 `RunSSE` |
| 代码范围 | 含本地 AgentSession、工具调用、MCP/Exec schema 与独立管理面板 | 删除这些旧链路，约少 4200 行；只做请求层桥接 |
| 工程 | 单元测试与完整性清单 | 额外加入 CI、`integrity --check`、Bun 兼容回退与更明确的 zstd 错误 |
| 界面 | Agents 行 + 角色侧栏 + 独立面板 | Agents 行 + 角色侧栏，移除独立面板 |

这些差异里有些是取舍，不是单纯的“更好”：移除旧 `RunSSE` 会放弃旧版 Cursor 兼容，去掉独立安装器会改变部署方式。它们更适合本仓库自己的使用场景，不一定适合上游，所以没有直接向上游提 PR，而是独立维护，避免给上游增加维护负担。上游如需要，可以自行取用其中任何改动。

## 这个项目做什么

Cursor 的 Agent 请求最终会发往 `*.cursor.sh`。本插件在本地终止这些 TLS 连接，把模型推理请求转换成 Magpie 网关的 OpenAI 兼容请求，再把响应按 Cursor 的协议写回去。

它只改模型接入点：

- Cursor 仍然负责本地上下文、工具执行、MCP 和沙箱；
- 本插件不保存对话、不代理其他域名、不执行工具；
- 模型目录、分角色模型和 `service_tier` 由 Magpie 配置实时透传。

支持 macOS 与 Windows，运行时是 Magpie 内置的 Bun；开发测试可用 Node.js 22.15+。

## 工作原理

```mermaid
flowchart LR
  subgraph Magpie["Magpie 宿主"]
    Agent["agent.js\nAgents 行"]
    Page["ui/page.html\n角色模型侧栏"]
    Gateway["Magpie 本地网关"]
  end

  subgraph Bridge["本地桥接"]
    Service["lib/service.js\n配置服务 :19381"]
    Supervisor["bridge.js\n中继 :52407"]
    Engine["engine.js + mitm-proxy.js\n协议转换"]
    Inference["lib/inference-loop.js\nRunInference 会话"]
  end

  Cursor["Cursor IDE\nhttp.proxy -> 127.0.0.1:52407"]

  Page <-->|roles.json / 状态| Service
  Agent -->|connection.json| Supervisor
  Service --> Supervisor
  Cursor -->|"*.cursor.sh"| Supervisor --> Engine --> Inference --> Gateway
  Cursor -->|其他域名| Internet["原生 TCP 透传"]
```

1. `plugin.js` 拉起本地配置服务，并按需启动 `bridge.js supervise`。
2. `bridge.js` 在 `127.0.0.1:52407` 监听中继，把 Cursor 的 `http.proxy` 指向这里；停用或卸载时还原原配置。
3. `engine.js` 只拦截 `*.cursor.sh`，为当前机器签发本地 CA 叶子证书；其他域名直接透传。
4. `lib/inference-loop.js` 处理 `RunInference`（HTTP/2 双向流）和 `RunInferenceSSE` + `BidiAppend`（HTTP/1 SSE），把请求交给 Magpie 网关。

## 安装

```bash
magpie plugin add https://github.com/latte-z/magpie-cursor-bridge
```

也可以在 **Magpie → Plugins → 添加插件** 里填仓库地址或本地文件夹。

安装后在 **Magpie → Agents** 打开 **Magpie Cursor Bridge**。首次启用会：

1. 生成并请求系统信任本机 CA（`~/.config/magpie-cursor-bridge/data/ca/ca.crt`）；
2. 由 Magpie 插件宿主直接拉起桥接，不复制发行版、不注册 LaunchAgent；
3. 写入 Cursor 的 `http.proxy`，**重启一次 Cursor** 后生效。

> 接管的是 Cursor IDE 原生 Agent，不是 Cursor CLI。只用 CLI 时不需要本插件。

## 分角色模型

Agents 行只保留主开关、默认模型、推理强度和加速等级。更多职责在 **Cursor 角色模型** 侧栏配置；保存后约 1 秒热生效，无需重启 Cursor。

| 字段 | 用途 | 留空时 |
| :--- | :--- | :--- |
| `autoRouterModel` | Cursor `Auto` 的模型路由 | `cursor/auto`，失败回退 `cursor/auto-smart` |
| `subagentModel` | 通用子代理 | 主模型 |
| `subagentTypeModels` | `explore` / `shell` / `generalPurpose` / `browser-use` | `subagentModel` / 主模型 |
| `bugbotModel` | Bugbot、Diff Review、Linter | 主模型 |
| `securitybotModel` | SecurityBot 安全审查 | 主模型 |
| `autoReviewModel` | Auto-review 权限分类 | 主模型 |
| `titleModel` | 会话、分支命名 | 主模型 |
| `summarizeModel` | 摘要与上下文压缩 | 主模型 |
| `memoryModel` | 记忆提取 | 主模型 |
| `commitModel` | Git 提交信息 | 主模型 |

模型引用支持附加参数，例如 `anthropic/claude-sonnet[reasoning=high,service_tier=ultrafast]`。

## 兼容范围

- 只实现新版 `RunInference` / `RunInferenceSSE`，不再兼容旧的 `AgentService/RunSSE`。
- 不支持的 Cursor 版本或非模型类 RPC 会按原样转发到上游，不会被本地伪造。
- 仅支持 macOS（arm64 / x64）和 Windows（x64 / arm64）。

## 停用与卸载

| 操作 | 行为 |
| :--- | :--- |
| 关闭 Agents 里的开关 | 停止桥接、还原 Cursor 代理；保留配置、角色和 CA，下次开启即恢复 |
| 侧栏「危险操作 → 彻底卸载」 | 停止桥接、还原代理、移除系统信任的 CA、删除本机配置，并可同时执行 `magpie plugin rm` |
| 不勾选「同时从 Magpie 移除插件」 | 只清理运行时、配置和证书，插件仍保留 |

如果系统证书没有成功移除，会保留本机配置和插件以便重试，不会继续删除；处理证书后再点一次即可。

## 安全设计

- 零第三方运行时依赖，纯 ESM JavaScript。
- `integrity.json` 记录核心运行文件的 SHA-256，安装或版本切换时校验。
- 配置服务和中继只监听本机回环地址。
- 对话与上下文只驻留内存，不落盘。
- 只拦截 `*.cursor.sh`，其他域名原生 TCP 透传。

## 常用命令

```bash
# 安装 / 更新 / 移除插件
magpie plugin add https://github.com/latte-z/magpie-cursor-bridge
magpie plugin update
magpie plugin rm magpie-cursor-bridge

# 查看状态
node install.js status

# 页面打不开时的兜底清理
node install.js cleanup --remove-plugin

# 测试与完整性
npm test
npm run integrity
npm run integrity -- --check
```

## 目录结构

```text
magpie-cursor-bridge/
├── agent.js              # Magpie Agents 元数据
├── plugin.js             # Magpie 插件宿主入口
├── bridge.js             # 中继、代理接管、目录刷新
├── engine.js             # TLS MITM 与协议引擎入口
├── install.js            # CA 预检、清理等生命周期命令
├── lib/
│   ├── cursor-engine.js  # 模型目录、角色调度、辅助 RPC
│   ├── inference-loop.js # RunInference / RunInferenceSSE
│   ├── mitm-proxy.js     # *.cursor.sh 拦截与非 Cursor 流量透传
│   ├── service.js        # 配置服务、角色持久化、清理卸载
│   ├── config.js         # 配置校验、角色归一化、service_tier
│   ├── proto-wire.js     # Protobuf Wire 编解码
│   ├── x509.js           # 本机 CA 与叶子证书
│   └── jsonc.js / settings.js / lock.js / relay.js / watch.js / install.js
├── ui/
│   ├── page.html / .js   # 角色模型侧栏
│   ├── service.html / .js
│   └── shared.js / style.css / icon.svg
├── scripts/update-integrity.mjs
├── test/                 # 自动化测试
└── .github/workflows/ci.yml
```

## 来源与许可

本项目基于 [Hill-1024/Magpie-cursor-agent](https://github.com/Hill-1024/Magpie-cursor-agent) 改造，原项目以 MIT 许可发布。

- 原始版权声明与 MIT 许可正文保留在 [LICENSE](./LICENSE)；
- 来源与修改声明见 [NOTICE](./NOTICE)；
- 本仓库的修改部分同样以 MIT 许可发布。

MIT 许可只授予代码权利，不包含商标或官方背书；本项目不是原项目的官方发布。

---

<div align="center">
  <sub>Licensed under the <a href="./LICENSE">MIT License</a>. See <a href="./NOTICE">NOTICE</a>.</sub>
</div>
