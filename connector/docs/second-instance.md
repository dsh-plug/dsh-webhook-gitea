# 用第二套 DSH 对接另一台 Gitea

本文给出在一台机器上**并行**运行两个 DeepSeek Harness 实例、分别对接两套 Gitea 的操作步骤。所有命令都在 macOS + DSH 0.2.2-rc.5 上实测过。

---

## 为什么必须另起一个 DSH

连接器的配置是**单实例**的：

```json
{
  "baseUrl": "...",          // 一个 Gitea
  "publicBaseUrl": "...",
  "mappings": [ ... ],       // 一套映射
  "hooks": [ ... ]
}
```

而 `DSH_GITEA_TOKEN`、`DSH_GITEA_BOT_TOKEN`、`DSH_GITEA_WEBHOOK_SECRET` 也都是单值凭据。换 `baseUrl` 就等于覆盖，无法在同一实例里并存两套。

所以要换环境测试，只能换一个 **DSH_HOME**：

| 资源 | 第一套（现有） | 第二套（本文） |
|---|---|---|
| DSH_HOME | `~/.dsh` | `~/.dsh-gitea2` |
| profile | `desktop`（Electron 独占） | `gitea2`（CLI 自建） |
| Web UI 端口 | 由应用分配 | `--port 0` 自动 |
| Webhook 监听端口 | **3081** | **3083** |
| 连接器配置 | `~/.dsh/gitea-connector/config.json` | `~/.dsh-gitea2/gitea-connector/config.json` |

两个实例互不干扰：配置、凭据、会话、工作区全部隔离。

---

## 前置条件

### 另一台 Gitea 上需要准备

| 项目 | 说明 |
|---|---|
| **访问令牌** | 你的账号，scope 至少 `write:repository`（组织级映射再加 `write:organization`） |
| **机器人账号** | 新实例上单独创建，令牌 scope `write:repository`，并加为目标仓库的 **write 协作者** |
| **`ALLOWED_HOST_LIST`** | 若 DSH 在私有网段，Gitea 默认**拒绝投递**。需在 `app.ini` 的 `[security]` 放行（Gitea 1.27+；更早版本在 `[webhook]`） |
| **网络可达** | 双向都要通：Gitea → DSH 的 webhook 端口（3083）；DSH → Gitea 的 API |

> 注意：机器人账号的创建需要 Gitea 管理员，或该实例开放了自助注册。

### 本机需要准备

- 目标仓库在**本机真实存在的 checkout 目录**（映射的工作区路径必须是已存在的目录，否则投递会被静默跳过）
- 端口 3083 未被占用

---

## 步骤

### 0. 准备调用入口

PATH 里的 `dsh` 可能是**别的应用的** shim，先确认：

```sh
which dsh && head -5 "$(which dsh)"
```

如果它指向另一个安装（例如 `Application Support/com.changhong...`），**不要用它**。直接封装应用自带的二进制，后续命令全部通过这个函数调用：

```sh
dsh2() {
  DSH_HOME="$HOME/.dsh-gitea2" ELECTRON_RUN_AS_NODE=1 \
    "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
    "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"
}
```

把它放进当前 shell（或写进 `~/.zshrc`）。下文所有 `dsh2 ...` 都是这个函数。

### 1. 创建第二套 profile

自定义 profile 名**不会自动创建**，必须显式从模板初始化：

```sh
dsh2 --profile gitea2 --from-default-profile web --dump-config >/dev/null
```

确认成功：

```sh
dsh2 --profile gitea2 --dump-config | grep -c 'id:'
# 预期 300 行以上
```

### 2. 安装连接器

```sh
dsh2 plugin --profile gitea2 add /绝对路径/dsh-gitea-connector-0.1.0.tgz
```

装完会被自动追加进 `dsh.profile.bundles`，可用下列命令确认：

```sh
python3 -c "import json;print(json.load(open('$DSH2_HOME/profiles/gitea2/package.json'))['dsh']['profile']['bundles'])"
# 预期包含 dsh-gitea-connector
```

### 3. 改 Webhook 监听端口

连接器的监听端口写在包内 `cordis.patch.yml`（默认 3081）。**不要直接改包内文件**——重装会丢。用 overlay 覆盖：

```sh
cat > ~/gitea2-port.yml <<'EOF'
- id: gitea-connector-webserver
  config:
    host: '127.0.0.1'
    port: 3083
EOF
```

验证覆盖生效：

```sh
dsh2 --profile gitea2 --patch ~/gitea2-port.yml --dump-config \
  | sed -n '/id: gitea-connector-webserver/,+5p'
# 应看到 port: 3083
```

> **坑**：patch 的 `config` 是**整体替换**，不是深合并。所以覆盖时必须把该行需要的字段全部写出（这里只有 `host` 和 `port`）。

### 4. 补齐模型凭据（最容易漏的一步）

新的 `DSH_HOME` 是空的，**没有任何大模型 API Key**。缺了它，评审会话会被创建出来，但 agent 一启动就报错——现象很像"插件没工作"。

从旧家目录只复制**模型相关**的键（不要连带复制 Gitea 的三个凭据，否则第二套会拿着第一套的令牌去请求第二台 Gitea）：

```sh
mkdir -p "$DSH2_HOME"
python3 - <<'PY'
import os, yaml
src = os.path.expanduser('~/.dsh/.credentials.yaml')
dst_path = os.path.expanduser('~/.dsh-gitea2/.credentials.yaml')
d = yaml.safe_load(open(src))
keep = {k: v for k, v in d.get('refs', {}).items() if not k.startswith('DSH_GITEA')}
d['refs'] = keep
os.makedirs(os.path.dirname(dst_path), exist_ok=True)
with open(dst_path, 'w') as f:
    yaml.safe_dump(d, f, allow_unicode=True)
os.chmod(dst_path, 0o600)
print('copied refs:', sorted(keep))
PY
```

复制后还需要在第二套的 **设置 → 模型** 里选一次默认模型，否则新会话没有默认路由。

### 5. 启动第二套

```sh
dsh2 --profile gitea2 --patch ~/gitea2-port.yml --port 0 --no-open
```

- `--port 0` 让操作系统挑空闲端口，避免与第一套的 UI 冲突
- `--no-open` 不自动开浏览器；终端会打印实际 URL
- 该进程需要**保持运行**。建议放在独立终端窗口，或用 `nohup` 托管

### 6. 在新实例的向导里配置

打开终端打印的 URL → **设置 → Gitea**：

| 字段 | 填写 |
|---|---|
| Gitea 地址 | 第二台 Gitea 的 API 地址（DSH 能访问到的） |
| 访问令牌 | 第二台上的用户令牌 |
| 回调基址 | **第二台 Gitea 能访问到的** DSH 地址 + `:3083`，例如 `http://10.0.0.5:3083` |
| 机器人令牌 | 第二台的机器人令牌 |
| 映射 | 第二台的仓库名；工作区填本机**已存在**的 checkout 目录 |
| 写回 PR | 保持勾选 |

保存 → 每条映射点「安装 webhook」。

### 7. 验证

在第二台 Gitea 上开一个 PR，然后依次确认：

1. Gitea 仓库 Settings → Webhooks → 最近投递状态 `202`
2. 新实例里出现标题为 `Review <owner>/<repo>#<n>` 的会话
3. 会话跑完后，PR 上出现**机器人账号**的评论与行内意见

---

## 清理

停掉第二套进程（Ctrl-C，或 `kill` 对应 pid），然后：

```sh
rm -rf "$DSH2_HOME" ~/gitea2-port.yml
```

第二套装的插件、配置、会话都在 `$DSH2_HOME` 里，删掉即彻底还原。**第一套不受任何影响。**

---

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| `profile "gitea2" does not exist` | 漏了第 1 步的 `--from-default-profile web` |
| `Cannot find package '@deepseek-ai/...'` | 用了 PATH 里那个坏的 `dsh` shim，改用 `$DSH_BIN` |
| 端口 3083 被占用 | 换一个端口，同步改 overlay 和向导里的「回调基址」 |
| Gitea 投递失败 / 无投递 | `[security] ALLOWED_HOST_LIST` 未放行接收端 |
| 投递 `202` 但无会话 | 映射的工作区目录不存在（向导里显示 🔴）；或事件/动作过滤把它排除了 |
| 会话创建了但 agent 报错 | 第 4 步的模型凭据没配好 |
| PR 上没有机器人评论 | 机器人令牌缺失或无 `write:repository`；或模型未输出 `dsh-review` 代码块 |
| 评论作者不对 | 令牌贴成了别的账号——插件不校验归属，以令牌实际所属账号发言 |

---

## 已知限制

- 连接器**一个实例只能对接一台 Gitea**；要并行多台就得像本文这样多开 DSH。
- hook 记录没有绑定 `baseUrl`：在同一实例里**切换** Gitea 地址后再点「安装 webhook」，会用旧 hook id 去 PATCH 新实例，可能误改同号 hook。更换实例前请先清空配置里的 `hooks`。
- 令牌不做归属与权限校验，贴错不会报错。
