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

/** 从 failure 对象取可归属的消息 id（messageId ?? openMessageId ?? msgId ?? id）；无 → null。 */
function failureIdOf(failure) {
  if (!failure || typeof failure !== 'object') return null;
  const raw = failure.messageId ?? failure.openMessageId ?? failure.msgId ?? failure.id;
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  return s === '' ? null : s;
}

/**
 * 明确表示「消息不存在 / 未返回」的 failure.reason 白名单（大小写不敏感）。
 * 其他 reason（如 query_aborted / response_shape_unknown / throttled）属于读取异常，
 * **不得**当成显式缺失（否则会让 incomplete 被误判为已解释）。
 */
const EXPLICIT_MISSING_REASONS = new Set([
  'invalid_message_id',
  'not_returned',
  'not_found',
  'message_not_found',
]);

/** 取 failure.reason 的归一值（trim + 小写；缺失 → ''）。 */
function failureReasonOf(failure) {
  if (!failure || typeof failure !== 'object') return '';
  const raw = failure.reason;
  if (raw === undefined || raw === null) return '';
  return String(raw).trim().toLowerCase();
}

function toStringList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const v of list) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s === '' || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * 评估 mget 结果是否**真正不完整**（识别「显式缺失已解释」的真实 dws 形状）。
 *
 * 真实 `dws chat +messages-mget --msg-ids <valid>,<missing>` 会返回：
 *   `{complete:false, messagesComplete:false, failedCount:1,
 *     failures:[{messageId:'<missing>', reason:'invalid_message_id', ...}],
 *     notFoundMessageIds:['<missing>'], messages:[valid...]}`——
 * 这是**已解释的单/部分显式缺失**，不应被当成「读取不完整」。
 *
 * 语义：
 *   · completeKnown = res.complete / res.messagesComplete 任一为 boolean；
 *   · explicitFalse = res.complete === false || res.messagesComplete === false；
 *   · completeSignalTrue = (任一 === true) && !explicitFalse
 *       （显式 false 不能被另一项 true 掩盖：complete:false + messagesComplete:true → false）；
 *   · partial = res.partial === true；decryptFailed = decryptFailedCount>0 或 decryptFailures 非空；
 *   · missing = res.missingMessageIds（= requested − found），notFoundSet = res.notFoundMessageIds；
 *   · failuresExplained = 每个 failure 都有可归属 id、该 id 在 missing 且 in notFoundSet，
 *       **且** reason 在显式缺失白名单（invalid_message_id / not_returned / not_found /
 *       message_not_found，大小写不敏感；query_aborted 等未知 reason 不算显式缺失）；
 *   · allMissingExplicit = missing>0 且全部 in notFoundSet；
 *   · explicitMissingResolved = allMissingExplicit && failuresExplained
 *       && (Number(res.failedCount) || 0) <= missing.length；
 *   · incomplete：
 *       1) !completeKnown → true（完整性字段缺失不得当完成）
 *       2) failures 未全部解释 或（failedCount>0 且 !explicitMissingResolved）→ true
 *       3) partial===true 或 decrypt 失败 → true（不能被 messagesComplete:true 掩盖）
 *       4) explicitFalse → !explicitMissingResolved（已解释的显式缺失 mixed 形状不算不完整）
 *       5) completeSignalTrue → false（即使 missing 不在 notFound，也按 complete 读确认 absent）
 *       6) explicitMissingResolved → false；否则 true
 *
 * @param {object|null|undefined} res
 * @returns {{incomplete:boolean, completeKnown:boolean, completeSignalTrue:boolean,
 *   explicitFalse:boolean, anyCompleteTrue:boolean, partial:boolean,
 *   decryptFailedCount:number, decryptFailures:Array<object>,
 *   explicitMissingResolved:boolean, allMissingExplicit:boolean, failuresExplained:boolean,
 *   failuresUnexplained:boolean, unexplainedMissingIds:string[], explicitMissingIds:string[],
 *   unexplainedFailures:Array<object>, missingIds:string[], failedCount:number}}
 */
export function assessMget(res) {
  const r = res && typeof res === 'object' && !Array.isArray(res) ? res : {};
  const completeKnown = typeof r.complete === 'boolean' || typeof r.messagesComplete === 'boolean';
  const anyCompleteTrue = r.complete === true || r.messagesComplete === true;
  const explicitFalse = r.complete === false || r.messagesComplete === false;
  // 任一显式 false 都会覆盖 true（complete:false + messagesComplete:true 时不算完整信号）
  const completeSignalTrue = anyCompleteTrue && !explicitFalse;

  const partial = r.partial === true;
  const decryptFailedCount = Number(r.decryptFailedCount) || 0;
  const decryptFailures = Array.isArray(r.decryptFailures) ? r.decryptFailures : [];
  const decryptFailed = decryptFailedCount > 0 || decryptFailures.length > 0;

  const missing = toStringList(r.missingMessageIds);
  const notFoundSet = new Set(toStringList(r.notFoundMessageIds));
  const missingSet = new Set(missing);

  const explicitMissingIds = missing.filter((id) => notFoundSet.has(id));
  const unexplainedMissingIds = missing.filter((id) => !notFoundSet.has(id));
  const allMissingExplicit = missing.length > 0 && unexplainedMissingIds.length === 0;

  const failures = Array.isArray(r.failures) ? r.failures : [];
  const unexplainedFailures = [];
  for (const f of failures) {
    const fid = failureIdOf(f);
    const reason = failureReasonOf(f);
    const explained = fid !== null
      && missingSet.has(fid)
      && notFoundSet.has(fid)
      && EXPLICIT_MISSING_REASONS.has(reason);
    if (!explained) unexplainedFailures.push(f);
  }
  const failuresExplained = unexplainedFailures.length === 0;
  const failuresUnexplained = !failuresExplained;

  const failedCount = Number(r.failedCount) || 0;
  const explicitMissingResolved = allMissingExplicit
    && failuresExplained
    && failedCount <= missing.length;

  let incomplete;
  if (!completeKnown) incomplete = true;
  else if (failuresUnexplained || (failedCount > 0 && !explicitMissingResolved)) incomplete = true;
  else if (partial || decryptFailed) incomplete = true;
  else if (explicitFalse) incomplete = !explicitMissingResolved;
  else if (completeSignalTrue) incomplete = false;
  else if (explicitMissingResolved) incomplete = false;
  else incomplete = true;

  return {
    incomplete,
    completeKnown,
    completeSignalTrue,
    explicitFalse,
    anyCompleteTrue,
    partial,
    decryptFailedCount,
    decryptFailures,
    explicitMissingResolved,
    allMissingExplicit,
    failuresExplained,
    failuresUnexplained,
    unexplainedMissingIds,
    explicitMissingIds,
    unexplainedFailures,
    missingIds: missing,
    failedCount,
  };
}

/**
 * mget 响应是否**披露为不完整**（基于 assessMget：完整性字段缺失 = 不完整；
 * 已解释的显式缺失 mixed 形状 = 完整）。
 * `res` 为 null / undefined / false / 非对象 → false（不误判；调用方应另行判 res.ok）。
 *
 * @param {object|null|undefined|false} res
 * @returns {boolean}
 */
export function isMgetIncomplete(res) {
  if (!res || typeof res !== 'object') return false;
  return assessMget(res).incomplete;
}

/**
 * 读取一批消息详情（`chat +messages-mget`，默认精简）。
 *
 * 空 msgIds：**不 spawn**，返回 `{ok:true, requested:0, requestedIds:[], messages:[], ... argv:[]}`
 * （便于 CLI 先自行校验 1-50 条，再决定是否调用）。
 *
 * 成功返回：
 *   `{ok:true, requested, requestedIds, messages, foundIds, missingMessageIds, complete,
 *     messagesComplete, failedCount, failures, notFoundMessageIds, partial,
 *     decryptFailedCount, decryptFailures, raw, data, argv}`
 * 失败返回：
 *   `{ok:false, code, exit, message, hint?, raw, data, argv}`（classifyDwsFailure：3/4/5）。
 *
 * `missingMessageIds` = requestedIds 中不在 foundIds 的 id（按请求顺序）。
 * 完整性字段缺失如实 null（不假装 complete=true）；`partial` / `decryptFailedCount` /
 * `decryptFailures` 宽容取 payload/data/result 嵌套（缺省 null / null / []）。
 * 该结果可直接交给 assessMget(res) 判断是否真正不完整（识别已解释的显式缺失 mixed 形状，
 * 以及 partial / SafeChat 解密失败等明确不完整信号）。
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
      partial: null,
      decryptFailedCount: null,
      decryptFailures: [],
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
  const partial = pickFlagField(payload, 'partial');
  const decryptFailedCount = pickNumberField(payload, 'decryptFailedCount');
  const decryptFailures = pickArrayField(payload, 'decryptFailures');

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
    partial,
    decryptFailedCount,
    decryptFailures,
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
 * 三态（绝不把读取失败/完整性字段缺失当 absent）：
 *   · present：消息命中（verified:true），detail 含 `message`（原消息对象，含 conversationId 等）
 *     与顶层 `conversationId`（供 forward 校验用）以及完整 res；
 *   · absent：未找到，且 `!assessMget(res).incomplete`，且
 *       (notFoundMessageIds 显式含该 id **或** completeSignalTrue 且 requestedIds 含该 id)（verified:true）；
 *   · unknown：读取失败、完整性字段缺失/incomplete、无法确认、缺少入参（verified:false），
 *     detail 带 res/error/assess（reason 区分 mget_incomplete / mget_unconfirmed）。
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
  const assess = assessMget(res);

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
        partial: res.partial ?? null,
        assess,
      },
    };
  }

  const explicitNotFound = includesId(res.notFoundMessageIds, id);
  const confirmedByCompleteRead = assess.completeSignalTrue && includesId(res.requestedIds, id);
  const absentConfirmed = !assess.incomplete && (explicitNotFound || confirmedByCompleteRead);

  if (absentConfirmed) {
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
        partial: res.partial ?? null,
        assess,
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
      explicitNotFound,
      partial: res.partial ?? null,
      assess,
      reason: assess.incomplete ? 'mget_incomplete' : 'mget_unconfirmed',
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
  // data 包裹（含 result / messageRef 嵌套；result 可为数组，由 readAtPath 兼容）
  'data.messageId',
  'data.message_id',
  'data.openMessageId',
  'data.result.messageId',
  'data.result.openMessageId',
  'data.result.message_id',
  'data.result.open_message_id',
  'data.result.messageRef.openMessageId',
  'data.result.messageRef.messageId',
  'data.messageRef.openMessageId',
  'data.messageRef.messageId',
  // 顶层 envelope（无 data 包裹）：{success:true, result:{openMessageId,...}} / result:[...]
  'result.messageId',
  'result.message_id',
  'result.openMessageId',
  'result.open_message_id',
  'result.messageRef.openMessageId',
  'result.messageRef.messageId',
  // 裸 payload / r.messageRef
  'messageRef.openMessageId',
  'messageRef.messageId',
  'messageId',
  'message_id',
  'openMessageId',
  'open_message_id',
  'msgId',
];

const FORWARD_CONVERSATION_ID_PATHS = [
  'data.result.messageRef.openConversationId',
  'data.result.messageRef.conversationId',
  'data.result.openConversationId',
  'data.result.conversationId',
  'data.result.open_conversation_id',
  'data.result.conversation_id',
  'data.messageRef.openConversationId',
  'data.messageRef.conversationId',
  'data.openConversationId',
  'data.conversationId',
  'data.open_conversation_id',
  'data.conversation_id',
  'result.messageRef.openConversationId',
  'result.messageRef.conversationId',
  'result.openConversationId',
  'result.conversationId',
  'result.open_conversation_id',
  'result.conversation_id',
  'messageRef.openConversationId',
  'messageRef.conversationId',
  'openConversationId',
  'conversationId',
  'open_conversation_id',
  'conversation_id',
];

/** 递归兜底搜索的键优先级（路径都没命中时，找第一个含这些键的对象）。 */
const FORWARD_FALLBACK_MESSAGE_KEYS = ['openMessageId', 'messageId', 'message_id', 'open_message_id', 'msgId'];
const FORWARD_FALLBACK_CONVERSATION_KEYS = ['openConversationId', 'conversationId', 'open_conversation_id', 'conversation_id'];

function scalarToString(v) {
  if (typeof v === 'string') {
    const t = v.trim();
    return t === '' ? null : v;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

/**
 * 沿点路径取字符串字段；中间节点若是 JSON 字符串会尝试解析（宽容 data/raw 为字符串的情况）；
 * 遇到数组会遍历元素（取第一个命中）——兼容 `result: [{openMessageId,...}]`。
 */
function readAtPath(node, segs, depth = 0) {
  if (depth > 12 || node === undefined || node === null) return null;
  if (typeof node === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(node.trim());
    } catch {
      return null;
    }
    return readAtPath(parsed, segs, depth + 1);
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const v = readAtPath(item, segs, depth + 1);
      if (v !== null) return v;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  if (segs.length === 0) return scalarToString(node);
  const [head, ...rest] = segs;
  const next = node[head];
  if (rest.length === 0) {
    if (Array.isArray(next)) {
      for (const item of next) {
        const v = readAtPath(item, [], depth + 1);
        if (v !== null) return v;
      }
      return null;
    }
    return scalarToString(next);
  }
  return readAtPath(next, rest, depth + 1);
}

function readStringAtPath(root, path) {
  return readAtPath(root, path.split('.'));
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

/** 深度优先找第一个给定 key 的非空字符串值（数组/嵌套对象都遍历；防止循环引用）。 */
function findKeyDeep(node, key, seen, depth = 0) {
  if (depth > 12 || node === undefined || node === null) return null;
  if (typeof node === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(node.trim());
    } catch {
      return null;
    }
    return findKeyDeep(parsed, key, seen, depth + 1);
  }
  if (typeof node !== 'object') return null;
  if (seen.has(node)) return null;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) {
      const v = findKeyDeep(item, key, seen, depth + 1);
      if (v !== null) return v;
    }
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(node, key)) {
    const s = scalarToString(node[key]);
    if (s !== null) return s;
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') {
      const r = findKeyDeep(v, key, seen, depth + 1);
      if (r !== null) return r;
    }
  }
  return null;
}

function findDeepByKeys(roots, keys) {
  for (const key of keys) {
    for (const root of roots) {
      const v = findKeyDeep(root, key, new Set(), 0);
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
 * （兼容 r.data / r.data.result / r.data.result 数组 / 顶层 result（含数组）/
 *   messageRef 嵌套，以及 r.raw 为 JSON 串的情况；路径未命中时深度优先兜底找 id 字段）。
 * 取不到时对应字段为 null（始终返回对象，便于调用方解构）。
 *
 * @param {object|null|undefined|string} r
 * @returns {{messageId: string|null, conversationId: string|null}}
 */
export function extractForwardedMessage(r) {
  const roots = forwardRoots(r);
  if (roots.length === 0) return { messageId: null, conversationId: null };
  let messageId = pickByPaths(roots, FORWARD_MESSAGE_ID_PATHS);
  if (messageId === null) messageId = findDeepByKeys(roots, FORWARD_FALLBACK_MESSAGE_KEYS);
  let conversationId = pickByPaths(roots, FORWARD_CONVERSATION_ID_PATHS);
  if (conversationId === null) conversationId = findDeepByKeys(roots, FORWARD_FALLBACK_CONVERSATION_KEYS);
  return { messageId, conversationId };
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
