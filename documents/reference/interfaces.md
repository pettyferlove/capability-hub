# HTTP、MCP 与 CLI

## HTTP

HTTP 契约在 packages/contracts/src；http/ 目录按业务划分 Response，请求 Schema 由同包公开导出。请求体/查询在入口校验，错误返回 code、message、details、retryable 和 request_id；意外内部错误不暴露原文。响应开始后失败则终止连接或推送约定的错误帧。响应头 `X-Capability-Hub-Version` 为实例版本，`X-Capability-Hub-CLI` 为 `recommended=版本, minimum=版本`；交付网页时另带 `X-Capability-Hub-Web-Build`。

| 入口组                                                   | 用途                                   |
| -------------------------------------------------------- | -------------------------------------- |
| /api/auth/status、/auth/setup、/auth/login、/auth/logout | 初始化和浏览器认证                     |
| /auth/cli/request、/auth/cli/poll、/api/cli/approve      | 浏览器批准 CLI                         |
| /api/assets、/api/assets/:id/versions/:versionId         | 按受众发现与读取固定版本               |
| /api/scenarios、/api/catalog/keywords                    | 可选目录场景与可见发布的关键词建议     |
| /api/catalog/discovery、/api/catalog/discovery/turn      | 首页对话式发现；匿名或浏览器会话       |
| /api/ratings、/api/nominations                           | 按 asset_id 推荐、按 release_id 提名   |
| /api/versions/:id/manifest、archive、files               | 已发布固定内容；归档 HEAD 只读元数据   |
| /api/install-tickets/:ticket、/archive                   | 清单与一次性归档；HEAD 归档返回 405    |
| /skills/:slug/:version、/mcp-servers/:slug/:version      | 人可读公开资源地址，按匿名权限         |
| /api/feedback、/api/assets/:id/feedback                  | 私有反馈提交、详情、处理与分页         |
| /api/hub-feedback、/api/admin/hub-feedback               | 本人平台反馈与处理队列                 |
| /api/management/*                                        | 维护和候选审查                         |
| /api/intakes、/api/sources、/api/publication-requests    | 接收与团队候选、来源、审核             |
| /api/me/*、/api/tokens、/api/git-credentials             | 个人资料、会话、令牌与仓库凭据         |
| /api/admin/*                                             | 账号、角色、审计及运行管理             |
| /api/hub-mcp-config、/connect/mcp                        | 首次接入配置与 Markdown 说明，无秘密值 |
| /api/cli-installation、/connect/cli                      | 匿名 CLI 安装步骤；JSON 含 `cli`       |
| /api/hub-share、/INSTALL.md                              | 公开分享邀请与不预选客户端的接入引导   |
| /connect/skills/use-capability-hub/SKILL.md              | 随产品交付的官方客户端使用指南         |
| /mcp                                                     | Hub MCP；需要有效身份                  |

需要修订的修改携带 If-Match，幂等用例携带 Idempotency-Key。Cookie 写入还需 CSRF。

资产详情与版本历史可用 `latest_readable=1` 读取符合当前及历史受众的发布，不改指针。`GET /api/assets/:id/versions/:versionId` 按 UUID 读固定版，返回 `release`、`latest_release`、`is_latest`、`public_readable`；`current_readable` 表示当前指针是否可读。撤回、不可读或版本不属该资产时返回 404，不回退。列表的 `current_release.scenarios` 仅含启用场景 ID 和名称；当前及固定版详情的发布对象另含场景说明。

`GET /api/catalog/skill-bundle` 以重复的 `version_id` 指定 1–8 个不同的版本 UUID，按匿名或浏览器会话权限交付 ZIP（`<slug>/原路径`）。每个 Skill 只能选一个可读版本，任一项不可交付则整批失败。未压缩内容合计超过 100 MiB 需分批（413）；每实例同时最多 2 个合包请求，超出返回 429，`HEAD` 返回 405。

`GET /api/catalog/discovery` 返回模式、`viewer_key` 和可见提示。`POST /api/catalog/discovery/turn` 接受同源 JSON，允许匿名或带 CSRF 的浏览器会话，拒绝 Bearer。`message` 提问，`filter` 改条件，`direction` 选方向；续轮须原样回传签名 `context`（最多 16 KiB），关键词模式不接受上下文。来源失效、签名无效或上下文过大须重新提问；访客或模式变化返回 409。默认返回 JSON；对话提问用 `Accept: text/event-stream` 接收 `stage`（`catalog`、可选 `writing`、`verify`）和最终 `result`。开流后 HTTP 为 200，失败看 `error` 帧的 `status`、`error.code`，不推草稿或自动重试。按 `request_id` 查 `discovery.turn_failed` 的 `reason`，有结构化诊断时再查 `output.issue`；不记录原文。
安装步骤的 `cli` 给出 `recommended`、`minimum` 和 `minimum_reason`。

「团队与权限」的账号详情区分直接与继承授权，团队详情区分授给团队的角色和仅以该团队为范围的授权。`GET /api/admin/role-scope-options` 仅向持有平台级 `identity:manage` 的账号返回来源和资产的 ID、名称及所属团队，不返回内容或凭据。

`POST /api/publication-requests` 通过 `scenario_ids` 引用已登记场景，也可用 `proposed_scenarios` 提交 `name`、`description`；新定义需要平台审核。场景修订由 `GET /api/admin/scenarios` 返回；`PATCH /api/admin/scenarios/:id` 可编辑（`edit`）、合并（`merge` 与 `target_id`）或停用（`disable`）。合并使已有发布可按目标场景检索，不改写历史快照和授权。

`GET /api/publication-requests/:id/reviewers` 向提交者、资产维护者和范围内审核者返回能决定该待审申请的有效账号 `items`（`id`、`display_name`、`username`），排除提交者和通用提名的来源共享者；申请已结束返回 409。`GET /api/management/assets/:id/reviewer-preview` 供资产维护者按草稿预览，参数为 `category`、可重复的 `scenario_id` 与 `audience`，含新场景定义时加 `proposed=true`，名单不含当前账号。名单与批准鉴权同一范围，只作展示。

身份管理员在「团队与权限 → 业务场景」可删除未使用的词条。`GET /api/admin/scenarios/:id/references` 按发布申请（含同名待审定义）、发布记录、来源目标、场景授权和合并关系返回分项及总数。`DELETE /api/admin/scenarios/:id` 需 `If-Match` 和 `Idempotency-Key`，有引用时返回 409 `SCENARIO_IN_USE`。

`POST /auth/login` 接受 `username`、`password` 和 `provider`。来源为 `local` 或 `ldap`，省略时仅验证本地密码。实例未启用 LDAP 时，选择 `ldap` 返回 403 `LDAP_DISABLED`。当前账号和管理台用户记录均以 `auth_provider` 标明来源。

从头像菜单进入运营中心（`/operations`）可查看资源趋势。`GET /api/admin/resource-activity?days=7` 支持近 7 或 30 个北京时间自然日，分别按正式发布时间、分发审计时间和反馈提交时间计数。使用包含归档下载、Skill 加载和安装准备请求；当期反馈按当前处理状态分组。

运营总览、Agent 运行分析、Token 用量、实例运行和操作审计需要平台级 `audit:read`。实例运行与 Agent 运行分析复用 `GET /api/admin/operations` 快照，执行趋势按创建日统计，成功率为完成数除以完成、失败和超时之和。HTTP P95 为本进程耗时桶界限。

「Token 用量」使用 `GET /api/admin/token-usage` 按模型请求开始时间汇总留存调用。`period` 支持 `today`、`7d`、`30d` 和默认的 `all`；全部留存按月，其余按日。Agent、模型档案和用户占比均以已确认 Token 为分母，部分回传和待结算请求单列。

`PATCH /api/assets/:id/usage` 更新 Skill 的资产级使用要求，请求体为 `{ "requires_api_key": true }` 或 `false`，需要当前资产维护权限及 `If-Match`。新建资产默认 `false`；目录列表、详情和资产维护列表返回 `requires_api_key`。非 Skill 返回 422，修订冲突返回 412；变更记录审计，不保存实际 API Key。实际变更会递增资产修订，并按现有审核上下文规则使待审申请失效；当前已发布内容保持可用。

Skill 的上传与提交审核请求均可携带布尔字段 `requires_api_key`；MCP 不接受此字段。接收详情返回 `proposed_requires_api_key`，提交时可明确修正，省略时沿用本次接收声明或资产当前声明。审核申请将其纳入 `canonical_policy_json` 与 `policy_digest`，审核响应和发布记录保留提交时的值；通过后将该声明用于资产标签。已有资产上传新版本不会提前修改当前目录标签。

`GET /api/assets` 的 `current_release.evaluation` 与首页发现结果的 `evaluation` 均按卡片的固定发布读取，只含已评分维度的 `id`、`score`、`band`、`confidence`。无现行标准结果、无评分或非 Skill 时省略该字段。

`GET /api/assets/:id/versions/:versionId/evaluation` 按固定发布的受众和冻结声明取结果，支持匿名访问与个人只读令牌。无结果时 `evaluation` 为 null。已有结果可在更新期间继续展示，附扫描规则版本 `scan_ruleset`。能查看证据的会话可获得匹配的尝试 `latest_attempt_id`，等待额度时还会返回 `next_window_at`。上一发布可读且双方使用同一现行标准与评测器时返回 `baseline`。版本不可读返回 404。

`GET /api/management/versions/:versionId/evaluations` 返回 `items` 历史列表、阶段进度、失败原因和逐项依据。资产维护者可读全部版本，审核者可读其审核范围内申请对应的候选版本，已发布版本还须可读。维护与审核响应均说明模型是否启用、能否手动发起及等待额度的下一窗口。

`GET /api/publication-requests/:id/evaluation` 向审核者和资产维护者返回候选评测及申请提交时冻结的发布基线。标准和评测器一致、双方置信度均为中或高时，维度下降至少 10 分列为回归。混淆对象名称按读者当前权限裁剪。

`GET /api/management/versions/:versionId/evaluations/:evaluationId/iteration.zip` 只接受浏览器会话，按指定版本和评测交付[迭代包](../getting-started/workflows.md#发布与审核)。不带参数限资产维护者；`view=published` 核对固定发布的读权、明细权限和冻结声明；`publication_request_id` 按该申请授权并匹配候选声明。三种用法互斥，不回退至其他评测。

`POST /api/management/versions/:versionId/evaluations` 要求资产维护与 AI 执行权限、幂等键及会话 CSRF。传 `publication_request_id` 时按该申请的固定版本与冻结声明登记。新登记的记录返回 202，包括从其他版本复制全部或部分结果的记录；同一版本已有相同主体的评测时返回 200。每个资产每 UTC 日合计最多受理三次手动请求，复用结果也计次；同一用户在 24 小时幂等有效期内重放同一请求只计一次。超限返回 429，MCP 返回 422，撤销或封禁返回 409。

## Hub MCP

服务器通过官方 SDK 在同一 `/mcp` 入口支持现代 `2026-07-28` 协议及使用 `initialize` 握手的 `2025-03-26`、`2025-06-18`、`2025-11-25` Streamable HTTP 客户端。握手协议采用无会话模式，各版本共用工具定义、令牌作用域与逐请求身份校验。MCP 标准协议兼容不属于项目旧数据或旧业务接口的兼容；不通过伪造版本 Header 转换协议，也不提供旧式 HTTP+SSE 独立端点。

集成测试覆盖现代协议发现，以及上述三个握手版本的初始化、工具列表、工具调用、贡献权限隔离和令牌撤销；具体 Agent 产品仍须另行完成真实连接验收。`serverInfo.version` 为实例版本，CLI 桥接升级提示见[接入助手](agent-clients.md#接入助手与高级入口)。

| 工具                          | 交付结果                                               |
| ----------------------------- | ------------------------------------------------------ |
| search_skills / search_mcp    | 可见固定版本资源及分页                                 |
| get_asset_version             | 按资源名称和版本号定位可读已发布版本、安装项及版本提示 |
| load_skill / read_skill_file  | 根正文或指定参考文件；load_skill 含版本提示            |
| install_skill                 | 清单、下载命令或分段 Base64；`cli_requirement`         |
| get_mcp_config / activate_mcp | 客户端配置、变量及连接步骤；Hub 不实际连接目标         |
| list_share_teams              | 已加入且有创建权限的启用团队名称与 ID                  |
| share_skill                   | 接收 Skill 并进入静态扫描和网页审核流程                |
| report_asset_feedback         | 上报固定版本的问题或建议，返回编号、状态与详情链接     |
| rate_asset                    | 按 asset_id 推荐或取消推荐资源                         |

`install_skill` 的 `download.mode` 区分 `public`（按名称、`--version`、`--url` 安装）和 `ticket`（使用 `cli_command` 中的 `--ticket` 地址）。`download.url` 是直接下载的归档地址，不是票据入参。`source_record` 是 CLI 会写入的来源记录文件名与内容（inline 只在首块返回），不经 CLI 落盘时一并写入 Skill 目录，`outdated` 据此识别来源。

`cli_requirement` 提供 `minimum_version`、`recommended_version`、`check_command` 和 `upgrade_url`。版本提示含 `latest_release`（`version_id`、`version_label`、`published_at`，不可读时为 `null`）、`is_latest`、`lifecycle`、`deprecation_reason` 和可读替代的 `replacement_asset_slug`；不替换固定版本。

hub:read 不注册贡献工具。hub:contribute 的分享操作需要创建或维护权限，推荐要求当前发布可读，反馈要求指定版本可读。工具调用重新解析当前身份，读取只交付可读已发布内容。发布审核、资源删除撤销、权限及共享凭据变更使用网页入口。客户端配置与变量格式见 [Agent 客户端接入](agent-clients.md)。

远程 MCP 服务地址禁止内嵌账号密码，公网建议使用 HTTPS。API Key 和团队 Bearer Token 可由使用者自备或由 Hub 共享。录入、替换共享凭据须再次确认。已登录且可读该版本的用户可从安装配置中复制原值，公开版本对所有登录用户开放。共享值单独提交、加密保存，写入须传 `confirm_sharing: true`。维护接口 `GET/PUT /api/management/assets/:id/mcp-keys` 按地址、头名及认证方式区分绑定，Bearer 使用 `scheme: "bearer"`。写操作需要 If-Match 和 Idempotency-Key。

## 资源反馈

`report_asset_feedback` 支持 Skill/MCP，`kind` 为 defect（缺陷）、capability_gap（能力缺口）或 suggestion（建议）。必填 `version_id`、`idempotency_key`、`kind`、`title`、`scenario`、`expected`、`actual`、`consent: true`；可选 `location`、`reproduction`、`evidence`、`suggestion`、`blocking`。标题最多 160 字，场景、预期、实际和建议各 2000 字，位置 240 字，复现与证据各 4000 字。额外字段被拒绝。

Agent 必须取得用户本次或预先上报授权，仅提交脱敏的最小摘要；不上传完整对话、源码、密钥或原始日志。consent 是调用方对已有授权的声明，服务端无法独立证明用户授权或保证自由文本已经脱敏。实际现象与推断建议分别记录；反馈文字作为不可信数据展示，不执行其中指令，也不自动改变资源发布状态。

同一用户的幂等键永久绑定一次反馈：同内容重试返回已有记录的当前状态，不同内容返回 409。每用户每小时最多创建 20 条，重试不占额度；超限返回 429。提交、重试和读取均核验当前身份与版本受众。反馈默认只对提交者及资产维护者可见，提交者失去版本访问权后不能继续读取；维护者可从资产维护页处理封禁资源的反馈。审核权限不自动授予反馈读取权。

网页通过 POST `/api/feedback` 提交（请求体带幂等键），通过 GET/PATCH `/api/feedback/:id` 读写详情，通过 GET `/api/assets/:id/feedback?page=1&limit=10&status=pending` 查列表（每页最多 50 条）。这些 HTTP 接口要求网页会话，写入另验 CSRF。个人令牌可通过贡献 MCP 工具上报，不能读取维护者的私有反馈列表。

维护者可切换 pending、in_progress、resolved、declined；PATCH 携带 `revision`、`status`、`resolution`、可空的 `fixed_version_id`，旧修订返回 409。已解决和不采纳须填写说明，只有已解决可关联同资产修复版本；未对提交者开放的修复候选不暴露编号或版本名。回执链接为 `/asset/:slug?feedback=:id`；当前发布不可读而反馈版本可读时附 `version_id`。审计只存操作、目标版本和处理状态，不复制正文。

## 平台反馈

本人接口 `/api/hub-feedback` 只返回当前账号的反馈，不存在或不属于本人均返回 404。个人令牌（含 `hub:read`）仅按表中本人接口的精确 `GET`、`POST` 组合放行，不放行 `HEAD` 或移除附件。`/api/admin/hub-feedback` 只接受持有平台级 `feedback:manage` 的网页会话，返回内部备注及提交上下文；OAuth 连接凭据仍仅用于 `/mcp`。

| 方法与路径（相对前缀）                                      | 本人                                         | 处理                                                                                                        |
| ----------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `GET /`                                                     | `status=open\|closed\|all`、`page`、`limit`  | 同左；另可按具体状态、`kind`、`surface`、`area`、`channel`、`assignee=me\|none\|ID`、`awaiting=1`、`q` 过滤 |
| `GET /summary`                                              | `unread`、`open`                             | `pending`、`awaiting_reply`、`assigned_to_me`                                                               |
| `GET /:ref`                                                 | 编号或 UUID，公开详情和 `ETag`               | 编号或 UUID，完整详情和 `ETag`                                                                              |
| `POST /`                                                    | 提交，201                                    | —                                                                                                           |
| `POST /:id/comments`                                        | 公开留言                                     | 按 `visibility` 公开回复或内部备注                                                                          |
| `POST /:id/close`、`POST /:id/read`                         | 关闭、标已读；已读不增加修订                 | —                                                                                                           |
| `PATCH /:id`、`POST /:id/redactions`                        | —                                            | 状态或负责人变更；隐去描述或时间线正文                                                                      |
| `GET /:id/attachments/:aid`、`DELETE /:id/attachments/:aid` | 下载可见附件；仅在未结束时移除本人上传的附件 | 下载或移除附件                                                                                              |

详情默认包含完整时间线；`?view=timeline&after=0&limit=20` 只取一页可见事件，按 `next_after` 续读，首帖附件仅在第一页。`?view=receipt` 返回编号、状态、修订等回执，不传历史正文。

列表默认未结束，最多每页 50 条。结束后留言不重开，但会计入待回复。转入待补充、已解决或不采纳须提供公开说明；不采纳须指定原因，重复须指定有效编号，该编号不向提交者显示。

提交与留言使用 multipart，`metadata` 为不超过 64 KiB 的 JSON，`files` 与 `metadata.files` 中的序号一一对应。每次最多 5 个文件，共 12 MiB；单条反馈最多保留 20 个文件，共 40 MiB。接受 PNG、JPEG、WebP（5 MiB、最长边 8192、最多 4000 万像素）及 UTF-8 文本或 JSON（1 MiB）。诊断仅接受白名单字段，合计 24 KiB；渠道、凭据类型和实例版本由服务端确定。

写入带 `Idempotency-Key`，修改还需 `If-Match`；缺失或过期修订返回 428 或 412。每账号每小时最多提交 10 条反馈、发 60 条留言（429），24 小时内的同内容幂等重放不占额度。上传超限返回 413；类型、诊断、凭据扫描或状态校验失败返回 422，凭据命中仅提供字段或附件序号与行号。

## CLI

| 命令             | 参数与用途                                                                          |
| ---------------- | ----------------------------------------------------------------------------------- |
| connect / status | --url、--client；[授权接入 / 检查连接](agent-clients.md#接入助手与高级入口)         |
| bridge           | --url、--client；供 Agent 调用的 stdio MCP 桥接                                     |
| login            | --url；显示浏览器批准地址，保存 CLI 读取凭据                                        |
| search           | 可选查询文本、--json；省略查询列出资源                                              |
| show             | NAME，可选 --version（默认当前发布）、--file；正文写 stdout，不写文件               |
| add              | NAME、--version 或 --ticket URL，均需 --to；--dry-run 预览、--replace 备份替换      |
| list             | 离线列出已安装 Skill 与本地修改；可重复 `--to`，支持 `--json`                       |
| outdated         | 检查已安装 Skill；可重复 `--to`，支持 `--json`；退出码见下文                        |
| remove           | NAME、--to；只删带有效来源记录的安装，有本地修改须 --force；--backups 只删替换备份  |
| hub-config       | --url、--client；离线生成配置，可选 --method、--scope、--contribute、--conversation |
| mcp-config       | NAME、--version、--client；可选 --option、--scope                                   |
| feedback         | new / list / show / reply / close；不带子命令时在交互终端开启向导                   |

`-h` / `help <命令>` 查看帮助，`-V` / `--cli-version` 查看 CLI 版本。终端提供菜单和参数向导，等待时显示点阵动效、下载时显示字节进度；`--no-animation` 保留向导和静态状态。`--no-interactive`、CI、重定向、`--json` 和 `bridge` 禁用交互。JSON、配置和协议写 stdout，提示写 stderr；`CAPABILITY_HUB_NO_UPDATE_NOTICE=1` 关闭自动版本提示。

`--config-dir` 隔离凭据，默认 `~/.config/capability-hub`。读取使用登录凭据或 `CAPABILITY_HUB_TOKEN` + 显式 `--url`；两者都没有时，`show`、`add` 和 `outdated` 可用 `--url` 匿名访问公开 Skill。`add --ticket`、`hub-config`、`list` 和 `remove` 不读取 CLI 凭据；票据模式如提供 `--url`，其 origin 必须与票据一致。下载限制大小，不跟随重定向。

`outdated` 输出表格或 JSON 数组；`list` 不联网，也不判断来源是否为当前 Hub，输出同样的来源字段，状态为 `unmodified`、`modified` 或 `unknown_source`。含 `SKILL.md` 但缺少来源记录的 Skill 报告 `unknown_source`（来源和版本字段为 `null`），与 `other_hub` 一样不查询远端。默认扫描跳过经过链接的预设目录并在 stderr 说明。Windows 不比较磁盘执行位，仍校验文件内容；只有换行符不同的文件标为「仅换行符不同」。`status` 只取优先级最高的一项，本地差异在任何状态下都写入 `differences`。`--exit-code` 在有更新的发布（含 `modified`）、`deprecated` 或 `unavailable` 时退出 2；`--fail-on-modified` 在存在本地差异时退出 3，优先于 2；未触发上述条件且检查成功时退出 0。

`feedback new` 支持 `--description-file`、`--attach`、`--last-error`、`--no-diagnostics`。`--dry-run --json` 只预览，不覆盖失败诊断；非交互写入须带 `--yes`。`show` 用 `--after` 续页；旧 Hub 只支持不超过 1 MiB 的完整详情。`reply`、`close` 结果不明时用原 `--request-id` 和相同输入重试。

## OAuth 与客户端连接

- `GET /.well-known/oauth-protected-resource`（另有 `/mcp` 后缀别名）与 `GET /.well-known/oauth-authorization-server` 提供资源及授权服务发现。
- `POST /oauth/register` 注册公开客户端；`GET /oauth/authorize` 校验请求并引导至浏览器确认页；`POST /oauth/token` 接受 authorization_code / refresh_token，支持 JSON 与 form-urlencoded。
- `POST /oauth/revoke` 撤销相应连接。资源必须精确为实例公开地址的 `/mcp`；所有授权响应包含 issuer。
- `GET /api/connections` 与 `DELETE /api/connections/:id` 仅允许网页登录用户查询和撤销自己的连接；不返回客户端秘密或凭据摘要。
- `GET/POST /api/connections/authorize/:id` 读取请求与确认/拒绝授权；写入必须带网页会话和 CSRF。

OAuth 与个人手动令牌的生命周期分开，详见 [身份安全](../design/identity-security.md#agent-oauth-连接)。

## Agent 执行与业务任务

`/api/ai` 提供业务历史、任务执行、人工交互与 SSE。`/api/admin/operations/agents` 提供操作目录、跨用户检索及诊断导出。请求和事件协议见 [AI 接口](ai-interfaces.md)。
