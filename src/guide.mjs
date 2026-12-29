/**
 * dws-hub guide —— 面向 agent 的「通道语义」速查。
 *
 * 由来（2026-12-04）：用户说「ding 值班名单里所有人」，agent 理解成「在群里逐个 @」，
 * 结果 15 个人被逐个点名、群里其他人被动收 15 次提醒。根因不是命令用错，而是
 * **DING 与 @ 的语义没有被显式写下来**。本模块把「什么时候用哪个通道」做成可查询的指南：
 *
 *   dws-hub guide            # 总览（决策表）
 *   dws-hub guide ding       # DING 强提醒
 *   dws-hub guide at         # 群里 @
 *   dws-hub guide send       # 发送通道 / AI 角标
 *   dws-hub guide notify     # 通知阶梯与去重
 *   dws-hub guide style      # 消息写法案例（可合并个人风格）
 *
 * 文本静态，不读库、不发消息；只有 `style` 会额外只读个人风格文件（缺省无副作用）。
 * `--json` 输出 `{ topic, text, personal? }`。
 */

import { BUILTIN_STYLE } from './guide-style.mjs';

export const GUIDE_TOPICS = Object.freeze(['ding', 'at', 'send', 'notify', 'style']);

const OVERVIEW = `dws-hub guide —— 通道语义速查（给 agent 看）

一句话判据（先判意图，再判人数）：
  必须确保本人收到 → DING；需要公开可见/留痕 → 群消息；可稍后跟进 → 待办。
  人数只决定「能不能 @」，不决定通道。

决策表：
  | 场景                                 | 通道                                | 命令                                                          |
  | 必须确认本人收到（值班/故障/催办）   | DING 逐人（1 人或 15 人都一样）     | dws-hub ding send --to <openId> --type app --content "..."     |
  | 需公开可见/留痕，要点名 ≤3 人        | 群消息 + @                          | dws-hub send group --group <cid> --text "<@openId> ..." --at <openId> |
  | 需公开可见，但要触达 >3 人           | 群消息（不 @）；必要时叠加逐人 DING | dws-hub send group --group <cid> --text "..."                  |
  | 只需留痕/讨论                        | 群消息（不 @）                      | dws-hub send group --group <cid> --text "..."                  |
  | 可稍后处理、要能追踪完成             | 待办                                | dws-hub todo add --text "..." --due <ISO>                      |

硬规则：
  - 单条消息 @ 超过 3 人会被 CLI 拒绝（E_MENTION_BUDGET）；4~10 需 --allow-many-at 显式放行，>10 永久禁止。
  - 不要把一个名单逐个 <@openId> 塞进同一条群消息。
  - 用户说「ding 一下 / 发 ding / 别 @」= DING 强提醒，不是「@ 人」。

细看：dws-hub guide ding | at | send | notify | style
`;

const DING = `dws-hub guide ding —— DING（强提醒）

是什么：给指定的人发应用内强提醒，逐人触达，不依赖群、不在群里刷屏。
什么时候用：
  - 必须确保本人收到（值班通知、线上问题、今天必须响应的事）——1 人或 15 人都逐人 DING
  - 群里要触达 >3 人时，除了「群消息不 @」留痕，还要逐人 DING 才算送到
不要用：
  - 只是留个记录 / 可稍后处理 → 待办
  - 需要公开讨论 → 群消息（≤3 人可 @，>3 人不 @）

命令：
  dws-hub ding send --to <openDingTalkId> --content "正文" --type app
  # 单条：默认真发；预览加 --dry-run；幂等加 --uuid <key>
  # --type: app（默认）| sms | call（收费，需 --allow-cost）

批量（4 人及以上优先用这个，别在群里逐个 @）：
  dws-hub ding send --to-list <openId1,openId2,…> --content "正文"
  # 默认只预览「将 DING N 人」；确认后加 --send 才真发
  # 逐人独立幂等键 <uuid>:<openId>，逐人写 ding-log；超过 --max（默认 50）拒绝

取 openDingTalkId：
  dws-hub contact search --query "<姓名或工号>"
  # 一次查一人；核对姓名 + id 后再发；不枚举群成员（要批量解析/校验在群用 resolve user / read members）

语义提醒：
  「ding 一下」「发 ding」「别 @」都是 DING 强提醒；不是 @ 人，也不是发群消息。
`;

const AT = `dws-hub guide at —— @（群里点名）

适用面：≤3 人，且必须公开可见（例如「@A 这条 MR 看下」）；>3 会被 CLI 拒绝。

命令：
  dws-hub send group --group <cid> --text "<@openId> 正文" --at <openId>
  dws-hub send reply --ref-msg-id <msgId> --conversation-id <cid> --text "正文" --at <openId>
  # reply 的额外 @ 用 --at（可多人），接口自动补齐占位符；正文不要写 <@id> 或手写 @姓名

渲染条件（send group）：
  - 正文里有 <@openId> 占位符（只写一层尖括号，不要嵌套）
  - --at 传同一个 openDingTalkId

坑：
  - 单条 >3 人：E_MENTION_BUDGET；4~10 加 --allow-many-at 才放行，>10 永久禁止
  - reply 的 @ 预算只算显式 --at（自动 @ 被回复人不计）；--direct / --as bot 不允许 --at
  - 名单逐个 @（15 人）会让群里其他同事被动收 15 次提醒；批量通知改用 DING
  - 对象必须在该群；先查再发：dws-hub resolve group --query "<群名>" / resolve user --query "<姓名>" --group "<群名|cid>" / read members --group <cid> --query "<姓名>"
  - 不在群 → 群消息（不 @）+ 私聊/DING
  - 显示名可能和名单不一致（花名 / 曾用名，如 杨戴铭→刘鑫、安炜杰→炜杰）；
    发前用 userId 核对，别只看显示名
`;

const SEND = `dws-hub guide send —— 发送通道与 AI 角标

通道：
  - 群消息：dws-hub send group（可带 --at，≤3 人）
  - 单聊：dws-hub send dm --to <id> --to-kind user|open
  - 引用回复：dws-hub send reply（接口自动 @ 被回复人；要额外 @ 别人加 --at <openId>…，正文禁写 @姓名 / <@id>）
  - 资源下载：dws-hub read resource / read resources（图片/视频/文件；相对路径，默认不覆盖）
  - 按 id 读消息：dws-hub read message --message-id <msgId> [--with-reactions] [--with-threads]（只读）
  - 撤回消息：dws-hub recall --message-id <msgId> [--conversation-id <cid>]（默认预览；加 --yes 才真撤回；内容写错优先 edit）
  - 转发消息：dws-hub forward --message-id <msgId> --from-conversation-id <srcCid> --to-conversation-id <destCid>（默认真转发；--dry-run 零调用预览）
  - 查发送回执：dws-hub send status --open-task-id <id>（只读，状态以 dws 返回为准）
  - 强提醒：dws-hub ding send（见 dws-hub guide ding）

AI 角标：
  --ai-tag=false 只是「不请求角标」，不回读确认就不能对外承诺「已无 AI 标签」；
  实测消息回读仍可能出现 messageAiSendFlag: DWS。证不了就说「无法确认」。
`;

const NOTIFY = `dws-hub guide notify —— 通知阶梯与去重

档位：
  info（默认）    自聊消息，可查即可
  strong          DING(app) → 待办 → 日历 → 自聊
  critical        电话 DING → 待办 → 自聊（仅线上故障/安全事件）

约定：
  - notify 默认 dry-run；DWS_HUB_ENABLE=1 或 --send 才真发
  - 去重窗口：ding 2h / ding_call 30m / todo 6h / calendar 12h
  - 能在待办里跟进的事，不要用 DING；能用 DING 解决的事，不要用电话
`;

const GUIDES = Object.freeze({ ding: DING, at: AT, send: SEND, notify: NOTIFY, style: BUILTIN_STYLE });

/**
 * 渲染指南文本。
 * @param {string|null|undefined} topic 主题；空 / `all` 返回总览
 * @returns {string}
 */
export function renderGuide(topic) {
  if (!topic || topic === 'all') return OVERVIEW;
  const key = String(topic).trim().toLowerCase();
  const text = GUIDES[key];
  if (!text) {
    const err = new Error(`未知指南主题：${topic}；可用：${GUIDE_TOPICS.join(' | ')} | all`);
    err.code = 'E_UNKNOWN_GUIDE_TOPIC';
    throw err;
  }
  return text;
}
