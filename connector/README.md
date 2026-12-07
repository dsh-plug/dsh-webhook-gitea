# dsh-gitea-connector

把 DeepSeek Harness 接到**私有化部署的 Gitea**。提供向导式配置、自动创建 webhook，并按映射把 Gitea 事件变成评审会话。

## 功能

- 在 `/gitea-connector/api/**` 注册向导使用的同源 API。
- 配置存放在 `$DSH_HOME/gitea-connector/config.json`（权限 0600）。
- Gitea 访问令牌与 webhook 密钥存放在凭据服务（`DSH_GITEA_TOKEN`、`DSH_GITEA_WEBHOOK_SECRET`），**不会回传浏览器**。
- 代为创建、更新、测试、删除 Gitea webhook（支持**组织级**与**仓库级**两种范围）。
- 运行一条配置驱动的 webhook 规则：命中的投递会创建会话，支持组织/仓库映射、多事件选择、动作过滤、draft 过滤，以及可选的提示词模板。

## 在哪里配置

**设置 → Gitea**，或**插件 → Gitea 连接器**详情页，两处是同一个向导。

向导共三步：

1. **连接 Gitea**：填 Gitea 地址与访问令牌，点「测试连接」验证（回显版本与登录用户）。令牌需要仓库或组织的 webhook 管理权限。
2. **对外可达地址**：填 Gitea 能访问到的回调基址，例如 `https://hooks.example.com` 或 `http://10.0.0.5:3081`。
3. **映射**：把组织或单个仓库映射到本地工作区，选择触发事件、PR 动作、agent 预设与权限预设，然后点「安装 webhook」自动在 Gitea 建好钩子。

## 组成

连接器行留在主上下文里，所以向导 API 与界面同源；webhook 入口隔离在独立监听器上（默认 `127.0.0.1:3081`，路径 `/gitea`），因此对外的 webhook 端口永远不是界面端口。

监听端口在组成层 `cordis.patch.yml` 中固定，修改它需要重新加载 profile。

## 配置结构

非密配置由向导写入，**不要**去改 profile 的 patch 文件：改动 profile 会重启插件行，正好掐断正在返回保存响应的路由。

```json
{
  "baseUrl": "https://gitea.example.com",
  "publicBaseUrl": "https://hooks.example.com:3081",
  "listen": { "host": "127.0.0.1", "port": 3081, "path": "/gitea" },
  "mappings": [
    {
      "id": "org:platform",
      "match": { "kind": "org", "value": "platform" },
      "workspaceTemplate": "/srv/repos/{full_name}",
      "agentPreset": "standard",
      "permissionPreset": "read-only",
      "events": ["pull_request"],
      "actions": ["opened", "synchronized"],
      "onlyNonDraft": true,
      "promptTemplate": ""
    }
  ],
  "hooks": []
}
```

`workspaceTemplate` 支持 `{owner}`、`{repo}`、`{full_name}`。解析出的工作区不存在时，该投递会被跳过并记录日志，而不是在错误目录里开会话。

`promptTemplate` 为空时使用内置提示词：拉取请求走只读评审提示词，其他事件走通用调查提示词。模板里同样可以使用上述占位符，以及 `{event}`、`{event_type}`、`{action}`、`{number}`。

## 已知限制

- 入口监听端口来自组成层，改端口需要重新加载 profile。
- Gitea 默认禁止向私有地址投递；接收端在 `localhost`、Docker 网桥或私有网段时，需在 `app.ini` 放开 `[security] ALLOWED_HOST_LIST`（Gitea 1.27+，更早版本为 `[webhook]`）。
- webhook 密钥只验证入站数据，不授予规则或 Agent 任何出站 Gitea 权限。
