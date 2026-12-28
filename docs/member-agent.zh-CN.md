# 个人 Agent 接入 Super Org

成员可以从自己的 Agent 查询本人任务、上报进度并读取回执。入口默认关闭。第一版支持单轮问答、单项进展和钉钉项目群通知。文件、历史会话、项目管理和人工验收不在此入口开放。

## 本机部署

使用现有 headless Super Org、Python 3.10+、Gunicorn 和 Flask。Flask 只转发固定操作到本机 Unix Socket。所有业务写入共用 Super Org 中的项目规则、数据库和通知队列。不要转发管理面板。

1. 在本机管理面板确认成员、项目及任务负责人，取对应 ID。一个密钥绑定一个成员和一个个人 Agent，可限定多个项目。服务每次都校验实际项目成员身份。
2. 在项目根目录执行以下步骤。用当前系统账号运行两个服务，选择仅限本账号访问的目录。目录绝对路径应尽量短，含 `/member.sock` 的 UTF-8 路径须在 100 字节以内。

```sh
export SUPERAGENT_MEMBER_API_DIR="$HOME/.super-org-members"
python3 -m venv scripts/member-agent/.venv
scripts/member-agent/.venv/bin/pip install -r scripts/member-agent/requirements.txt
python3 scripts/member-agent/grants.py issue \
  --name laptop --member MEMBER_ID --project PROJECT_ID --days 7 \
  --messages --write --notify --out "$HOME/member-agent-token"
```

3. 将同一个 `SUPERAGENT_MEMBER_API_DIR` 绝对路径配置到 Super Org 的环境，构建并按已有部署方式重启 headless 服务。日志出现 `member_api_ready` 后再启动 Flask。已有运行实例使用同一个状态目录时，不能再启动第二个实例。

```sh
scripts/member-agent/.venv/bin/gunicorn --bind 127.0.0.1:3191 \
  --workers 2 --threads 4 --no-control-socket --chdir scripts/member-agent 'gateway:create_app()'
```

4. 公网使用 HTTPS 反向代理。为成员 API 单独设置域名或监听端口。限制来源请求频率和连接数，禁用请求体和凭证日志，只转发成员路径。以下为 Nginx 示例，证书与域名按实际部署替换。

```nginx
# Inside http {}
limit_req_zone $binary_remote_addr zone=member_api:10m rate=5r/s;
server {
    listen 443 ssl;
    server_name agents.example.org;
    ssl_certificate /etc/ssl/example/fullchain.pem;
    ssl_certificate_key /etc/ssl/example/key.pem;
    location ^~ /agent/v1/ {
        limit_req zone=member_api burst=12 nodelay;
        limit_req_status 429;
        client_max_body_size 16k;
        proxy_pass http://127.0.0.1:3191;
        proxy_set_header Host localhost;
        proxy_set_header Authorization $http_authorization;
    }
    location / { return 404; }
}
```

### 凭证管理

`issue` 输出 Agent ID，将密钥写到指定的新文件，权限为 0600。通过安全渠道交给对应成员，客户端从凭证存储中读取。禁止把密钥贴入对话、命令参数、仓库、URL 或模型提示词。服务端只保存验证摘要。授权条目存储在 0700 目录中的 `grants.json`，写入使用文件锁和原子替换。

- 默认只读本人任务。`--messages` 允许调用项目模型，`--write` 允许上报本人进度，`--notify` 允许将其同步到项目绑定的钉钉群。按需授予权限。
- 用 `python3 scripts/member-agent/grants.py list` 查看本机登记。用 `rotate --agent AGENT_ID --out NEW_FILE --days 7` 轮换，用 `revoke --agent AGENT_ID` 撤销。轮换保留 Agent ID。旧凭证提交但尚未执行完的模型操作需重新核验。已经提交的进度及其待发通知仍会保留。
- 单 Agent 每分钟最多 120 个请求，其中进度和自然语言提交合计最多 12 个。重启服务会重置内存限流计数。代理层还需限制未认证流量。
- 关闭入口时先停用代理和 Flask，处理待执行消息后移除 Super Org 的环境配置并重启。将本机数据和授权目录纳入备份与访问控制。当前版本持续保留请求结果与收件箱事件。

## API 约定

基础路径为 `/agent/v1`，所有请求都需要 `Authorization: Bearer <token>`。POST 使用 UTF-8 JSON，最大 16 KiB。提供 `Idempotency-Key` 请求头，每个新请求使用新 UUID，重试使用原值和原报文。服务端根据 Agent、成员、项目、操作类型和目标去重。重复请求返回现有结果，同一键修改正文返回 409。

| 方法及相对路径 | 用途 |
|---|---|
| `GET /me` | 成员、Agent、有效期、权限和可访问项目 |
| `GET /projects` | 当前授权且未归档的项目 |
| `GET /projects/{projectId}/tasks` | 本人任务和项目版本 |
| `GET /projects/{projectId}/tasks/{taskId}` | 本人任务描述、截止日期和验收条件 |
| `POST /projects/{projectId}/messages` | 交给当前项目模型处理单轮自然语言 |
| `POST /projects/{projectId}/tasks/{taskId}/progress` | 已有确定任务与事实时直接登记 |
| `GET /operations/{operationId}` | 本 Agent 的处理结果和投递状态 |
| `GET /inbox?after=0` | 读取本 Agent 的后续消息，一次最多 50 条 |

### 自然语言

```json
{
  "text": "帮我登记吞吐测试的进度，已经完成 10 组实验，还差两组等待 GPU。",
  "intent": "apply",
  "notify": "private"
}
```

`text` 最多 4000 字符。可选的 `taskId` 将上下文限制到具体任务。默认 `intent=ask` 只回答，`apply` 允许登记本人进度。模型只接收本人任务的有限信息，提交前再次检查授权、负责人及项目版本。任务不明确时返回 `needs_input`，下一条请求用新键提供完整上下文。只读问答不会发群。

HTTP 202 表示已持久化并排队。每 2 秒查询一次 `GET /operations/{operationId}`，直到 `business.state` 为 `answered`、`needs_input`、`applied`、`rejected` 或 `failed`。展示 `reply` 和业务结果。处理超时时继续查原操作。

### 结构化上报

```json
{
  "summary": "首轮完成 10 组实验。",
  "blocker": "剩余两组等待 GPU。",
  "workStarted": true,
  "expectedProjectRevision": 7,
  "notify": "group"
}
```

`summary` 必填，最多 2000 字符。`blocker` 最多 600 字符。可选的 `expectedProjectRevision` 使用任务查询返回的项目版本，过期会返回 409。只有实际开工时才传 `workStarted=true`，未来计划用 false。该接口信任授权客户端声明的事实，直接调用项目服务。成功保存返回 HTTP 200，业务结果包含原状态、当前状态、项目版本与进度 ID。待验证、已完成及已取消的任务不能继续通过此入口登记。

### 群通知和收件箱

`notify` 默认为 `auto`，有群通知权限时每次成功登记进展都会申请群摘要。显式使用 `private` 可关闭此次额外群摘要，写入的项目事实仍会在看板可见。显式使用 `group` 需要群通知权限。只提交可公开的进度内容，结构化摘要和阻塞信息会原样进入群通知。群目标由当前项目绑定确定，禁止传入其他群、成员身份或回调 URL。

群投递与业务结果分别记录。若 `groupDelivery.state=queued`，继续查询同一操作。钉钉受理后显示 `accepted`，不代表成员已读。`not_required` 表示无需通知，`unavailable` 表示无可用目标。`failed` 或 `unknown` 时先核对消息，避免重复上报。

收件箱的每条事件包含操作的最新视图，`eventId` 用于去重。客户端处理完成后保存 `nextCursor`，断线后用该值作为 `after`。成员的不同 Agent 不共享收件箱。401 检查凭证，403 检查授权，404 检查项目和任务，429 遵循 Retry-After，503 延后重试。

### 自动化测试

```sh
pnpm test tests/member-api.spec.ts
scripts/member-agent/.venv/bin/python -B scripts/member-agent/test_gateway.py
```
