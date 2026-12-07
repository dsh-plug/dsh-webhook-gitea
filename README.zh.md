---
description: "面向把已认证 Gitea 事件路由到 webhook 运行时的部署，说明带签名的 Gitea webhook 适配器。"
kind: "package-reference"
---

# dsh-webhook-gitea

[English](README.md) | 中文

## 概述

`dsh-webhook-gitea` 会在注入的 `ctx.webServer` 上注册一条精确 HTTP 路由。它限制并验证 Gitea 原始 JSON body，投影提供方无关的交付，调用 `ctx.webhookRuntime.dispatch()`，并在不等待规则或会话的情况下返回 `202`。部署需要为通用 webhook 运行时提供经过身份验证的 Gitea 入口时，请使用它。

## 目录

- [为什么不直接复用 GitHub 适配器](#why-not-reuse-the-github-adapter)
- [配置](#configuration)
- [HTTP 约定](#http-contract)
- [专用监听器组合](#dedicated-listener-composition)
- [在 Gitea 侧配置](#configuring-gitea)
- [示例规则](#example-rule)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="why-not-reuse-the-github-adapter"></a>
## 为什么不直接复用 GitHub 适配器

Gitea 同样会发送 GitHub 兼容头（`X-Hub-Signature-256`、`X-GitHub-Delivery`、`X-GitHub-Event`），因此 GitHub 适配器在物理上确实能收到 Gitea 的投递。但仍有三处差异，足以支撑一个专用适配器：

| # | 维度 | GitHub | Gitea | 后果 |
|---|---|---|---|---|
| 1 | 签名头 | `X-Hub-Signature-256: sha256=<hex>` | 原生 `X-Gitea-Signature: <裸 hex>` | 应校验原生头，而不是依赖兼容层 |
| 2 | 事件命名 | 仅 `X-GitHub-Event` | `X-Gitea-Event`（归并名）**加** `X-Gitea-Event-Type`（精确类型） | GitHub 适配器会把 `pull_request_sync` 塌缩成 `pull_request`，规则无法区分"新推提交"与"请求评审" |
| 3 | PR 动作 | 含 `ready_for_review` | 复用 `HookIssueAction`：`opened`、`closed`、`reopened`、`edited`、`deleted`、`assigned`、`unassigned`、`label_updated`、`label_cleared`、`synchronized`、`milestoned`、`demilestoned`、`reviewed`、`review_requested`、`review_request_removed` | GitHub 示例规则无法照搬，Gitea 没有 `ready_for_review` |

差异 2 正是本包存在的理由：只有 Gitea 专用适配器才能把 `eventType` 透出给规则。

<a id="configuration"></a>
## 配置

| Key | 含义 |
|---|---|
| `source` | 携带给规则的非空适配器实例，例如 `primary-gitea`。 |
| `path` | 不带尾随斜杠、查询或片段的精确非根路径。 |
| `secretEnv` | 包含 Gitea webhook 密钥的凭据引用。 |
| `maxBodyBytes` | 未改动请求 body 的正安全整数上限。 |

所有字段均为必填。每次请求都会重新解析密钥引用，因此轮换会在下一次交付生效，而无需重新加载插件。

<a id="http-contract"></a>
## HTTP 约定

只接受 `POST application/json`（允许单个 `charset=utf-8` 参数）。适配器读取有界 UTF-8 body，要求 `X-Gitea-Delivery` 与 `X-Gitea-Event`，解析密钥，在 JSON 解析前验证 HMAC，并要求顶层是无损 JSON 对象。它绝不记录密钥、签名或 payload。

签名解析顺序：

1. `X-Gitea-Signature` —— 裸小写 SHA-256 十六进制 —— 存在时即为权威来源。
2. `X-Hub-Signature-256` —— `sha256=<hex>` —— 仅在原生头缺失时使用。
3. 两者都没有则为 `400`；摘要格式非法则为 `401`。

`X-Gitea-Event-Type` 与 `X-Gitea-Hook-Installation-Target-Type` 为选填。缺失时适配器把归并名投影为 `eventType`，把 `unknown` 投影为 `scope`，因此剥离头部的代理不会把合法交付变成拒绝。

| 状态 | 含义 |
|---|---|
| `202` | 已验证 JSON 已在内存中分发。 |
| `400` | 必需 header、UTF-8、JSON 或顶层对象无效。 |
| `401` | 签名无效。 |
| `405` | 方法不是 `POST`。 |
| `413` | 声明或流式 body 超过 `maxBodyBytes`。 |
| `415` | media type 不是 `application/json`。 |
| `503` | 凭据或 webhook 运行时不可用。 |

`202` 不表示任何规则已经匹配，也不表示已创建会话。Gitea 事件特定字段的验证属于各规则；适配器只保证通过身份验证的通用 JSON。

### 投影后的事件

```ts
interface GiteaWebhookEvent {
  readonly name: string       // X-Gitea-Event，例如 'pull_request'
  readonly eventType: string  // X-Gitea-Event-Type，例如 'pull_request_sync'
  readonly scope: string      // X-Gitea-Hook-Installation-Target-Type，或 'unknown'
  readonly payload: GiteaJsonObject
}
```

<a id="dedicated-listener-composition"></a>
## 专用监听器组合

普通 Web profile 已经拥有 `ctx.webServer`。把另一个 `dsh-host-webserver` 和此适配器挂载到仅隔离 `webServer` 的 group 内；适配器仍会继承凭据与 `webhookRuntime`。随包示例在 TLS 反向代理后使用 `127.0.0.1:3081/gitea`，UI 继续待在自己的端口。

示例的 overlay 与规则模块随本包发布，位于 `examples/gitea-review/`。先从该安装目录把本包及其 `@deepseek-ai/dsh-webhook` peer 安装到 profile：

```sh
export DSH_GITEA_WEBHOOK_SECRET="$(openssl rand -hex 32)"
printf '%s\n' "$DSH_GITEA_WEBHOOK_SECRET"

dsh plugin --profile web add @deepseek-ai/dsh-webhook dsh-webhook-gitea
export DSH_GITEA_REVIEW_WORKSPACE=/path/to/repository
dsh web --patch "${DSH_HOME:-$HOME/.dsh}/profiles/web/node_modules/dsh-webhook-gitea/examples/gitea-review/cordis.yml"
```

Profile 不会自动安装 peer，所以 `@deepseek-ai/dsh-webhook` 必须显式列出。

<a id="configuring-gitea"></a>
## 在 Gitea 侧配置

在 `/<owner>/<repo>/settings/hooks` 创建 webhook，或通过 API：

```sh
curl -X POST "http://gitea.local/api/v1/repos/acme/widgets/hooks" \
  -H "Authorization: token $GITEA_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "gitea",
    "active": true,
    "events": ["pull_request"],
    "config": {
      "url": "https://hooks.example.com/gitea",
      "content_type": "json",
      "secret": "'"$DSH_GITEA_WEBHOOK_SECRET"'"
    }
  }'
```

- `content_type` 必须是 `json`；表单编码会被适配器拒绝。
- webhook 类型必须是 `gitea`（或 `gogs`），不能用聊天类集成。
- **Gitea 默认禁止向私有地址投递。** 若接收端在 `localhost`、Docker 网桥或私有网段，必须显式放开，例如在 `app.ini` 中设置 `[security] ALLOWED_HOST_LIST = *`（或更窄的清单），否则 Gitea 只会记录投递失败，根本不会到达适配器。Gitea 1.27 从 `[security]` 读取该项；更早的版本从 `[webhook]` 读取。

<a id="example-rule"></a>
## 示例规则

`examples/gitea-review/gitea-review-rule.mjs` 会为 Gitea pull request 创建只读评审会话。由于 Gitea 没有 `ready_for_review` 动作，规则在**非 draft** 且动作为 `opened` 或 `synchronized` 时触发，并把精确的 `pull_request.head.sha` 传入提示词。webhook 快照被标注为不受信任的元数据。这是对 GitHub `ready_for_review` 语义的近似，并非等价。

<a id="model-experience"></a>
## 模型体验

通过 `@deepseek-ai/dsh-webhook` 间接产生影响：此适配器不贡献提示词或工具 schema；匹配规则拥有会话请求与模型可见文本。

#### KV Cache 影响

相互独立。身份验证与 HTTP 分发不触碰模型请求；任何新会话前缀都属于消费它的规则与运行时。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **无 TLS** —— 注入的开发 WebServer 通常只监听 loopback，并位于 TLS 反向代理或 tunnel 后。
- **仅通用 payload 验证** —— 规则负责验证自己消费的 Gitea 事件字段。
- **不向提供方确认下游工作** —— `202` 先于任意规则调用与会话创建。
- **不支持表单编码** —— Gitea 必须发送 `application/json`；`application/x-www-form-urlencoded` 会被拒绝。
- **无去重** —— Gitea 的重试会重新执行规则，可能创建重复会话。
- **密钥作用域** —— webhook 密钥只验证入站数据，不向规则代码或所创建 Agent 授予任何出站 Gitea 访问权。
