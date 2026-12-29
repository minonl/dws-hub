# Changelog

All notable changes to this project are documented here.

## [0.6.0] — 2026-12-29

**P0 + P1 能力补全：资源下载 + 群/人/成员解析 + 引用回复额外 @ + 消息按 id 读/撤回/转发/发送状态。**（0.6.0 尚未单独发布，P0 与 P1 合并在同一未发布 release 发齐。）

### Added

- **`read resource` / `read resources`**（消息资源下载）：
  - 从消息 `resourceRefs` 下载图片/视频/语音/文件（单资源 / 批量 / `--list` 只列不下载）；
  - 路径安全双保险（只允许工作目录内相对路径，拒绝对路径、`..`、控制字符、符号链接逃逸），默认不覆盖、显式 `--overwrite` 才覆盖，不传 `--yes`；下载后校验文件存在非空 + `localPath`/`sizeBytes` 一致性 + overwrite 必须观察到文件实际变化（防假成功）；批量全部鉴权失败聚合 exit 4；
  - 默认真下载（`--dry-run` 只预览）；单资源省略 `--resource-id` 时 0 个 / 多个（`E_AMBIGUOUS_RESOURCE` 列 candidates，不猜）都有明确错误码。
- **`resolve group` / `resolve user` / `read members`**（群/人/群成员只读解析）：
  - 群解析只认精确唯一（或显式 cid）且查询完整（complete）为 resolved；多命中/模糊/单候选非精确一律列 candidates + exit 1（不猜）；先 `my-groups`，0 精确（即使有 partial）也走 `chat-search` 兜底并合并去重；分页不完整时既不复报 `not_found` 也不误判 resolved（`E_GROUP_LOOKUP_INCOMPLETE`）；
  - 用户解析支持重复/逗号 `--query`（单批 ≤20）、`name/nick/flowerName/userId/工号`（工号经 `contact user get --ids` 详情补全校验）精确匹配；同名多命中 enrich 时展平真实 `orgEmployeeModel`（部门/职位/工号/管理员等）后列候选；`--group` 一次性校验成员是否在群（按 openDingTalkId，不按姓名；成员不完整给出 `inGroup:null` 而非诬判）；
  - `read members` 显式查群成员（只读、不缓存、字段最小投影，保留群昵称/角色描述），`--query` 支持姓名/群昵称/openDingTalkId，命中/多命中/无命中三态明确；成员列表不完整且 0 命中返回 `E_MEMBER_LOOKUP_INCOMPLETE`（不误报不存在）；
  - 以上全部不建 hub DB、不落盘。
- **`send reply --at <openId>…`**（引用回复额外 @，可多人）：
  - 接口自动 @ 被回复人；额外 `--at` 透传 `--at-open-dingtalk-ids`（dws 自动补齐占位符，正文不要写 `<@id>`）；
  - 复用 @ 人数预算（只计显式 `--at`：≤3 正常、4–10 需 `--allow-many-at`、>10 仍禁止）；`--direct` / `--as bot` 与 `--at` 冲突拒绝（exit 2）；
  - 真发后按本次 `messageId` 读回校验（`chat message list-by-ids`）：含字面量 `<@…>` → `E_LITERAL_MENTION` exit 1 并保留 `messageId` 供 `edit` 纠正；幂等命中跳过验证；未定位不谎称已验证。
- **`read message`**（按 id 读消息，只读）：
  - `--message-id` 可重复/逗号（别 `--msg-id`），1–50 条上限（超限 exit 2 不静默截断）；默认跳过 reactions/threads（`--with-reactions` / `--with-threads` 显式补查）；输出保留原始消息字段（resourceRefs/quotedMessage 等）与完整性字段；
  - 不完整读返回 `E_READ_INCOMPLETE`（exit 1，绝不伪装不存在）；0 命中 `E_MESSAGE_NOT_FOUND`（exit 1）；部分命中 `partial:true` 但 exit 0；不建 DB。
- **`recall`**（撤回消息，默认预览 + `--yes` 才执行）：
  - 无 `--yes` 只做只读预检并输出 preview（messageId/sender/text 截断/createTime）与真实执行 argv，`dryRun:true, executed:false`，exit 0；`--dry-run` 与 `--yes` 同时给以 dry-run 优先且零 recall 调用；
  - 预检强制核对目标消息（可省略 `--conversation-id` 由消息解析；显式 cid 形态校验；cid 与消息不符 `E_CONVERSATION_MISMATCH`）；预检未找到/incomplete 不撤回；
  - 真执行透传 `--yes`；成功后按 `verifyMessagePresence` 读回（absent 才 verified；present/unknown exit 0 + 警告，不谎称已验证、不触发重复撤回）；提示 edit 优先、只用于确需收回的消息。
- **`forward`**（转发消息到另一会话，默认真转发）：
  - `--message-id` + `--from-conversation-id` + `--to-conversation-id`（接受 `--msg-id/--src-conversation-id/--dest-conversation-id` 别名；必须 `cid…` 形态，不解析群名/人名）；
  - `--dry-run` 完全零 spawn；默认自动幂等键 `dws-hub-forward-<ts>`（支持 `--uuid`）；幂等命中不读回；
  - 成功后校验响应/读回的会话是否为目标会话（不符 `E_FORWARD_DEST_MISMATCH` exit 1）；无 messageId 或读回未定位显式 `verified:false` 不谎称已验证；不把源正文抄进输出（避免二次泄漏）。
- **`send status --open-task-id <id>`**（发送回执查询，只读）：
  - 透传 `+messages-query-send-status` 并投影 `messageRef/messageId/conversationId/sendStatus/result/nextActions`（不造 delivered/success 布尔，状态值以 dws 原样为准）；查询成功即使投递状态失败也 exit 0；不接受 `--dry-run`/`--yes`。
- 新增 `src/dws/resource*.mjs`、`src/dws/resolve*.mjs`、`src/dws/message*.mjs` 与对应单测（fake dws，合成 ID）。

### Changed

- 更新 `src/dws/send.mjs` 顶部实测矩阵：保留 2026-10-19 旧结论并标注过时，补充 2026-12-25 / dws v1.0.69 实测（`+messages-reply --at-open-dingtalk-ids` 自动补齐占位符）。
- 更新 `skills/dws-hub/SKILL.md` / `guide` / `README` / `docs/design.md` / `--help`：新增命令、reply --at 口径与「resolve 不猜」说明；`contact search` 仍一次一人，群成员校验改由显式 `resolve user --group` / `read members` 承担（只读不缓存）。

## [0.5.0] — 2026-12-09

**消息写法案例库：`guide style`（可合并个人风格）。**

### Added

- `dws-hub guide style`：8 条可直接抄的通用案例（状态回执 / 发布完成 / 找 review / 我评完了 /
  对外回执 / 技术回答 / 请对方决策 / 长内容分块）+ 2 条反例。案例全部脱敏
  （同事A、`!123`、`group/repo`、`git.example.com`），不含任何公司/部门/真实链接，`check:generic` 可过。
- 个性化合并：个人语气/称呼/版式放 `<数据根>/style.md`（或 `DWS_HUB_STYLE` 指向任意文件），
  `guide style` 把个人层接在通用案例之后，冲突时以个人层为准；`--json` 回显 `personal.loaded/path/bytes`。
- 边界：这些是**案例不是闸门**——`send` 不加字数/行宽限制，避免把「写得清楚」变成数格子。

## [0.4.0] — 2026-12-04

**多 @ 硬闸 + guide 判据重写（3 人 grill 后的 REVISE 取舍，1/3 项）。**

### Added

- `send group` / `send chat` 的 **@ 人数硬闸**：
  - ≤3 人正常；
  - 4~10 人默认拒绝（`E_MENTION_BUDGET`），需 `--allow-many-at` 显式放行，信封回显 `manyAtOverride`；
  - >10 人永久拒绝（`E_TOO_MANY_MENTIONS`），批量通知走 DING。
  事故形态是「一条消息 15 个 `--at`」，所以闸放在发送入口，不再只靠文档。

### Changed

- `guide` 判据改为**先意图、后人数**：必须确保本人收到 → DING（1/15 人一样）；公开可见 → 群消息；
  可稍后 → 待办。人数只决定「能不能 @」。
- 修 `guide at` 的嵌套占位符 bug（`<@<openId>>` → `<@openId>`）。
- `guide` 新增漂移守卫测试：禁止嵌套占位符、禁止旧的 `1~3 人` / `≥3 人` 矛盾表述。

### Added（2/4 项）

- **批量 DING**：`ding send --to-list <openId,…>`：
  - **默认只预览**“将 DING N 人”，`--send` 才真发；
  - 逐人独立幂等键 `<uuid>:<openId>`，重试不会让同一人收两条；
  - 逐人写 `ding-log`；失败不回滚已成功的人，逐条返回；
  - 超过 `--max`（默认 50，上限 100）拒绝。
- **`contact search --query <姓名或工号>`**：返回 `name / userId / openDingTalkId`，
  一次查一人、只用于核对用户点名的对象（不提供枚举群成员的能力）。

### Added（交付门禁）

- `doctor` 新增 `skill-copy` 检查：已安装的 `~/.agents/skills/dws-hub/SKILL.md` 若不包含
  `dws-hub guide` / `E_MENTION_BUDGET`，判为副本过期并给出同步命令。
  事故背景：规则与 guide 已合并，但 agent 运行时读的是安装副本，旧副本等于没改。

## [0.3.1] — 2026-12-04

**修复直发 DING 的两个验收缺陷（3 agent 实测发现）。**

### Fixed

- **`ding send` 补 `--yes`**：`dws ding +send-personal` 在非交互环境（agent/CI）要求显式 `--yes`，
  缺它会等确认到 60s 超时（`E_INTERNAL: dws 调用超时`），实际未投递；此前看起来像「接口卡死」。
  成本闸仍由 CLI 的 `--allow-cost` 负责，`--yes` 只跳过 dws 的二次确认。
- **`ding send` 写入 `hub_ding_log`**：此前只有 `notify` 阶梯落台账，直发 DING 成功/失败都查不到
  （`ding-log` 永远「无记录」）。现与 notify 同口径：只在真发时写、写失败不影响发送。

### Verified

- 3 agent 实测：guide 契约 11/11 PASS；群发 dry-run / 占位符配对校验 PASS；
  修复后真实 DING 成功（返回 `openDingId`），并可在 `ding-log` 查到。

## [0.3.0] — 2026-12-04

**新增 `guide`：把 DING 与 @ 的区别写成可查询的指南。**

### Added

- `dws-hub guide [ding|at|send|notify]` —— 通道语义速查（纯静态、零副作用、支持 `--json`）：
  - 总览给出决策表：公开可见 → 群消息（默认不 @）；确保本人收到 → DING；可稍后 → 待办。
  - `guide ding` 明确「ding」是产品动作，不是 @ 人；≥3 人逐人 DING，不在群里逐个 @。
  - `guide at` 限定 ≤3 人且需公开可见，并说明 `<@openId>` 占位符 + `--at` 必须成对。
  - `guide send` 说明 `--ai-tag=false` 不等于角标消失（回读仍可能是 `messageAiSendFlag: DWS`）。
- `skills/dws-hub/SKILL.md` 新增「1.5 Channel choice: DING vs @」，README 命令表补 `guide`。

### 由来

2026-12-04：用户说「ding 值班名单里所有人」，agent 理解成「在群里逐个 @」，
15 人被逐个点名、群里其他同事被动收 15 次提醒。根因是通道语义没有显式写下来。

## [0.2.3] — 2026-12-01

**Emoji 默认真发（与 CLI 口径对齐）。**

### Fixed

- `addEmoji` / `removeEmoji` 不再看 `DWS_HUB_ENABLE`：表情是命令式动作，与 `send` / `ding` / `edit`
  一致——**默认真发，只认显式 `dryRun`**。此前 CLI 真发、模块 API 静默 dry-run（灰度服务
  「收到」贴不上，就是这个双口径 + 错误 id 空间叠加）。`forceReal` 仅保留兼容（已是默认语义）。
- `notify` 仍在两处 emoji 调用里显式传 `dryRun: !isReal()`：notify 自身 dry-run 默认时，
  不得在群里贴表情（行为不变）。

## [0.2.2] — 2026-12-01

**Emoji 单聊解析 + CLI 入口。** 修复「单聊里贴表情静默失败」的一类 id 空间错配。

### Added

- `dws-hub emoji add|remove --conversation-id <cid|单聊 openDingTalkId> --msg-id <openMsgId> [--emoji 收到] [--send]`
  —— CLI 入口（缺省 dry-run，`--send` 才真贴），与 `notify` 同口径。
- `query.conversationInfoByPeer()` / `emoji.resolveConversation()`：非 `cid…` 形态的会话标识
  **自动解析**成 `openConversationId`（`chat +conversation-info --open-dingtalk-id`）。

### Fixed

- 数字 `userId` 不再冒充 `openDingTalkId` 去查会话：直接给出可执行提示（单聊请传对端 openDingTalkId）。
- 单聊事件里的 `conversationId` 实为**对端 openDingTalkId**，直接传给 `+messages-add-emoji`
  会报业务错误「会话标识解析结果为空」（调用方看起来像随机失败，实测 2026-12-01 灰度服务
  「收到」表情贴不上）。现在 `addEmoji`/`removeEmoji` 在真发前自动解析。

## [0.2.0] — 2026-11-27

**Service reliability.** Consolidates the 0.1.7–0.1.11 patch series (those versions were published
during the audit and are now superseded).

### Fixed

- **Cross-root single instance**: the lock lives at a fixed `~/.dws-hub/run/dws-hub.lock`
  (override: `DWS_HUB_LOCK`), independent of `DWS_HUB_HOME`. Two installs with different data roots
  previously held two different locks and could run side by side.
- `listen` takes the same lock (the supervised child is exempted via `DWS_HUB_SKIP_LOCK=1`) and exits
  `3` with the owner pid instead of duplicating subscriptions.
- **Runtime Bun launcher**: the launchd plist / systemd unit starts `<root>/bin/dws-hub-service`,
  which resolves `bun` at run time (`DWS_HUB_BUN` → `PATH` → common locations). No versioned Bun
  path is baked in, so Homebrew/fnm/nvm upgrades cannot break the service.
- `service install` waits for the old job to unload and retries `launchctl bootstrap` (bootout is
  asynchronous; a too-early bootstrap intermittently left the service unloaded).
- `service install` merges the **existing unit environment** as defaults, so re-running it from a
  shell that exports only some variables no longer drops the rest.
- `doctor` gained: `bun`, `launcher`, `running-version` (lock meta vs package), `root-consistency`
  (unit vs caller), `duplicate-registration` (any other dws-hub launchd label / systemd unit).
  Resource checks now use the **service unit's** environment as the source of truth.
- Daily log files (`logs/service-YYYY-MM-DD.log`, 14-day retention), Linux linger check on install,
  and `service uninstall` reports `possible_resurrectors`.

## [0.1.6] — 2026-11-26

### Fixed

- The generated `session-follow` wrapper now adds common bin directories to `PATH` and falls back to
  an absolute Bun path. Under launchd/systemd the previous wrapper could not find `bun`, so the
  consumer exited non-zero and events were never acknowledged.

## [0.1.5] — 2026-11-26

### Fixed

- `direct:` scopes whose id is an openDingTalkId now use `--open-dingtalk-id` (poll and event stream).
  Passing an open id to `--user` made `dws` fail with `peerUid is required`, so direct conversations
  never polled.

## [0.1.4] — 2026-11-26

### Fixed

- The supervised runner now resolves `dws` to an absolute path (explicit `DWS_BIN` → login shell
  lookup → common install locations) and prepends its directory to `PATH`. launchd/systemd start with
  a minimal `PATH`, so the service previously failed with `Executable not found in $PATH: "dws"`.
- `service install` records the resolved `DWS_BIN` in the generated unit/plist.

## [0.1.3] — 2026-11-26

### Fixed

- `service install` now passes through all `DWS_HUB_*` environment variables (database, follow
  registry, inbox command, self identity) into the generated launchd plist / systemd unit.
  Previously only home/enable/interval/stream were written, so a supervised install could not see
  an existing database or delivery command.

## [0.1.2] — 2026-11-26

### Fixed

- Republish to work around a CDN edge issue that cached a pre-replication 404 for the
  `0.1.1` tarball. Package contents are identical apart from the version.

## [0.1.1] — 2026-11-26

### Changed

- First release published from CI via **npm Trusted Publishing (OIDC)** with provenance.

## [0.1.0] — 2026-11-26

### Added

- **CLI**: `read` (auth / atme / chat / search), `send` (dm / group / reply / chat), `edit`, `emoji`,
  `ding`, `todo`, `notify`, `anchors`, `consumers`, `follow`, `listen`, `pull`, `tick`, `probe`,
  `stream-status`, `health`, `ding-log`, `scan`, `topic`, `service`, `doctor`, `consume`.
- **Hub core**: anchors, dispatch with per-consumer cursors, rate limiting, degradation/recovery ladder,
  incremental scan, topics.
- **Consumers**: `session-follow` delivers subscribed conversations to any inbox via `DWS_HUB_INBOX_CMD`
  (falls back to `logs/inbox-skipped-*.jsonl` when unset — messages are never dropped).
- **Service**: `dws-hub service install|uninstall|status` for launchd (macOS) and systemd `--user` (Linux).
- **Generic-only gate**: `bun run check:generic` (structural rules + external denylist), also runs on `npm pack`.
- **Docs**: `docs/design.md`, an agent-facing `skills/dws-hub/SKILL.md`, and `SECURITY.md`.

### Notes

- Organization-specific integrations are out of scope: consumers are external commands, so such logic
  always lives in the consuming project.
