/**
 * message.mjs —— 消息只读 / 动作原语（dws-hub P1 核心切片）
 *
 * 本模块只做「纯核心」：
 *   · argv 构造（mget / recall / forward / query-send-status）；
 *   · mget 宽容解析与完整性披露（complete / messagesComplete / failedCount / failures）；
 *   · 消息存在性校验（present / absent / unknown 三态，绝不把读取失败当 absent）；
 *   · 转发响应宽容提取（messageId / conversationId）。
 *
 * 不建 DB、不碰 hub/store/index、不打印、不交互；CLI 接线 / 确认 / 预览由调用方负责。
 *
 * 契约要点：
 *   · mget 默认精简（`--no-reactions --no-threads`），只有显式 withReactions / withThreads 才不传对应 --no-*；
 *   · recall / forward 的 `--yes` 只出现在真执行 argv 里（预览由 CLI 决定不 spawn）；
 *   · 缺失完整性字段如实返回 null，**绝不假装 complete=true**；
 *   · 空 msgIds：mgetMessagesDetailed 直接返回空结果且不 spawn；
 *   · dws 失败按 classifyDwsFailure 映射：3 业务失败 / 4 鉴权 / 5 未预期（spawn/超时/非 JSON）。
 */
import { dwsJson } from './dws.mjs';
import { classifyDwsFailure } from './resource.mjs';

/** mget 单次上限（dws 契约：--msg-ids 去重后必须 1-50 条；超限由调用方分批/校验）。 */
export const MAX_MGET_IDS = 50;

const DEFAULT_TIMEOUT_MS = 90_000;

/* ══ 输入归一 ══════════════════════════════════════════════════════════════ */

/**
 * 归一消息 ID 列表：接受 string | string[]（元素内可含逗号），
 * trim、丢弃空段、按首见顺序去重；**不抛错**（不校验上限，调用方按 MAX_MGET_IDS 处理）。
 *
 * @param {string|string[]|null|undefined} input
 * @returns {string[]}
 */
export function normalizeMessageIds(input) {
  const out = [];
  const seen = new Set();
  const pushOne = (piece) => {
    if (piece === undefined || piece === null) return;
    const s = String(piece).trim();
    if (s === '') return;
    if (seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  const handle = (item) => {
    if (item === undefined || item === null) return;
    if (Array.isArray(item)) {
      for (const sub of item) handle(sub);
      return;
    }
    const s = String(item);
    for (const part of s.split(',')) pushOne(part);
  };
  if (Array.isArray(input)) {
    for (const item of input) handle(item);
  } else if (input !== undefined && input !== null) {
    handle(input);
  }
  return out;
}

/* ══ mget ══════════════════════════════════════════════════════════════════ */

/**
 * 构造 `chat +messages-mget` argv（默认精简：带 --no-reactions --no-threads）。
 * 显式 withReactions / withThreads 时才去掉对应的 --no-*（让 dws 主动补查）。
 *
 * @param {{msgIds?: string|string[], withReactions?: boolean, withThreads?: boolean}} [opts]
 * @returns {string[]}
 */
export function buildMgetArgs({ msgIds, withReactions = false, withThreads = false } = {}) {
  const ids = normalizeMessageIds(msgIds);
  return [
    'chat', '+messages-mget',
    '--msg-ids', ids.join(','),
    ...(!withReactions ? ['--no-reactions'] : []),
    ...(!withThreads ? ['--no-threads'] : []),
    '--format', 'json',
  ];
}

/** 从 payload 及其 data / result 嵌套层里取第一个非空字段值（undefined 表示都没有）。 */
function pickField(payload, key) {
  for (const src of [payload, payload?.data, payload?.result]) {
    if (src && typeof src === 'object' && !Array.isArray(src)
      && src[key] !== undefined && src[key] !== null) {
      return src[key];
    }
  }
  return undefined;
}

/** 从 payload 及其 data / result 嵌套层里取第一个数组字段；否则 []。 */
function pickArrayField(payload, key) {
  for (const src of [payload, payload?.data, payload?.result]) {
    if (src && typeof src === 'object' && Array.isArray(src[key])) return src[key];
  }
  return [];
}

/** 宽容数字：缺失/null/空串/非有限值 → null；合法数字或数字串 → number。 */
function pickNumberField(payload, key) {
  const v = pickField(payload, key);
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 取 complete / messagesComplete：缺失如实 null（不默认 true）。 */
function pickFlagField(payload, key) {
  const v = pickField(payload, key);
  return v === undefined ? null : v;
}

/** 消息对象是否携带给定 id（兼容 messageId / openMessageId / msgId；string 比较）。 */
function messageMatchesId(message, id) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  for (const key of ['messageId', 'openMessageId', 'msgId']) {
    const v = message[key];
    if (v !== undefined && v !== null && String(v) === id) return true;
  }
  return false;
}

/**
 * 在消息列表里按 id 查找（字符串比较 messageId / openMessageId / msgId）。
 *
 * @param {Array<object>|null|undefined} messages
 * @param {string|null|undefined} id
 * @returns {object|null}
 */
export function findMessageById(messages, id) {
  if (!Array.isArray(messages)) return null;
  if (id === undefined || id === null) return null;
  const wanted = String(id).trim();
  if (wanted === '') return null;
  for (const m of messages) {
    if (messageMatchesId(m, wanted)) return m;
  }
  return null;
}

/**
 * mget 响应是否**披露为不完整**（任何一项明确不完整即 true；缺失/null 不算）。
 *
 * 判据：`res.complete === false` || `res.messagesComplete === false`
 *    || `Number(res.failedCount) > 0` || `failures` 非空数组。
 * `res` 为 null / undefined / false / 非对象 → false（不误判；调用方应另行判 res.ok）。
 *
 * @param {object|null|undefined|false} res
 * @returns {boolean}
 */
export function isMgetIncomplete(res) {
  if (!res || typeof res !== 'object') return false;
  if (res.complete === false || res.messagesComplete === false) return true;
  const failed = Number(res.failedCount);
  if (Number.isFinite(failed) && failed > 0) return true;
  if (Array.isArray(res.failures) && res.failures.length > 0) return true;
  return false;
}

/**
 * 读取一批消息详情（`chat +messages-mget`，默认精简）。
 *
 * 空 msgIds：**不 spawn**，返回 `{ok:true, requested:0, requestedIds:[], messages:[], ... argv:[]}`
 * （便于 CLI 先自行校验 1-50 条，再决定是否调用）。
 *
 * 成功返回：
 *   `{ok:true, requested, requestedIds, messages, foundIds, missingMessageIds, complete,
 *     messagesComplete, failedCount, failures, notFoundMessageIds, raw, data, argv}`
 * 失败返回：
 *   `{ok:false, code, exit, message, hint?, raw, data, argv}`（classifyDwsFailure：3/4/5）。
 *
 * `missingMessageIds` = requestedIds 中不在 foundIds 的 id（按请求顺序）。
 * 完整性字段缺失如实 null（不假装 complete=true）。
 *
 * @param {{msgIds?: string|string[], withReactions?: boolean, withThreads?: boolean, bin?: string, timeoutMs?: number}} [opts]
 * @returns {Promise<object>}
 */
export async function mgetMessagesDetailed({
  msgIds, withReactions = false, withThreads = false, bin, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const requestedIds = normalizeMessageIds(msgIds);
  if (requestedIds.length === 0) {
    return {
      ok: true,
      requested: 0,
      requestedIds: [],
      messages: [],
      foundIds: [],
      missingMessageIds: [],
      complete: null,
      messagesComplete: null,
      failedCount: null,
      failures: [],
      notFoundMessageIds: [],
      raw: '',
      data: null,
      argv: [],
    };
  }

  const argv = buildMgetArgs({ msgIds: requestedIds, withReactions, withThreads });
  const r = await dwsJson(argv, { bin, timeoutMs });
  if (!r.ok) {
    const f = classifyDwsFailure(r);
    return {
      ok: false,
      code: f.code,
      exit: f.exit,
      message: f.message,
      ...(f.hint ? { hint: f.hint } : {}),
      raw: r.raw ?? '',
      data: r.data ?? null,
      argv,
    };
  }

  const payload = r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : {};
  const messages = pickArrayField(payload, 'messages');
  const complete = pickFlagField(payload, 'complete');
  const messagesComplete = pickFlagField(payload, 'messagesComplete');
  const failedCount = pickNumberField(payload, 'failedCount');
  const failures = pickArrayField(payload, 'failures');
  const notFoundRaw = pickField(payload, 'notFoundMessageIds');
  const notFoundMessageIds = Array.isArray(notFoundRaw) ? notFoundRaw : [];

  const foundIds = requestedIds.filter((id) => messages.some((m) => messageMatchesId(m, id)));
  const missingMessageIds = requestedIds.filter((id) => !foundIds.includes(id));

  return {
    ok: true,
    requested: requestedIds.length,
    requestedIds,
    messages,
    foundIds,
    missingMessageIds,
    complete,
    messagesComplete,
    failedCount,
    failures,
    notFoundMessageIds,
    raw: r.raw ?? '',
    data: payload,
    argv,
  };
}

/* ══ 消息存在性校验（present / absent / unknown） ══════════════════════════ */

/** complete 标量：优先 res.complete，其次 res.messagesComplete，都没有 → null。 */
function completeFlagOf(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.complete !== null && res.complete !== undefined) return res.complete;
  if (res.messagesComplete !== null && res.messagesComplete !== undefined) return res.messagesComplete;
  return null;
}

function includesId(list, id) {
  if (!Array.isArray(list)) return false;
  return list.some((v) => v !== undefined && v !== null && String(v) === id);
}

/**
 * 校验消息是否存在（调 mgetMessagesDetailed 单 id，默认 no-reactions/no-threads）。
 *
 * 三态（绝不把读取失败/不完整当 absent）：
 *   · present：消息命中（verified:true），detail 含 `message`（原消息对象，含 conversationId 等）
 *     与顶层 `conversationId`（供 forward 校验用）以及完整 res；
 *   · absent：未找到，且 (notFoundMessageIds 显式含该 id)
 *       或 (res.ok 且 非 incomplete 且 requestedIds 含该 id)（verified:true）；
 *   · unknown：读取失败、不完整且无显式 notFound、缺少入参（verified:false），detail 带 res/error。
 *
 * @param {{messageId?: string, bin?: string, timeoutMs?: number}} [opts]
 * @returns {Promise<{verified:boolean, state:'present'|'absent'|'unknown', complete:boolean|null, detail:object}>}
 */
export async function verifyMessagePresence({ messageId, bin, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const id = messageId === undefined || messageId === null ? '' : String(messageId).trim();
  if (id === '') {
    return {
      verified: false,
      state: 'unknown',
      complete: null,
      detail: {
        res: null,
        error: 'verifyMessagePresence：缺少 messageId',
        reason: 'missing_message_id',
      },
    };
  }

  const res = await mgetMessagesDetailed({ msgIds: [id], withReactions: false, withThreads: false, bin, timeoutMs });
  const complete = completeFlagOf(res);

  if (!res.ok) {
    return {
      verified: false,
      state: 'unknown',
      complete: null,
      detail: {
        res,
        error: res.message || 'mget 读取失败',
        code: res.code ?? null,
        exit: res.exit ?? null,
        ...(res.hint ? { hint: res.hint } : {}),
        reason: 'mget_failed',
      },
    };
  }

  const message = findMessageById(res.messages, id);
  if (message) {
    const conversationId = message.conversationId
      ?? message.openConversationId
      ?? res.data?.conversationId
      ?? null;
    return {
      verified: true,
      state: 'present',
      complete,
      detail: {
        res,
        message,
        conversationId,
        requestedIds: res.requestedIds,
        foundIds: res.foundIds,
        missingMessageIds: res.missingMessageIds,
        notFoundMessageIds: res.notFoundMessageIds,
        messagesComplete: res.messagesComplete,
        failedCount: res.failedCount,
        failures: res.failures,
      },
    };
  }

  const explicitNotFound = includesId(res.notFoundMessageIds, id);
  const incomplete = isMgetIncomplete(res);
  const confirmedByCompleteRead = !incomplete
    && res.ok === true
    && includesId(res.requestedIds, id);

  if (explicitNotFound || confirmedByCompleteRead) {
    return {
      verified: true,
      state: 'absent',
      complete,
      detail: {
        res,
        message: null,
        conversationId: null,
        notFoundMessageIds: res.notFoundMessageIds,
        missingMessageIds: res.missingMessageIds,
        requestedIds: res.requestedIds,
        foundIds: res.foundIds,
        messagesComplete: res.messagesComplete,
        failedCount: res.failedCount,
        failures: res.failures,
        explicitNotFound,
        reason: explicitNotFound ? 'not_found_reported' : 'complete_read_without_message',
      },
    };
  }

  return {
    verified: false,
    state: 'unknown',
    complete,
    detail: {
      res,
      message: null,
      notFoundMessageIds: res.notFoundMessageIds,
      missingMessageIds: res.missingMessageIds,
      requestedIds: res.requestedIds,
      foundIds: res.foundIds,
      messagesComplete: res.messagesComplete,
      failedCount: res.failedCount,
      failures: res.failures,
      reason: incomplete ? 'mget_incomplete' : 'mget_unconfirmed',
    },
  };
}

/* ══ 动作 argv 构造（recall / forward / send-status） ══════════════════════ */

/** 有值时转字符串，无值 → undefined（用于可选 flag）。 */
function strIfPresent(v) {
  if (v === undefined || v === null) return undefined;
  const s = String(v);
  return s === '' ? undefined : s;
}

/** 必填值转字符串（缺失 → 空串；参数校验由 CLI 负责）。 */
function strOf(v) {
  return v === undefined || v === null ? '' : String(v);
}

/**
 * 构造 `chat +messages-recall` argv（**含 `--yes`**；仅用于真执行 / 如实回显）。
 * 顺序：`chat +messages-recall --msg-id <id> [--conversation-id <cid>] --yes --format json`。
 *
 * @param {{msgId?: string, conversationId?: string}} [opts]
 * @returns {string[]}
 */
export function buildRecallArgs({ msgId, conversationId } = {}) {
  const cid = strIfPresent(conversationId);
  return [
    'chat', '+messages-recall',
    '--msg-id', strOf(msgId),
    ...(cid ? ['--conversation-id', cid] : []),
    '--yes',
    '--format', 'json',
  ];
}

/**
 * 构造 `chat +messages-forward` argv（**含 `--yes`**；仅用于真执行 / 如实回显）。
 * 顺序：`chat +messages-forward --src-conversation-id <src> --msg-id <id>
 *        --dest-conversation-id <dest> [--uuid <uuid>] --yes --format json`。
 *
 * @param {{msgId?: string, srcConversationId?: string, destConversationId?: string, uuid?: string}} [opts]
 * @returns {string[]}
 */
export function buildForwardArgs({ msgId, srcConversationId, destConversationId, uuid } = {}) {
  const u = strIfPresent(uuid);
  return [
    'chat', '+messages-forward',
    '--src-conversation-id', strOf(srcConversationId),
    '--msg-id', strOf(msgId),
    '--dest-conversation-id', strOf(destConversationId),
    ...(u ? ['--uuid', u] : []),
    '--yes',
    '--format', 'json',
  ];
}

/**
 * 构造 `chat +messages-query-send-status` argv（只读，**不带 --yes**）。
 *
 * @param {{openTaskId?: string}} [opts]
 * @returns {string[]}
 */
export function buildSendStatusArgs({ openTaskId } = {}) {
  return [
    'chat', '+messages-query-send-status',
    '--open-task-id', strOf(openTaskId),
    '--format', 'json',
  ];
}

/* ══ 转发响应提取 ══════════════════════════════════════════════════════════ */

const FORWARD_MESSAGE_ID_PATHS = [
  'data.messageId',
  'data.message_id',
  'data.openMessageId',
  'data.result.messageId',
  'data.result.messageRef.openMessageId',
  'data.messageRef.openMessageId',
  'messageRef.openMessageId',
  // 宽容兜底：r 本身可能就是裸 payload（无 data 包裹）
  'messageId',
  'message_id',
  'openMessageId',
  'result.messageId',
  'result.messageRef.openMessageId',
];

const FORWARD_CONVERSATION_ID_PATHS = [
  'data.result.messageRef.openConversationId',
  'data.messageRef.openConversationId',
  'data.openConversationId',
  'messageRef.openConversationId',
  'result.messageRef.openConversationId',
  'openConversationId',
];

/** 沿点路径取字符串字段；中间节点若是 JSON 字符串会尝试解析（宽容 data/raw 为字符串的情况）。 */
function readStringAtPath(root, path) {
  let cur = root;
  for (const seg of path.split('.')) {
    if (cur === undefined || cur === null) return null;
    if (typeof cur === 'string') {
      try {
        cur = JSON.parse(cur.trim());
      } catch {
        return null;
      }
    }
    if (typeof cur !== 'object') return null;
    cur = cur[seg];
  }
  if (typeof cur === 'string') {
    const t = cur.trim();
    return t === '' ? null : cur;
  }
  if (typeof cur === 'number' && Number.isFinite(cur)) return String(cur);
  return null;
}

function pickByPaths(roots, paths) {
  for (const p of paths) {
    for (const root of roots) {
      const v = readStringAtPath(root, p);
      if (v !== null) return v;
    }
  }
  return null;
}

/** 收集可读根：r 本身 + r.raw 解析出的对象（raw 可能是 JSON 串）。 */
function forwardRoots(r) {
  const roots = [];
  if (typeof r === 'string') {
    try {
      const parsed = JSON.parse(r.trim());
      if (parsed && typeof parsed === 'object') roots.push(parsed);
    } catch { /* 非 JSON → 无根 */ }
    return roots;
  }
  if (!r || typeof r !== 'object') return roots;
  roots.push(r);
  const raw = r.raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw.trim());
      if (parsed && typeof parsed === 'object' && parsed !== r) roots.push(parsed);
    } catch { /* raw 非 JSON → 忽略 */ }
  } else if (raw && typeof raw === 'object' && raw !== r) {
    roots.push(raw);
  }
  return roots;
}

/**
 * 宽容提取转发响应里的 `{ messageId, conversationId }`
 * （兼容 r.data / r.data.result / messageRef 嵌套，以及 r.raw 为 JSON 串的情况）。
 * 取不到时对应字段为 null（始终返回对象，便于调用方解构）。
 *
 * @param {object|null|undefined|string} r
 * @returns {{messageId: string|null, conversationId: string|null}}
 */
export function extractForwardedMessage(r) {
  const roots = forwardRoots(r);
  if (roots.length === 0) return { messageId: null, conversationId: null };
  return {
    messageId: pickByPaths(roots, FORWARD_MESSAGE_ID_PATHS),
    conversationId: pickByPaths(roots, FORWARD_CONVERSATION_ID_PATHS),
  };
}

/* ══ 可选辅助（CLI 预览/幂等键） ══════════════════════════════════════════ */

/**
 * 文本截断（CLI 预览用）：结果长度不超过 max（默认 200），超长时以 `…` 收尾。
 * 非正数/非有限 max → 原样返回。
 *
 * @param {string|null|undefined} text
 * @param {number} [max=200]
 * @returns {string}
 */
export function truncateText(text, max = 200) {
  const s = text === undefined || text === null ? '' : String(text);
  const n = Number(max);
  if (!Number.isFinite(n) || n <= 0) return s;
  if (s.length <= n) return s;
  if (n === 1) return '…';
  return `${s.slice(0, n - 1)}…`;
}

/**
 * 转发默认幂等键（可选辅助；含时间戳，避免「同一消息转发两次」被误判 repeated）。
 * CLI 也可用 send.mjs::defaultUuid('forward')，两者语义一致。
 *
 * @returns {string}
 */
export function defaultForwardUuid() {
  return `dws-hub-forward-${Date.now()}`;
}
