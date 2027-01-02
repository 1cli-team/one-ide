# One IDE Server

单个 Go 进程管理 SQLite、One CLI、ACP 会话和周期提醒。默认仅监听随机回环端口，桌面端从启动管道读取连接信息。禁止记录启动管道内容。桌面进程退出后，服务通过 stdin 关闭信号结束。

正式版传入 `--desktop`，使用 `~/.one-ide/one-ide.db`。开发版另传 `--dev`，使用 `~/.one-ide-test/one-ide.db`。Windows 试用版传入 `--desktop --preview`，使用 `~/.one-ide-preview/one-ide.db`。独立服务默认使用开发库，可通过 `ONE_IDE_HOME` 指定数据目录。桌面模式会忽略该变量。

`one run smoke` 默认在临时用户目录中以 `--desktop --dev` 启动服务，确认数据库位于该目录下的 `.one-ide-test/`。GitHub 托管的 Windows 安装验收在临时用户目录中用试用版服务完成配对，再同时打开正式版与试用版，核对正式版仍未配对，试用版能看到原设备。退出时关闭标准输入，等待服务正常结束后再清理临时文件。

目标分为 `active`（活跃）、`resting`（已暂停）和 `archived`（已归档）。只保存的新目标处于暂停状态。手动执行或发送评论会激活目标。已配置提醒的活跃目标在每轮结束后重新计时。暂停与归档会停止执行和提醒，取消归档后回到暂停状态。

服务端在发送 ACP Prompt 前事务性地分配轮号并写入 `turns`。`turn_events` 保存 Agent 追加的关键记录，`turn_steps` 保存按序号排列的执行步骤。桌面和已配对手机通过 `GET /turns/trace?turn=<id>` 查询当前轮次，也可用 `GET /turns/trace?goal=<id>` 查询整个目标。两个参数只能选一个。

首次启动时创建 SQLite 版本 11 数据库。打开版本 10 时，服务先用 `VACUUM INTO` 在数据目录生成私有备份 `one-ide-v10-*.db`，再在同一事务内创建现状表、升级 `user_version` 并恢复运行状态。备份失败时不升级。其他非零旧版本仍拒绝打开。旧版程序无法直接打开版本 11，备份包含升级前的敏感数据，应按原库保护。重启时把上次运行中断的轮次与步骤标为中断，把未送达的评论标为失败，并为已建立会话且启用提醒的活跃目标恢复计时。

用户通过 `POST /comments` 发送评论。回复携带根评论的 `thread`，服务端从同一目标的根评论继承关联的 `turnId`。每个目标用现有会话依次处理用户评论，`delivery` 记录 queued、running、sent 或 failed。Agent 的 add_comment 直接归入当前讨论，未使用此工具时以本轮最终文字回复。Agent 回复不会触发执行。中断的评论可用 `/comments/retry` 手动发送，`/comments/resolve` 和 `/comments/reopen` 控制讨论的收起与恢复。

桌面端通过 GET /mobile 和 POST /mobile/{start,stop,invite,cancel,revoke,access} 管理独立的 TLS 1.3 监听器。仅接受本机 RFC 1918、100.64.0.0/10 或模拟器回环 IPv4 地址和 1024–65535 的端口。SQLite 的 mobile_listener 保存地址、开启状态和私有证书身份，mobile_devices 保存名称、设备标识、凭据摘要、项目目录 root 和命令权限 commands。请保护应用数据目录和备份。监听失败时不切换到其他网卡。

桌面专用的 `GET /mobile` 在 `hosts` 中列出已启用网卡的可选地址，`adapters` 按 IP 返回对应的网卡名称列表。同一 IP 只列一次，名称只用于桌面展示，不写入配对信息。

桌面启动时只恢复上次已开启的监听。运行中，`GET /mobile` 和 `POST /mobile/invite` 会核对监听地址是否仍在已启用的网卡上。确认地址已消失或监听异常退出时，服务取消邀请并重试原地址，保留证书和设备授权。读取网卡列表失败时只返回错误，保留现有监听。

已有配对时，`POST /mobile/start` 若要更换 IP 或端口，须在 `path` 提交新地址，并用 `replaceAddress` 确认上次读取的完整原地址。服务按 IP 和端口数值判断是否更换。确认缺失、原地址不符或新端口绑定失败时保留旧配对。新端口绑定成功后，服务在同一事务中更新监听身份并移除旧设备及授权。

原地址未就绪或端口绑定失败时，`GET /mobile` 返回 `running: false` 和 `retrying: true`，服务从 1 秒开始将重试间隔逐次加倍，最长间隔 30 秒。若刷新状态或生成邀请时发现缺失的地址已恢复，服务立即尝试绑定原地址。端口占用时仍按计时器重试。关闭连接会取消重试并停用自动恢复。手动开启失败、证书错误和数据库错误不会触发重试。

二维码由本地服务生成，包含地址、证书指纹和两分钟有效的一次性随机凭据。PNG 每格占 8 个像素，桌面按两倍像素密度显示，宽度随二维码格数变化。Android 和 iPhone 核对指纹后用 POST /pair 换取独立令牌。每次请求检查设备和授权。手机可访问所有已打开项目、统计和目标，包括触发 Agent 执行。设备管理、Agent 安装登录和 MCP 接口不对手机开放。

`POST /mobile/invite` 返回的 `expires` 是桌面倒计时和服务端共用的截止时间，单位为 Unix 秒。到达该秒时，`GET /mobile` 返回 `inviting: false`，`POST /pair` 拒绝原码并返回 401。服务还用单调时钟限制两分钟有效期。到期不关闭监听，也不改变已有设备的权限。

安卓向 `POST /pair` 提交 `confirm: true` 时，服务消耗一次性码并返回 202、令牌和编号。此时 `GET /mobile` 显示 `inviting: false` 和 `confirming: true`，内存中仅保留一份待确认记录，工作区请求仍返回 401。手机收到回复后携带该 Bearer 令牌调用 `POST /pair/confirm`，服务登记设备并返回 204。换码、取消、关闭监听和原码到期均清除待确认记录，迟到的确认返回 401。

仅在等待手机确认期间自然到期时，桌面 `GET /mobile` 才返回 `confirmationExpired: true`。此状态保留到重新发码、取消或关闭监听，服务不保留过期回执。

省略 `confirm` 的客户端仍通过一次请求完成配对。旧版桌面返回 200 时，安卓直接沿用其结果。确认回复丢失时设备可能已登记，手机提示按编号核对，避免重复提交。

自签名证书使用非空的签发者名称，主机校验使用所选 IP 的 SAN。旧版缺少签发者名称的证书可能被 Java 客户端拒绝。若已有设备配对，原证书在有效期内继续使用，桌面 `GET /mobile` 的 `legacyCertificate` 提示需要更新。设备列表为空时，下次开启连接会自动换发旧证书。

手机端使用 `GET /state?overview=1` 获取跨项目的目标、创建时间及状态，轮次与评论数组为空。进入具体项目或目标后，`GET /state?project=<id>` 返回该项目的完整记录、评论和执行配置。两种请求均按创建时间倒序返回目标，同秒创建的目标按写入顺序倒排。

桌面 `GET /mobile` 的设备列表、`POST /pair` 响应中的 `pairingRef` 和手机快照中的 `mobile.pairingRef` 共用配对记录 ID 的前八个字符，供用户区分同名设备。手机只收到自己的编号。安卓随连接保存编号，离线时可与桌面核对。编号不参与鉴权，连接恢复时沿用，重新配对时随新记录生成。

已配对手机请求缺少有效令牌或查不到对应设备时返回 401。暂时无法读取设备授权时返回 503，拒绝本次访问，保留配对供手机重连。已配对但无权执行指定操作时返回 403。

手机快照中的 `mobile.revision` 标识当前视图的版本。手机持有对应快照时，可在下一次请求中携带 `since=<revision>`。服务先检查设备授权，版本相同时跳过工作区查询并返回 JSON `null`，手机继续使用内存中的快照。工作区通知、配对编号变化、切换视图、权限变化或服务重启都会使原版本失效。撤销访问后即使带上旧版本也会返回 401。旧客户端省略 `since` 时仍会收到完整快照。

手机端的 `GET /attachments` 每次请求都校验设备授权，并对预览和下载返回 `Cache-Control: no-store`。服务只在附件目录内打开文件。删除目标时，已经打开的下载流可以读完，后续请求无法再打开该附件。

`POST /goals`、`POST /goals/edit` 和 `POST /comments` 接受普通 JSON 或 `multipart/form-data`。新桌面在手机快照中声明 `mobile.multipart: true`。表单的 `payload` 是 JSON，其中 `attachments` 按顺序提供文件名和 MIME 类型，每项对应一个同序的 `file` 文件部分。每次最多 6 个附件，每个不超过 20 MiB。旧版仍可把 Base64 放在 JSON 的 `attachments[].data` 中。

`uploads.go` 按流读取表单中的每个文件，直接在附件目录内暂存。文件关闭并通过校验后，服务在保存目标或评论时将它重命名为正式附件，省去系统临时目录中的整批副本。暂存文件名无法作为附件 ID 下载。旧版 JSON 在保存时解码，复用相同的大小限制和图片识别逻辑。若上传失败或授权被撤销，服务会清理本次暂存的文件，保留原有附件。

保存附件时，若系统报告磁盘空间或配额不足，服务返回 HTTP 507，提示在电脑上释放空间后重试。其他文件系统错误仍提示检查空间和目录权限，回复不包含本地路径。

`POST /goals/edit` 提供 `removeAttachments` 时，只移除其中列出的已有附件 ID。提交前按数据库中的最新清单重新计算，保留另一端刚添加的附件，合并超过 6 份则拒绝保存。旧客户端仅传 `keepAttachments` 时仍按保留清单处理，两个字段都省略时保留全部已有附件。新版编辑器移除文件时同时发送两个字段以兼容旧服务。

已配对手机提交写请求时，桌面在读取请求体前和解析完成后都通过同一入口核对设备和操作权限。传输期间撤销设备访问，提交返回 401，原有目标、评论和附件保持不变。收回命令权限后，尚在传输的启动或停止请求返回 403，不会影响已经运行的任务。

在手机协议中，项目路径、授权根目录和目标工作目录统一以 `/` 分隔。Windows 的盘符与共享路径前缀保留。手机选项目时提交相对授权根目录的路径，指定目标工作目录时提交项目内的绝对路径。服务负责按电脑系统转换分隔符、校验目录和保存执行配置。

安卓浏览、打开或新建项目时，将选址时快照中的 `mobile.root` 作为 `expectedRoot` 传入，浏览用查询参数，打开和新建用 JSON 字段。电脑先核对当前授权目录，目录已更换时返回 400 并要求重新选择。路径始终基于电脑保存的授权目录解析。旧客户端仍可省略此字段。即使没有此字段，打开或新建项目的请求在传输期间遇到授权目录变化，也会返回 400。

POST /mobile/access 按设备 id 独立更新 root 或 commands，省略的项保持原值。新增设备默认为空目录和关闭命令。手机 GET /state 返回当前设备的 mobile 权限。GET /projects/folders 和 POST /projects/{create,open} 的 path 相对 root，拒绝越界和符号链接。创建前校验模板 ID。commands 控制已打开项目的 tasks、run、stop 和 runs 接口，输出在内存中每条命令保留最后 32 KiB。这两项权限不限制 Agent 自身的工作区权限。

POST /projects/folders/create 在指定的父目录内新建一级文件夹。未传 project 时，服务端会核对手机的共享目录，读取请求期间更换授权会拒绝本次创建。传入 project 时，父目录相对于已打开的项目，独立于共享目录。两种操作都会在读取请求后重新核对设备访问权限。

工作区状态通过 GET /state 查询，GET /events 只发送变更通知。写操作使用带 Bearer 认证的 POST 请求。没有独立的任务队列或运行历史表。Agent 安装状态从应用私有目录读取。

目标暂停时，服务立即解除目标与会话的绑定，继续跟踪适配器进程直到退出。卸载或更新 Agent 前会等待该 Agent 的适配器及选项探测进程退出，超过两秒则保留原安装并提示稍后重试，避免 Windows 上删除仍在使用的文件。桌面退出时也会回收已暂停的适配器。

GET /agents/options 优先使用在线会话状态或同版本内存缓存，未命中时根据 ACP 能力调用 session/options；不支持 session/options 的 Agent（如 Antigravity）会自动探测一次 session/new 并立即关闭空会话，结果按 Agent 版本缓存在内存中，安装、卸载或重新登录时清空。Antigravity 的「完全访问」（`full-access`）通过进程参数 `--dangerously-skip-permissions` 实现，在空闲时切换该权限会自动重连原会话。goals.execution 用 JSON 保存工作目录和选项键值，空目录表示项目根目录。每轮发送前校验路径并应用 session/set_config_option，旧版模式走 session/set_mode。模型优先于依赖它的其他选项，Agent 未确认配置时停止发送并关闭提醒。

GET /projects/tree 按项目 ID 和相对路径读取一层目录。GET /projects/tasks 在 One CLI 工作区根目录执行 `one run --list -o json`。POST /projects/run 重新核对任务 ID 并用 One CLI 启动任务，POST /projects/stop 停止对应进程。GET /projects/runs 返回该项目每条命令最近一次的状态与输出尾部。命令状态和输出只在服务内存中保留。

设置页通过 `GET /usage` 读取各目标的累计统计。`goal_usage` 为每个执行过的目标保存一行汇总，开始时累计轮次，结束时累计耗时和 `ACP PromptResponse.usage.totalTokens`。查询时补入当前轮次已用的时长。`timed` 和 `reported` 分别记录有时长和 Token 数据的轮数。上下文占用量不参与统计。

安装先在临时目录解析适配器及配套 CLI，npm 将实际版本锁定在 package-lock.json。新包需要通过 CLI 版本检查和 ACP initialize 才能替换原目录。启动时为 Codex 指定 CODEX_PATH，为 Claude 指定 CLAUDE_CODE_EXECUTABLE，Antigravity 直接运行受管 CLI。CLI 缺失时不回退到系统安装。

设置页按需请求 GET /agents/status?agent=Codex，读取受管 CLI 版本和认证命令退出状态。POST /agents/login 在后台运行厂商的浏览器登录命令，POST /agents/login/cancel 可取消等待。服务不转发登录输出，也不存储账号令牌。

同一个可执行文件以 `mcp` 参数运行时提供 stdio 工具。每个 ACP 会话分配单独的临时凭据。`get_project` 和 `list_goals` 读取所属项目，`get_goal`、`list_comments` 和 `add_comment` 仅作用于绑定目标。`record_event` 为当前轮次追加一条判断、选择、行为或总结。MCP 工具不提供目标状态变更操作。操作系统文件访问由厂商 Agent 和本机权限决定。

### 目标现状

`get_goal` 的 `goal[0].okr` 与项目快照中各目标的 `okr` 共用数据结构。空目标返回 `{"keyResults":[],"summary":null}`。读取现状不受最近 20 轮记录的限制。手机总览和 `list_goals` 省略现状。手动执行、定时提醒和评论触发的轮次都在发送 ACP 提示前读取当前快照。排队评论另附用户提交时引用的原文与版本，便于 Agent 对照最新实测。轮次详情保留用户的评论或自定义提醒原文。

尚无关键结果和现状摘要时，`get_goal`、手动执行和定时提醒会附带最近一条非评论轮次的总结，即使它早于最近 20 轮。`goal[0].lastTurnSummary` 只含来源轮号 `turn` 和原文 `text`，供 Agent 复核后补充现状。没有历史总结或已写入任一现状条目时省略该字段。

有关键结果比摘要更新时，快照、`get_goal` 和 ACP 提示会带上只读的 `okr.summaryNeedsReview: true`。按轮号、同轮写入时间依次比较。两端保留上次摘要和来源，提示关键结果有更新。核对后用 `set_goal_summary` 提交当前版本和三句摘要即可恢复「当前现状」。若原文仍成立，复核只更新来源轮号和时间，保留版本和已有评论。旧版本重试不能确认新结果。无摘要或无需复核时省略此字段。

最近一次推进失败时，目标快照、`get_goal` 和 ACP 提示中的 `okr.recentFailures` 给出连续失败次数 `count` 与最近失败轮号 `turn`。该字段根据执行历史只读计算，跳过评论轮和运行中的轮次，不受最近 20 轮限制。推进成功或中断后省略，不改变实测值和提醒设置。

- `upsert_key_result(key, description, progress, status, expectedVersion, target?)` 按目标内稳定的 `key` 创建或更新一条结果。键为 1–48 个小写字母、数字、下划线或连字符，以字母或数字开头。结果和实测各限 60 字，目标值限 30 字，省略时保留，空字符串清除。状态为 `at_risk`、`in_progress` 或 `achieved`，按此顺序展示。
- `set_goal_summary(progress, decision, nextFocus, expectedVersion)` 整体刷新现状。每项为 60 字以内的单行文本，无已确认的取舍时传空字符串。
- 两者只允许当前会话在本轮内写入，返回该条记录及 `version`、来源轮号 `turn` 和毫秒时间戳 `updatedAt`。新建用版本 0，更新传原版本，相同内容重试不递增版本。冲突时先重读。所有结果已达标也不改变提醒和目标状态。
- `POST /comments` 可给根评论传 `okrTarget`，例如 `{"kind":"summary","key":"nextFocus","version":2}` 或 `{"kind":"keyResult","key":"offline","version":1}`。与轮次引用互斥。服务端按目标和版本核实引用，与评论一起保存原文。引用已更新时需重新选择。回复和重试沿用根评论的快照。

从工作区根目录运行 `one run smoke`。全仓固定的 10 条冒烟用例覆盖本地访问、工作区模板、ACP 和 MCP、定时提醒、评论转交、重启恢复、项目隔离、草稿编辑、并行目标和 Agent 卸载。冒烟不会登录厂商账号。

## 共享记忆

只有桌面可以调用 `GET /memory`、`POST /memory` 和 `POST /memory/probe`。SQLite 只保存设置、当前库目录名和凭据引用。macOS 使用钥匙串，Windows 使用 DPAPI 保护 `%APPDATA%\One IDE\keys` 下的密钥文件，Linux 使用 Secret Service（`libsecret`）保护凭据。`GET /memory` 的 `localModels` 表示是否随包提供本地模型推理组件。MemoryH 自行管理 `memoryh/store-*` 下的数据与索引。

启用后，每个目标通过带独立会话凭据的 stdio 桥访问 `/memory-mcp`。本地服务按需启动一个 MemoryH 进程，按请求顺序转发 MCP，避免并发打开同一份库。更换模型不更改目标会话。启用或停用工具时，在下一轮重新连接对应 ACP 会话。推理和迁移进程随本地服务退出。
