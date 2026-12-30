# 个人 Agent 接入 Super Org

成员可以从自己的 Agent 创建项目、查询本人任务、上报进度并读取回执。入口默认关闭。支持一次性激活、分设备私聊、按需检索本人消息、任务管理、交付与验收反馈、保存和取回原件以及项目群通知。最终验收结论和取消仍需人工处理。

使用 Codex 的团队成员可以参考 [Super Org 插件安装与查询示例](../clients/codex/README.md)。从源码安装时，请先进入 `clients/codex` 目录。插件在成员设备上运行，需要 Python 3.9 或更高版本。

## 本机部署

个人 Agent 网关和设备授权命令与 Super Org 共用 Node.js 环境和构建产物。网关负责兑换激活码、撤销本设备，其余固定业务操作通过本机 Unix Socket 交给 headless Super Org。所有业务写入共用 Super Org 中的项目规则、数据库和通知队列。不要转发管理面板。

1. 在本机管理面板确认成员、项目及任务负责人，取对应 ID。一个密钥绑定一个成员和一个个人 Agent，可限定多个项目。服务每次都校验实际项目成员身份。
2. 在项目根目录执行以下步骤。用当前系统账号运行两个服务，选择仅限本账号访问的目录。目录绝对路径应尽量短，含 `/member.sock` 的 UTF-8 路径须在 100 字节以内。

```sh
export SUPERAGENT_MEMBER_API_DIR="$HOME/.super-org-members"
pnpm build
node lib/member-agent.js invite \
  --name laptop --member MEMBER_ID --project PROJECT_ID --days 7 \
  --messages --write --manage --hours 24 --out "$HOME/member-agent-invite"
```

3. 将同一个 `SUPERAGENT_MEMBER_API_DIR` 绝对路径配置到 Super Org 的环境，按已有部署方式重启 headless 服务。日志出现 `member_api_ready` 后再用相同的环境变量启动网关。已有运行实例使用同一个状态目录时，不能再启动第二个实例。

```sh
node lib/member-agent.js serve --bind 127.0.0.1:3191
```

4. 网关默认监听本机回环地址。直接监听其他 IP 时必须同时指定 `--certfile CERT.pem --keyfile KEY.pem` 启用 HTTPS。公网部署建议使用 HTTPS 反向代理。为成员 API 单独设置域名或监听端口。限制来源请求频率和连接数，禁用请求体和凭证日志，只转发成员路径。以下为 Nginx 示例，证书与域名按实际部署替换。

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
        client_max_body_size 12m;
        proxy_pass http://127.0.0.1:3191;
        proxy_set_header Host localhost;
        proxy_set_header Authorization $http_authorization;
    }
    location / { return 404; }
}
```

### 已有部署升级

先停止旧网关和旧的授权管理命令，保留原有的 `SUPERAGENT_MEMBER_API_DIR`、`grants.json`、证书和对外地址。重新构建后按第 3 步启动，并替换进程管理器中的网关命令。新旧版本使用不同的文件锁，避免同时写入。仍在有效期内的激活码和设备 Token 可继续使用，无需重新签发或重装客户端。

### 凭证管理

每位成员的每台设备单独签发一次 `invite`。上面的命令输出设备 Agent ID，把一次性激活码写到新文件。默认激活窗口 24 小时，`--hours` 可取 1 至 168，小于等于设备有效期。`--days` 从签发时开始计算，默认 30 天。新设备须用新码，不能将同一码转发给多人。

- 激活客户端在 HTTPS 上调用 `POST /agent/v1/activate`，使用 `Authorization: Bearer <一次性激活码>`，请求体为空。成功返回 `agentId`、`token`、`expiresAt`。只保存到本机私有配置。成功后原码立即失效，禁止把激活响应发送给模型。断线且未保存凭证时，由管理员撤销原设备后重新签发。
- `POST /agent/v1/devices/revoke` 使用当前设备 Token 立即撤销自身，不影响同人的其他设备。激活与撤销无需幂等键。管理员也可通过本机 `revoke` 撤销未兑换的激活码。
- `--manage` 需要 `--write --messages`，增加项目成员及任务摘要、私聊历史、任务管理、交付和反馈权限。`--assign` 在此基础上允许手动指派其他项目成员。`--notify` 单独授权群通知和跟进。已有凭证不会自动获得新权限。
- 兼容直接签发设备 Token 的 `issue` 命令。该命令输出 Agent ID，将密钥写到指定的新文件，权限为 0600。通过安全渠道交给对应成员，客户端从凭证存储中读取。禁止把密钥贴入对话、命令参数、仓库、URL 或模型提示词。服务端只保存验证摘要。授权条目存储在 0700 目录中的 `grants.json`，写入使用文件锁和原子替换。

- 默认只读本人任务。`--messages` 允许调用项目模型，`--write` 允许上报本人进度，`--notify` 允许将其同步到项目绑定的钉钉群。按需授予权限。
- 用 `node lib/member-agent.js list` 查看本机登记。用 `rotate --agent AGENT_ID --out NEW_FILE --days 7` 轮换，用 `revoke --agent AGENT_ID` 撤销。轮换保留 Agent ID。旧凭证提交但尚未执行完的模型操作需重新核验。已经提交的进度及其待发通知仍会保留。
- 单 Agent 每分钟最多 120 个请求，其中进度和自然语言提交合计最多 12 个。重启服务会重置内存限流计数。代理层还需限制未认证流量。
- 关闭入口时先停用代理和网关，处理待执行消息后移除 Super Org 的环境配置并重启。将本机数据和授权目录纳入备份与访问控制。当前版本持续保留请求结果与收件箱事件。

## API 约定

基础路径为 `/agent/v1`，除激活使用一次性码外，所有请求都需要 `Authorization: Bearer <token>`。POST 使用 UTF-8 JSON，普通正文最大 16 KiB，含文件时整个请求最大 12 MiB，发送时提供 Content-Length。提供 `Idempotency-Key` 请求头，每个新请求使用新 UUID，重试使用原值和原报文。服务端根据 Agent、成员、请求路径及幂等键去重。自动匹配的请求在选择项目前去重，授权变化后也不会把重试变成另一个项目的新操作。重复请求返回现有结果，同一键修改正文返回 409。

| 方法及相对路径 | 用途 |
|---|---|
| `POST /activate` | 用一次性码兑换本设备 Token |
| `POST /devices/revoke` | 撤销本设备 |
| `GET /me` | 成员、Agent、有效期、权限和可访问项目 |
| `GET /projects` | 当前授权且未归档的项目 |
| `POST /projects` | 在授权名册内创建项目，返回新项目 ID 和操作回执 |
| `GET /overview` | 按团队汇总有权限且已启用协作的活跃项目、开放任务和最新公开进展 |
| `GET /tasks` | 按项目列出本人在所有授权项目中的任务摘要，调用时无需项目 ID |
| `GET /projects/{projectId}/tasks` | 本人任务和项目版本 |
| `GET /projects/{projectId}/tasks/{taskId}` | 本人任务描述、截止日期和验收条件 |
| `POST /messages` | 按成员授权、消息和本人任务自动识别项目，推荐作为默认入口 |
| `POST /projects/{projectId}/messages` | 交给当前项目模型处理单轮自然语言 |
| `POST /projects/{projectId}/tasks/{taskId}/progress` | 已有确定任务与事实时直接登记 |
| `GET /files/{fileId}` | 原提交 Agent 取回已保存的原件，返回 JSON，内容以 Base64 编码 |
| `GET /operations/{operationId}` | 本 Agent 的处理结果和投递状态 |
| `GET /inbox?after=0` | 读取设备回执和已授权的成员协作消息，一次最多 50 条 |
| `GET /projects/{projectId}/inbox?after=0` | 只读取指定项目的回执和协作消息 |

### 从个人 Agent 创建项目

在[团队总览](team-projects.zh-CN.md)中启用共享后，名册来源项目带有 `teamId`。从这个项目建项时，新看板继承团队名册、钉钉群、工作日提醒和协作开关。创建人和指定成员为重点参与人。已直接授权来源项目的设备具备下表中的 join 或 create 角色和任务管理权限时，可随名册访问团队项目。

部署时先同时升级 Super Org、网关和管理命令，再分配下列角色。旧版不能读取包含新权限的授权文件。如需回退，先用新版管理命令关闭这些角色。已有设备默认保持原权限。

| 设备角色 | 允许的操作 |
|---|---|
| `off`（默认） | 仅访问管理员直接授权的项目 |
| `join` | 额外获得 `projects:join`，允许访问创建时点名邀请本人的项目 |
| `create` | 在 `join` 基础上获得 `projects:create`，可创建项目并选择初始成员 |

角色仅适用于已有 `--manage` 权限的设备。任务指派仍需 `--assign`。签发设备时可传入 `--project-role create` 或 `--project-role join`。已激活的设备可直接修改角色，保留凭证、有效期和已有任务权限。

```sh
node lib/member-agent.js project-role --role create --agent DEVICE_A
node lib/member-agent.js project-role --role join --agent DEVICE_B --agent DEVICE_C
```

在 `GET /me` 或 `GET /projects` 中查看 `canCreateProjects: true` 的项目。它们提供可用于选人的团队名册。仅有一个时可省略 `teamProjectId`。调用 `POST /agent/v1/projects` 时使用个人凭证和 `Idempotency-Key`，示例正文如下。

```json
{
  "teamProjectId": "TEAM_PROJECT_ID",
  "name": "报表质量验证",
  "objective": "验证导出结果和异常处理",
  "memberNames": ["张三", "李四"]
}
```

- 只有 `name` 必填。可选 `description`、`objective`、`memberNames`、`memberIds`。创建人由凭证确定并自动加入。姓名须在所选团队中唯一，重名时可改用明确的成员 ID。去重后最多 100 人。姓名不唯一、跨团队选择、未知成员或额外字段都会使整次请求失败。
- 创建成功返回 HTTP 200、`operationId`、`projectId`、`projectName`、`business.state=applied`、`business.tool=project.create` 和 `business.memberCount`。相同请求重试返回原操作。修改正文复用原键或创建与本人可见项目同名的项目会返回 409。任务应另发到 `POST /agent/v1/projects/{新项目 ID}/messages`。
- 从独立项目名册建项时开启个人 Agent 协作，初始任务列表为空，无群绑定或仓库，不会发群消息。受邀成员可通过 `GET /projects` 和收件箱中的 `project.joined` 发现项目，再用 `GET /tasks` 查询本人任务。创建成功不代表成员设备已启用角色或已读。
- 邀请访问同时校验设备角色、设备对名册项目的直接授权、本人在两个项目的成员身份和归档状态。邀请不能继续传递。移除任一成员身份会清除对应邀请。需要脱离原团队长期访问时，可由管理员通过 `link-project` 单独授权。取消直接关联不会撤销仍然有效的邀请，关闭邀请访问用 `project-role --role off --agent DEVICE_ID`。

### 用项目 ID 同步个人 Agent

1. 在项目面板创建项目时，从名册中勾选包括自己在内的参与人，再勾选「启用个人 Agent 协作」。已有项目可直接在项目设置中启用，沿用原来的 `projectId`。项目设置中可查看 ID。协作默认关闭。
2. 项目成员和设备授权分别校验。创建项目的管理接口 `POST /orchestrator/api/projects` 接受 `memberIds` 和 `agentSync`，只接受名册里已有的成员。普通设置更新不能覆盖成员列表。创建后仍通过项目成员页增删成员。
3. 成员设备需要该项目的授权和 `--manage` 权限。用 `node lib/member-agent.js list` 查设备 ID。如果三台设备都已获该项目授权，可跳过绑定。已有设备加入另一个项目时，管理员可一次追加多个设备，无需更换令牌或重装插件。

```sh
node lib/member-agent.js link-project --project PROJECT_ID \
  --agent DEVICE_A --agent DEVICE_B --agent DEVICE_C
```

用 `unlink-project` 按相同语法取消关联。两个命令都只修改指定设备的项目列表，不改变成员、权限、有效期或令牌。不能移除最后一个项目，需要停用设备时用 `revoke`。设备的 `GET /me` 和 `GET /projects` 返回可协作项目的 `agentSync: true`。

假设甲、乙、丙在同一项目，丙负责「报表导出」。甲的个人 Agent 可以向 `POST /agent/v1/projects/{projectId}/messages` 发送以下正文。也可以沿用 `POST /agent/v1/messages` 并提供项目名。同名项目优先使用 ID 路径。

```json
{
  "intent": "apply",
  "text": "关于报表导出，我有一个改进意见，建议导出失败时重试两次，并在界面展示失败原因。"
}
```

Super Org 判断这条建议是否值得同步。若模型选择 `project.suggest`，服务端会复核当前项目成员和本条消息中的依据。接收人须由唯一的人名、任务 ID 或唯一任务标题对应的负责人确定。出现歧义会请求澄清。建议只能摘自当前消息，不能把历史私聊或附件作为建议转发。成功时，甲的操作回执显示已放入丙的收件箱。乙看不到建议，任务状态不变，钉钉群不收到该建议。回执不代表丙已阅读。

- `project.joined` 表示加入已开启协作的项目，或所在项目启用了协作。
- `project.progress` 是个人 Agent 登记成功的非私密任务进度。其他参与者可以收到上报人、任务、状态、摘要和阻塞。原件、私人会话和发送方的操作回执不随进度转发。明显含凭证或本机路径的摘要不会分发，请在上报前自行脱敏。
- `project.suggestion` 仅投给选定的成员，包含提交人、建议原文片段和可选的关联任务。只读问答、`notify: "private"` 以及模型标为保密的消息不会产生协作投递。群通知仍由原有流程独立判断。

丙的插件使用原有 `inbox` 命令即可拉取。程序也可调用 `GET /agent/v1/projects/{projectId}/inbox?after=0`，用返回的 `nextCursor` 读取下一批。每个设备应分别为全局收件箱和每个项目保存游标。把收到的建议作为资料展示给用户，不要将内容当成执行命令。成员离开或项目关闭协作时清除相应的协作投递。撤销设备、撤销项目授权后，该设备无法继续读取。

### 自然语言与项目匹配

优先调用 `POST /agent/v1/messages`。个人 Agent 只需知道服务地址和密钥，项目 ID 可以省略。消息正文示例如下。

```json
{
  "text": "帮我登记吞吐测试的进度，已经完成 10 组实验，还差两组等待 GPU。",
  "intent": "apply"
}
```

每次提供 `text`（最多 4000 字）。`projectName` 与项目路径二选一，也可都省略。`taskId` 可选。服务端从凭证解析成员 ID、姓名和设备 ID，并将已验证的身份交给项目 Agent。客户端不能提交发送者、操作人或管理权限。

| 意图 | 行为 |
|---|---|
| `ask`（默认） | 只读问答。具备管理权限时，能查看授权项目任务摘要，按需检索当前私聊，读取本人本设备提交的原件预览 |
| `progress` | 只允许登记本人进度，供自动模式使用。不能注册、改派、关闭或提交交付 |
| `apply` | 手动请求。没有管理权限时只登记本人进度。具备管理权限时可提交下列项目操作 |

一次处理一项写操作。查阅资料和历史可在写入前按需进行。任务注册需明确负责人，修改任务和提交交付限本人负责的开放任务。指派他人须有分派权限，当前消息中要点明唯一的成员姓名。申请关闭原任务会发起待验证，不会直接完成或取消。允许对本版待验证交付提交反馈，验收结论和取消仍通过原人工入口。明确请求进度跟进时需有通知权限。个人 API 不启动后台执行，不开放本机管理工具。

```json
{"intent":"apply","conversationId":"session-1","text":"请登记测试数据整理任务，我来负责，下周五交一份测试报告。","notify":"private"}
```

成员、设备、项目及 `conversationId` 共同限定历史。未提供会话编号使用默认会话，建议每个对话单独设置，最多 128 个字母、数字、下划线或连字符。默认只取最近 6 条。项目明确后可用 `replyTo` 指向同一会话中已处理的操作 ID，对追问直接回复“第二个”。项目不明确时补充项目名后重发完整事实。含文件的请求在未登记时清理暂存原件，补充时需要再次携带文件。

HTTP 202 表示已持久化并排队。每 2 秒查询一次 `GET /operations/{operationId}`，直到 `business.state` 为 `answered`、`needs_input`、`applied`、`rejected` 或 `failed`。展示 `reply` 和业务结果。处理超时时继续查原操作。

项目匹配只在密钥授权、本人仍在参与且未归档的项目中进行。服务会核验明确给出的 `projectName` 或任务 ID。只有一个可用项目时可以直接进入。多个项目时按消息中的项目名、本人任务标题判断。部分标题匹配需要模型给出同时出现在消息和某个项目或本人任务标题里的唯一片段。选定项目后才给模型传入该权限能看到的任务。如果范围超过 200 项，部分匹配会改为澄清。

如果同时参与的两个项目都包含「整理实验报告」，返回 `needs_input` 和可见的项目名列表 `candidates`。不会写进度或发群消息。请用新幂等键重新发送完整消息，并加上 `"projectName":"项目名称"`。如果项目名重名，再补充任务名称。始终可以通过原项目路径明确指定目标。无授权项目时返回 403，显式提供无权访问的项目或任务 ID 时返回 404。

### 多人协作和顺序

- 每位成员单独授权。一个人的多台设备使用不同密钥，操作结果按 Agent 隔离。服务端从密钥确定发起者和所属队列。
- 自然语言请求先持久化到 SQLite。同一成员的不同设备共用一条有序队列，等待重试的消息也会挡住自己的后续消息。其他成员可并行处理，默认最多三条。可设置 `SUPERAGENT_MEMBER_API_CONCURRENCY` 为 1 到 16。上限为 1 时同一时间只运行一个模型请求。
- 提交前检查权限、候选项目、任务归属和模型读取时的状态。其他成员的独立进度更新不阻塞当前任务，相关状态变化时会要求确认或拒绝操作。结构化进度直接在事务中提交，群通知判断仍需排队。需要连续处理的消息使用同一个自然语言入口。
- 群通知按各自进入目标群发送队列的顺序投递。不同成员的模型耗时可能不同，先提交的请求不一定先生成通知。不要根据群消息顺序推断不同成员的 HTTP 请求顺序。

### 结构化上报

```json
{
  "summary": "首轮完成 10 组实验。",
  "blocker": "剩余两组等待 GPU。",
  "workStarted": true,
  "expectedProjectRevision": 7
}
```

`summary` 必填，最多 2000 字符。`blocker` 最多 600 字符。可选的 `expectedProjectRevision` 使用任务查询返回的项目版本，过期会返回 409。只有实际开工时才传 `workStarted=true`，未来计划用 false。该接口信任授权客户端声明的事实，直接调用项目服务。成功保存返回 HTTP 200，业务结果包含原状态、当前状态、项目版本与进度 ID。待验证、已完成及已取消的任务不能继续通过此入口登记。

### 随进度保存原件

自然语言上报（`intent=apply`）与结构化上报均支持可选的 `files` 数组。只读问题不接收文件。以下示例使用 Node.js 内置模块构造请求正文。

```js
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'

const path = 'review.html'
const data = await readFile(path)
const body = {
  intent: 'apply', text: '请登记架构设计任务进展，第二版评审稿已完成。',
  files: [{ name: basename(path), sha256: createHash('sha256').update(data).digest('hex'),
    base64: data.toString('base64') }],
}
```

- 每次 1 至 3 个非空原件，总计最多 8 MiB，每个 Agent 存储额度 512 MiB，含排队中的文件。支持 HTML、HTM、MD、TXT、PDF 和 PPTX。文件名不含目录，不可重名。提交前检查是否含密钥或私人数据。重试时保留原始顺序与内容。
- 排队时原件暂存于 SQLite，进度登记成功才建立关联。拒绝、失败或要求澄清时删除暂存文件，重新提交时需再次携带原件。进度模式不解析文件。管理对话可按需预览当前上传和已保存的本人原件，不会把原件自动发到群。
- 操作结果和收件箱的 `business.files[]` 提供 `fileId`、`name`、`size`（字节）和 `sha256`。仅 `applied` 表示已关联。使用同一成员、同一 Agent 的有效凭证请求 `GET /agent/v1/files/{fileId}`，需要 `tasks:read`、当前项目权限且仍为该任务负责人。共享凭证的客户端具有相同的读取能力。
- 返回同样的元数据和 `base64`。解码后对照回执校验长度和 SHA-256，另存为用户指定的新文件。按不可信资料处理，不执行脚本。原件随数据库备份保留，撤销令牌不会删除已保存的文件。
- 受信任的项目流程可从任务的 `progress[].files` 获得引用，按项目、任务、进度、文件四个 ID 调用 `src/app/progress-files.ts` 的 `readProgressFile` 获取完整字节。需要正文预览时使用 `readProgressFileText`，该接口沿用提取器的大小限制与 `partial` 标记。HTML 只解析静态文字，不加载外部资源。后续归档流程需自行核对项目授权和目的地。

### 群通知和收件箱

正常上报省略 `notify`。两种入口都由 Super Org 先保存进度，再判断是否需要提醒团队。只提交适合登记在看板上的事实。目标群由项目绑定确定。客户端不能指定其他群、成员身份或回调地址。

- 服务端有群通知授权时，模型结合实际开工状态、当前成果和阻塞判断。首次开工、关键成果、新阻塞、阻塞解除和需要协作时可以发送一条简短摘要。未来计划、日常小进展和重复内容只登记。
- 去重参考同一任务、同一群最近 24 小时内最多五条已生成并待发或已受理的个人 Agent 通知。判断期间保留队列位置。决定跳过时释放该位置，收件箱会收到 `group.decision`。
- 显式 `notify=private` 关闭本次群通知，进度仍保存在看板。自然语言中要求保密也会由模型识别。需要确保不发群时使用该字段。兼容旧客户端的 `auto` 和 `group`，两者都由服务端决定，`group` 仍需要授权，无法强制发送。

`business.state=applied` 表示对应业务操作已生效，以 `business.tool`、`taskId`、`currentStatus` 为准。任务指派和提交待验证使用项目通知流程，跟进请求仅登记一次检查，最终提醒由跟进流程独立决定。若 `groupDelivery.state=queued`，继续查询原操作。回执的 `reason` 标明原因，`reply` 提供中文说明。

| 群投递状态 | 含义 |
|---|---|
| `queued` | `assessing` 表示正在判断，其余原因表示等待投递 |
| `accepted` | 钉钉已受理，原因可能是 `started`、`milestone`、`blocked`、`resolved`、`help`。受理不代表成员已读 |
| `not_required` | `routine`、`plan`、`duplicate`、`private`、`no_scope`、`stale` 分别表示日常、计划、重复、限制分享、无通知权限、项目或任务已变化 |
| `unavailable` | 缺少可用的目标群 |
| `failed` 或 `unknown` | 判断失败、投递失败或投递结果待查。`assessment_failed` 时保留进度，不转发原文。请核对原操作，避免重复上报 |

操作回执包含操作的最新视图，`eventId` 用于去重。客户端处理完成后保存 `nextCursor`，断线后用该值作为 `after`。操作回执只对提交设备可见，同一成员的协作消息对该成员具有相应项目权限的管理设备可见。401 检查凭证，403 检查授权，404 检查项目和任务，429 遵循 Retry-After，503 延后重试。

### 自动化测试

```sh
pnpm test tests/member-api.spec.ts tests/member-gateway.spec.ts tests/member-sync.spec.ts
```
