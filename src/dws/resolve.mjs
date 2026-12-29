/**
 * resolve.mjs —— 群 / 群成员 / 用户 只读解析（dws-hub P0 能力，2026-12-29）
 *
 * 设计原则：
 *   · 只读：不建 hub DB、不缓存、不落盘；
 *   · 不猜：只有「规范化后精确同名且唯一」才 resolved；子串/多候选一律要求确认或报歧义；
 *   · 完整性诚实：查询不完整（complete=false / stopReason 截断）时**不得**断言 not_found；
 *     群成员列表不完整时 inGroup=null（绝不诬判 false），只给 warning/hint。
 *
 * 所有 dws 调用可注入 `bin`（供测试/多环境），复用 query/lookup 的容错解析。
 */
import { conversationInfoByGroup, groupMembers, mapDwsExit, myGroups, searchGroups } from './query.mjs';
import { getUsersByIds, searchUsers } from './lookup.mjs';

/** resolve user 单次查询批次上限（CLI 与函数内双重防御）。 */
export const MAX_USER_QUERIES = 20;

/** 候选封顶（防输出爆炸），超出时 truncated=true。 */
const MAX_CANDIDATES = 30;

/** getUsersByIds 单次批量上限（dws 侧），超出在调用层分批。 */
const MAX_IDS_BATCH = 50;

/** 参数错误（hub code 2，确定性错误）。 */
function badRequest(msg) {
  const err = new Error(msg);
  err.code = 2;
  err.retryable = false;
  throw err;
}

/** 名称规范化：只 trim + 小写（不做空格折叠/正则化，避免误匹配）。 */
export function normalizeName(s) {
  return s == null ? '' : String(s).trim().toLowerCase();
}

/** 是否像 openConversationId（以 cid 开头，大小写不敏感）。 */
export function isConversationId(s) {
  return /^cid/i.test(String(s ?? '').trim());
}

/** 群对象 → 统一投影（兼容 my-groups 的 conversationId 与 chat-search 的 openConversationId）。 */
function projectGroup(g, source, extra = {}) {
  const openConversationId = g?.openConversationId ?? g?.conversationId ?? extra.openConversationId ?? null;
  const name = g?.name ?? g?.title ?? extra.name ?? null;
  const title = g?.title ?? g?.name ?? extra.title ?? null;
  const memberCount = g?.memberCount ?? g?.memberCountTotal ?? extra.memberCount ?? null;
  const groupType = g?.groupType ?? g?.type ?? extra.groupType ?? null;
  const type = g?.type ?? g?.groupType ?? extra.type ?? groupType;
  return { openConversationId, name, title, memberCount, groupType, type, source };
}

/** 群去重键：优先 openConversationId，其次规范化 name/title。 */
function groupKey(g) {
  const cid = g?.openConversationId ?? g?.conversationId;
  if (cid) return `cid:${cid}`;
  return `n:${normalizeName(g?.name)}|${normalizeName(g?.title)}`;
}

/**
 * 群匹配：对 group.name/title 做规范化（normalizeName）后比较。
 *
 *   exact   —— 规范化后完全相等的候选（去重）
 *   partial —— 未 exact 但包含 query 子串的候选（去重，且不与 exact 重复）
 *
 * @returns {{exact:Array<object>, partial:Array<object>}}
 */
export function matchGroups(groups, query) {
  const q = normalizeName(query);
  const exact = [];
  const partial = [];
  if (!q || !Array.isArray(groups)) return { exact, partial };
  const seenExact = new Set();
  const seenPartial = new Set();
  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const names = [g.name, g.title].map(normalizeName).filter(Boolean);
    if (names.length === 0) continue;
    const isExact = names.some((n) => n === q);
    const isPartial = !isExact && names.some((n) => n.includes(q));
    if (!isExact && !isPartial) continue;
    const key = groupKey(g);
    if (isExact) {
      if (seenExact.has(key)) continue;
      seenExact.add(key);
      exact.push(g);
    } else {
      if (seenPartial.has(key) || seenExact.has(key)) continue;
      seenPartial.add(key);
      partial.push(g);
    }
  }
  const exactKeys = new Set(exact.map(groupKey));
  return { exact, partial: partial.filter((g) => !exactKeys.has(groupKey(g))) };
}

/** 候选投影 + 去重（按 openConversationId，无则 name/title）+ 封顶（30 条）。 */
function projectCandidateEntries(entries) {
  const seen = new Set();
  const all = [];
  for (const e of entries || []) {
    const p = projectGroup(e?.group, e?.source ?? null);
    const k = p.openConversationId
      ? `cid:${p.openConversationId}`
      : `n:${normalizeName(p.name)}|${normalizeName(p.title)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    all.push(p);
  }
  const truncated = all.length > MAX_CANDIDATES;
  return { candidates: all.slice(0, MAX_CANDIDATES), truncated };
}

/** 兼容旧调用：单一来源的候选投影/去重/封顶。 */
function buildCandidates(groups, source) {
  return projectCandidateEntries((groups || []).map((group) => ({ group, source })));
}

/** 候选来源汇总（单一来源回显该来源；混合来源标 my-groups+chat-search）。 */
function candidateSourceOf(candidates, fallback) {
  const sources = [...new Set((candidates || []).map((c) => c?.source).filter(Boolean))];
  if (sources.length === 0) return fallback;
  if (sources.length === 1) return sources[0];
  return 'my-groups+chat-search';
}

/**
 * 群状态 → 统一失败码 / 中文文案 / 提示（CLI 与 resolveUser 共用）。
 * @returns {{code:string, message:string, hints:string[]}}
 */
export function describeGroupFailure(r = {}) {
  const q = r.query ?? '';
  const n = Array.isArray(r.candidates) ? r.candidates.length : 0;
  switch (r.status) {
    case 'ambiguous':
      return {
        code: 'E_GROUP_AMBIGUOUS',
        message: `群「${q}」命中多个候选（${n} 个），未自动选择`,
        hints: ['提供完整精确群名，或直接使用 openConversationId（cid 开头）', '候选列表见 candidates'],
      };
    case 'needs_confirmation':
      return {
        code: 'E_GROUP_CONFIRM_REQUIRED',
        message: `群「${q}」没有精确同名群，仅找到相似候选（${n} 个），需确认`,
        hints: ['查看 candidates，确认后用完整群名或 openConversationId 再查'],
      };
    case 'not_found':
      return {
        code: 'E_GROUP_NOT_FOUND',
        message: `未找到群「${q}」（我的群与全量搜索均完整且无匹配）`,
        hints: ['核对群名；新建群同步可能有约 15 分钟延迟，可稍后重试或直接使用 openConversationId'],
      };
    default:
      return {
        code: 'E_GROUP_LOOKUP_INCOMPLETE',
        message: `群「${q}」查询结果不完整，无法断定是否存在`,
        hints: ['稍后重试；或用 openConversationId 直接查询'],
      };
  }
}

/**
 * 解析群（只读）。
 *
 * 规则：
 *   · query 以 cid 开头 → conversationInfoByGroup 直查（明确 not found → not_found；其它错误抛出）；
 *   · 否则先 myGroups：exact>1 → ambiguous；exact=1 且 myGroups complete → resolved；
 *     exact=1 但 myGroups 不完整 → unknown（不得 resolved）；
 *   · myGroups exact=0（即使有 partial 命中）→ searchGroups 兜底（覆盖 ~15min 同步盲区），
 *     合并两来源 exact/partial 候选（按 openConversationId 去重）后再判：
 *       exact 唯一且两查询均 complete → resolved（source=chat-search）；
 *       exact 多个 → ambiguous；exact 唯一但任一查询不完整 → unknown（保留候选）；
 *       无 exact：任一查询不完整 → unknown（保留合并 partial 候选，不得下 needs_confirmation/
 *       not_found 定论）；两查询均 complete 时：单 partial → needs_confirmation；
 *       多 partial → ambiguous；无候选 → not_found。
 *   · candidates 去重按 openConversationId，封顶 30 条，truncated 标记是否截断。
 *
 * @param {{query:string, bin?:string}} [opts]
 * @returns {Promise<{ok:boolean, status:'resolved'|'ambiguous'|'needs_confirmation'|'not_found'|'unknown',
 *   query:string, source:string|null, group:object|null, candidates:object[], truncated:boolean,
 *   complete:boolean, stopReason:string|null}>}
 */
export async function resolveGroup({ query, bin } = {}) {
  const q = String(query ?? '').trim();
  if (!q) badRequest('resolveGroup：缺少 query（群名关键词或 openConversationId）');
  const base = {
    ok: false,
    status: 'unknown',
    query: q,
    source: null,
    group: null,
    candidates: [],
    truncated: false,
    complete: false,
    stopReason: null,
  };

  if (isConversationId(q)) {
    try {
      const info = await conversationInfoByGroup({ group: q, bin });
      const group = projectGroup(info, 'conversation-info', { openConversationId: q });
      return { ...base, ok: true, status: 'resolved', source: 'conversation-info', group, complete: true, stopReason: null };
    } catch (e) {
      if (e && e.notFound) {
        return { ...base, status: 'not_found', source: 'conversation-info', complete: true, stopReason: null };
      }
      throw e;
    }
  }

  /* 1) 我的群列表 */
  const mg = await myGroups({ bin });
  const mgComplete = mg.complete === true;
  const mgStop = mg.stopReason ?? null;
  const m = matchGroups(mg.groups, q);

  if (m.exact.length > 1) {
    const { candidates, truncated } = buildCandidates(m.exact, 'my-groups');
    return { ...base, status: 'ambiguous', source: 'my-groups', candidates, truncated, complete: mgComplete, stopReason: mgStop };
  }
  if (m.exact.length === 1) {
    if (!mgComplete) {
      // 查询不完整时即使有唯一精确候选也不得 resolved（保留候选/完整信号待复核）
      const { candidates, truncated } = buildCandidates(m.exact, 'my-groups');
      return { ...base, status: 'unknown', source: 'my-groups', candidates, truncated, complete: false, stopReason: mgStop };
    }
    const group = projectGroup(m.exact[0], 'my-groups');
    return { ...base, ok: true, status: 'resolved', source: 'my-groups', group, complete: true, stopReason: mgStop };
  }

  /* 2) exact 0（即使 my-groups 有 partial）→ chat-search 兜底 + 合并两来源候选 */
  const sg = await searchGroups({ query: q, pageAll: true, bin });
  const sgComplete = sg.complete === true;
  const sgStop = sg.stopReason ?? null;
  const allComplete = mgComplete && sgComplete;
  const incompleteStop = !mgComplete ? (mgStop ?? sgStop) : (!sgComplete ? (sgStop ?? mgStop) : null);
  const m2 = matchGroups(sg.chats, q);

  const exactEntries = [
    ...m.exact.map((group) => ({ group, source: 'my-groups' })),
    ...m2.exact.map((group) => ({ group, source: 'chat-search' })),
  ];
  if (exactEntries.length > 0) {
    const exactMerged = projectCandidateEntries(exactEntries);
    if (exactEntries.length > 1) {
      return {
        ...base,
        status: 'ambiguous',
        source: candidateSourceOf(exactMerged.candidates, 'my-groups+chat-search'),
        candidates: exactMerged.candidates,
        truncated: exactMerged.truncated,
        complete: allComplete,
        stopReason: incompleteStop,
      };
    }
    const exact = exactEntries[0];
    if (!allComplete) {
      // 任一关键查询不完整 → 不得 resolved/not_found（保留候选 + complete/stopReason）
      const partialEntries = [
        ...m.partial.map((group) => ({ group, source: 'my-groups' })),
        ...m2.partial.map((group) => ({ group, source: 'chat-search' })),
      ];
      const merged = projectCandidateEntries([...exactEntries, ...partialEntries]);
      return {
        ...base,
        status: 'unknown',
        source: candidateSourceOf(merged.candidates, 'my-groups+chat-search'),
        candidates: merged.candidates,
        truncated: merged.truncated,
        complete: false,
        stopReason: incompleteStop,
      };
    }
    const group = projectGroup(exact.group, 'chat-search');
    return { ...base, ok: true, status: 'resolved', source: 'chat-search', group, complete: true, stopReason: sgStop };
  }

  /* 3) 无精确命中：合并两来源 partial 候选（去重后再判） */
  const partialEntries = [
    ...m.partial.map((group) => ({ group, source: 'my-groups' })),
    ...m2.partial.map((group) => ({ group, source: 'chat-search' })),
  ];
  const partialMerged = projectCandidateEntries(partialEntries);
  const partialSource = candidateSourceOf(partialMerged.candidates, 'my-groups+chat-search');
  if (!allComplete) {
    // 查询不完整且 exact=0：partial 不能当 needs_confirmation/ambiguous 定论
    // （未取页可能还有精确同名群），统一 unknown（保留合并后的候选）
    return {
      ...base,
      status: 'unknown',
      source: partialSource,
      candidates: partialMerged.candidates,
      truncated: partialMerged.truncated,
      complete: false,
      stopReason: incompleteStop,
    };
  }
  const partialTotal = partialMerged.truncated ? MAX_CANDIDATES + 1 : partialMerged.candidates.length;
  if (partialTotal === 0) {
    return { ...base, status: 'not_found', source: 'my-groups+chat-search', complete: true, stopReason: null };
  }
  if (partialTotal === 1) {
    return {
      ...base,
      status: 'needs_confirmation',
      source: partialSource,
      candidates: partialMerged.candidates,
      truncated: false,
      complete: true,
      stopReason: null,
    };
  }
  return {
    ...base,
    status: 'ambiguous',
    source: partialSource,
    candidates: partialMerged.candidates,
    truncated: partialMerged.truncated,
    complete: true,
    stopReason: null,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 用户 / 成员投影与校验
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 部门字段归一：数组（字符串/对象）或单值 → 'A / B' 字符串；无 → null。 */
function formatDepartments(v) {
  if (v == null) return null;
  const arr = Array.isArray(v) ? v : [v];
  const names = [];
  for (const d of arr) {
    if (d == null) continue;
    let s = null;
    if (typeof d === 'string') s = d;
    else if (typeof d === 'object') s = d.deptName ?? d.name ?? d.departmentName ?? d.title ?? d.deptPath ?? null;
    if (s != null && String(s).trim()) names.push(String(s).trim());
  }
  return names.length ? names.join(' / ') : null;
}

/**
 * 用户对象投影（搜索命中结果 + 可选详情合并）。
 * 只输出身份/组织相关字段，不整包 dump 原始对象。
 */
function projectUser(u, detail = null) {
  const d = detail || {};
  const deptSource = d.depts ?? u?.depts ?? d.department ?? u?.department ?? null;
  return {
    userId: u?.userId ?? u?.orgUserId ?? d.orgUserId ?? d.userId ?? null,
    orgUserId: d.orgUserId ?? u?.orgUserId ?? null,
    openDingTalkId: u?.openDingTalkId ?? u?.openDingtalkId ?? d.openDingTalkId ?? d.openDingtalkId ?? null,
    name: u?.name ?? u?.orgUserName ?? d.orgUserName ?? d.name ?? null,
    orgUserName: d.orgUserName ?? u?.orgUserName ?? null,
    flowerName: u?.flowerName ?? d.flowerName ?? null,
    nick: u?.nick ?? d.nick ?? null,
    title: u?.title ?? d.orgTitle ?? d.title ?? null,
    orgTitle: d.orgTitle ?? u?.orgTitle ?? null,
    department: formatDepartments(deptSource),
    positions: d.positions ?? u?.positions ?? null,
    jobNumber: u?.jobNumber ?? d.jobNumber ?? null,
    labels: d.labels ?? u?.labels ?? null,
    orgMasterDisplayName: d.orgMasterDisplayName ?? u?.orgMasterDisplayName ?? null,
    isAdmin: d.isAdmin ?? u?.isAdmin ?? null,
    orgName: d.orgName ?? u?.orgName ?? null,
    orgId: d.orgId ?? u?.orgId ?? null,
  };
}

/**
 * 成员对象投影（用户 / 机器人）。
 * 兼容 openDingtalkId（小写 t）与 openDingTalkId、memberEmpName 等字段；
 * 不整包 dump 原始对象。
 *
 * @param {object} u 原始成员对象
 * @param {string} [kind] 'user' | 'bot'（缺省取 u.type，否则 'user'）
 */
export function projectMember(u, kind) {
  const m = u && typeof u === 'object' ? u : {};
  const type = kind || m.type || m.memberType || 'user';
  const memberGroupNick = m.memberGroupNick ?? m.groupNick ?? null;
  const memberRoleDesc = m.memberRoleDesc ?? m.roleDesc ?? null;
  return {
    name: m.name ?? m.memberEmpName ?? m.orgUserName ?? m.nick ?? null,
    nick: m.nick ?? null,
    memberNick: m.memberNick ?? m.memberNickName ?? null,
    memberGroupNick,
    groupNick: m.groupNick ?? memberGroupNick,
    memberRoleDesc,
    roleDesc: m.roleDesc ?? memberRoleDesc,
    openDingTalkId: m.openDingTalkId ?? m.openDingtalkId ?? m.memberDingtalkId ?? null,
    userId: m.userId ?? m.orgUserId ?? m.memberUserId ?? null,
    title: m.title ?? m.orgTitle ?? m.memberTitle ?? null,
    department: formatDepartments(m.depts ?? m.department ?? m.departments ?? null),
    role: m.role ?? m.memberRole ?? null,
    type,
  };
}

/** 对象上的 openDingTalkId 候选集合（兼容大小写键）。 */
function openIdsOf(x) {
  const out = new Set();
  if (!x || typeof x !== 'object') return out;
  for (const k of [x.openDingTalkId, x.openDingtalkId, x.memberDingtalkId]) {
    if (k != null && String(k).trim() !== '') out.add(String(k).trim());
  }
  return out;
}

/** 对象上的 userId 候选集合。 */
function userIdsOf(x) {
  const out = new Set();
  if (!x || typeof x !== 'object') return out;
  for (const k of [x.userId, x.orgUserId, x.memberUserId]) {
    if (k != null && String(k).trim() !== '') out.add(String(k).trim());
  }
  return out;
}

/** 集合是否有交集（值比较大小写不敏感，键大小写已在上游兼容）。 */
function setsIntersect(a, b) {
  if (a.size === 0 || b.size === 0) return false;
  const al = new Set([...a].map((s) => s.toLowerCase()));
  for (const v of b) if (al.has(String(v).toLowerCase())) return true;
  return false;
}

/** 成员对象是否匹配用户：只按 openDingTalkId / userId，**不按姓名**。 */
function memberMatchesUser(member, user) {
  if (setsIntersect(openIdsOf(member), openIdsOf(user))) return true;
  if (setsIntersect(userIdsOf(member), userIdsOf(user))) return true;
  return false;
}

/** 群成员结果是否完整（complete && !hasMore && !partial && failedCount===0 且 failures 为空）。 */
function membersComplete(members) {
  const failuresLen = Array.isArray(members?.failures) ? members.failures.length : 0;
  const failedRaw = members?.failedCount;
  const failedCount = Number.isFinite(Number(failedRaw)) ? Number(failedRaw) : failuresLen;
  return members?.complete === true
    && members?.hasMore !== true
    && members?.partial !== true
    && failedCount === 0
    && failuresLen === 0;
}

/**
 * 校验用户是否在群成员列表中（只读）。
 *
 * 完整群成员列表：按 openDingTalkId / userId 匹配 → inGroup true/false；
 * 不完整（complete=false / hasMore / partial / failures）：inGroup=null + hint（绝不诬判 false）。
 *
 * @param {{user:object, members:object}} opts
 * @returns {{inGroup:true|false|null, complete:boolean, matched:object|null, hint:string|null}}
 */
export function checkMembership({ user, members } = {}) {
  if (!membersComplete(members)) {
    return {
      inGroup: null,
      complete: false,
      matched: null,
      hint: '群成员列表不完整（complete=false / hasMore / partial / failures），无法确认是否在群；请重试或复核',
    };
  }
  const usersList = Array.isArray(members.users) ? members.users : [];
  const hit = usersList.find((m) => memberMatchesUser(m, user));
  if (hit) return { inGroup: true, complete: true, matched: projectMember(hit, 'user'), hint: null };
  return {
    inGroup: false,
    complete: true,
    matched: null,
    hint: '不在该群（群消息 @ 不会触达）；请改用 DING/私聊，或核对目标群',
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * resolveUser
 * ═══════════════════════════════════════════════════════════════════════════ */

/** searchUsers 错误 → hub 契约码（2/3/4）。 */
async function searchUsersMapped(q, { bin }) {
  try {
    const list = await searchUsers(q, { bin });
    return Array.isArray(list) ? list : [];
  } catch (e) {
    if (e && typeof e === 'object') {
      const code = typeof e.code === 'number' ? e.code : null;
      const mapped = mapDwsExit({ code, data: e.data });
      if (mapped.code !== 0) {
        e.code = mapped.code;
        e.retryable = mapped.retryable;
      } else if (code != null) {
        e.code = 3;
      }
    }
    throw e;
  }
}

/** 搜索结果去重（仅按身份 id 去重；无 id 时不合并，避免误合并同名不同人）。 */
function dedupeUserList(users) {
  const out = [];
  const seen = new Set();
  for (const u of users || []) {
    if (!u || typeof u !== 'object') continue;
    const ids = [u.userId, u.orgUserId, u.openDingTalkId, u.openDingtalkId]
      .filter((v) => v != null && String(v).trim() !== '')
      .map(String);
    if (ids.length) {
      const key = ids.join('|');
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(u);
  }
  return out;
}

/**
 * 单命中精确判断：query 规范化后与下列身份字段任一精确相等 → resolved：
 * name / flowerName / nick / userId / orgUserId / openDingTalkId / jobNumber（不用 title）。
 * 真实 contact user search 不返回 jobNumber（需详情补齐后再判）。
 * 注：openDingTalkId 仅当上游候选含该字段时参与匹配（真实 contact search 按 openId 查可能 0 命中）。
 */
function isExactUserMatch(query, u) {
  const q = normalizeName(query);
  if (!q) return false;
  return [
    u?.name, u?.flowerName, u?.nick,
    u?.userId, u?.orgUserId,
    u?.openDingTalkId, u?.openDingtalkId,
    u?.jobNumber,
  ].some((v) => v != null && normalizeName(v) === q);
}

/** 从 getUsersByIds 结果中挑出对应用户详情（按 id 优先，唯一同名次之，单条兜底）。 */
function pickDetailForUser(details, u) {
  if (!Array.isArray(details) || details.length === 0) return null;
  const ids = [u?.userId, u?.orgUserId, u?.openDingTalkId, u?.openDingtalkId]
    .filter((v) => v != null && String(v).trim() !== '')
    .map((v) => String(v).trim());
  for (const d of details) {
    if (!d || typeof d !== 'object') continue;
    for (const k of [d.orgUserId, d.userId, d.openDingTalkId, d.openDingtalkId]) {
      if (k != null && String(k).trim() !== '' && ids.includes(String(k).trim())) return d;
    }
  }
  const nm = normalizeName(u?.name ?? u?.orgUserName ?? null);
  if (nm) {
    const sameName = details.filter((d) => normalizeName(d?.orgUserName ?? d?.name ?? d?.nick ?? null) === nm);
    if (sameName.length === 1) return sameName[0];
  }
  return details.length === 1 ? details[0] : null;
}

/** 多命中时补齐部门/职位/花名等详情（分批 ≤50），返回投影候选列表。 */
async function enrichCandidates(users, { bin }) {
  const ids = [];
  for (const u of users) {
    const id = u?.userId ?? u?.orgUserId ?? u?.openDingTalkId ?? u?.openDingtalkId ?? null;
    if (id != null && String(id).trim() !== '') {
      const s = String(id).trim();
      if (!ids.includes(s)) ids.push(s);
    }
  }
  const details = [];
  for (let i = 0; i < ids.length; i += MAX_IDS_BATCH) {
    const batch = ids.slice(i, i + MAX_IDS_BATCH);
    if (batch.length === 0) continue;
    const got = await getUsersByIds({ ids: batch, bin });
    if (Array.isArray(got)) details.push(...got);
  }
  const byId = new Map();
  const byName = new Map();
  const nameCount = new Map();
  for (const d of details) {
    if (!d || typeof d !== 'object') continue;
    for (const k of [d.orgUserId, d.userId, d.openDingTalkId, d.openDingtalkId]) {
      if (k != null && String(k).trim() !== '') {
        const key = String(k).trim();
        if (!byId.has(key)) byId.set(key, d);
      }
    }
    const nm = normalizeName(d.orgUserName ?? d.name ?? d.nick ?? null);
    if (nm) {
      if (!byName.has(nm)) byName.set(nm, d);
      nameCount.set(nm, (nameCount.get(nm) || 0) + 1);
    }
  }
  return users.map((u) => {
    let d = null;
    for (const k of [u?.userId, u?.orgUserId, u?.openDingTalkId, u?.openDingtalkId]) {
      if (k != null && String(k).trim() !== '' && byId.has(String(k).trim())) {
        d = byId.get(String(k).trim());
        break;
      }
    }
    if (!d) {
      const nm = normalizeName(u?.name ?? u?.orgUserName ?? null);
      if (nm && nameCount.get(nm) === 1) d = byName.get(nm) || null;
    }
    return projectUser(u, d);
  });
}

/** 失败汇总（取首个未 resolved 项；否则取首个不在群项）。 */
function summarizeUserFailure(results) {
  const bad = results.find((r) => r.status !== 'resolved');
  if (bad) {
    if (bad.status === 'ambiguous') {
      return {
        code: 'E_USER_AMBIGUOUS',
        message: `用户查询「${bad.query}」命中多个候选（${bad.candidates.length} 个），未自动选择`,
        hints: ['用完整姓名/工号或 userId 再查', '候选见 results[].candidates'],
      };
    }
    if (bad.status === 'needs_confirmation') {
      return {
        code: 'E_USER_CONFIRM_REQUIRED',
        message: `用户查询「${bad.query}」仅有非精确候选，需确认`,
        hints: ['确认候选后改用完整姓名/工号或 userId'],
      };
    }
    return {
      code: 'E_USER_NOT_FOUND',
      message: `未找到匹配「${bad.query}」的用户`,
      hints: ['核对姓名/工号/userId；可先 read members 查看群成员'],
    };
  }
  const notIn = results.find((r) => r.inGroup === false);
  if (notIn) {
    return {
      code: 'E_USER_NOT_IN_GROUP',
      message: `用户「${notIn.query}」不在目标群，群消息 @ 不会触达`,
      hints: [notIn.hint || '改用 DING/私聊，或核对目标群'],
    };
  }
  return { code: 'E_USER_UNRESOLVED', message: '存在未解析的查询', hints: [] };
}

/**
 * 解析用户（批量 query；可带目标群校验成员关系）。
 *
 * 规则：
 *   · 每 query 调 searchUsers：
 *       0 → not_found；
 *       1 → 与 name/flowerName/nick/userId/openDingTalkId/jobNumber 精确相等 → resolved；
 *           否则若有 userId 调 getUsersByIds 解包 orgEmployeeModel 后核对 jobNumber/orgUserName，
 *           命中 → resolved；仍不匹配 → needs_confirmation（不自动确认）；
 *       >1 → getUsersByIds 补部门/职位/花名/工号/isAdmin，全部列为 candidates，ambiguous（不自选）。
 *   · 给了 group：
 *       cid 开头 → 直接 conversation-id；否则 resolveGroup 要求 status=resolved，否则返回整体 group 错误（ok:false）；
 *       一次性拉 groupMembers({memberTypes:'user'})，resolved 用户按 openDingTalkId/userId 匹配（不按姓名）：
 *         成员完整 → inGroup true/false（false 时 hint + ok:false）；
 *         成员不完整 → inGroup=null + hint/warnings（**不诬判 false，也不因此判 ok:false**）。
 *   · ok 语义：所有 query 均 resolved 且不存在 inGroup===false → ok:true（inGroup===null 带 warnings 仍可为 true）。
 *
 * @param {{queries:string[], group?:string, bin?:string}} [opts]
 */
export async function resolveUser({ queries, group, bin } = {}) {
  const rawQueries = Array.isArray(queries) ? queries : (queries == null ? [] : [queries]);
  const list = [];
  for (const raw of rawQueries) {
    const q = String(raw ?? '').trim();
    if (q && !list.includes(q)) list.push(q);
  }
  if (list.length === 0) badRequest('resolveUser：缺少 query');
  if (list.length > MAX_USER_QUERIES) {
    badRequest(`resolveUser：单次最多 ${MAX_USER_QUERIES} 个 query（收到 ${list.length} 个）`);
  }

  const groupArg = group == null ? '' : String(group).trim();
  let groupProj = null;
  let groupResolution = null;
  let members = null;
  if (groupArg) {
    if (isConversationId(groupArg)) {
      groupProj = {
        openConversationId: groupArg,
        name: null,
        title: null,
        memberCount: null,
        groupType: null,
        type: null,
        source: 'cid',
      };
      groupResolution = {
        ok: true,
        status: 'resolved',
        query: groupArg,
        source: 'cid',
        group: groupProj,
        candidates: [],
        truncated: false,
        complete: true,
        stopReason: null,
      };
    } else {
      groupResolution = await resolveGroup({ query: groupArg, bin });
      if (groupResolution.status !== 'resolved') {
        const desc = describeGroupFailure(groupResolution);
        return {
          ok: false,
          command: 'resolve.user',
          status: 'group_not_resolved',
          groupStatus: groupResolution.status,
          queries: list,
          group: null,
          groupResolution,
          results: [],
          count: 0,
          resolved: 0,
          ambiguous: 0,
          needs_confirmation: 0,
          not_found: 0,
          code: desc.code,
          message: desc.message,
          hints: desc.hints,
        };
      }
      groupProj = groupResolution.group;
    }
    members = await groupMembers({
      conversationId: groupProj.openConversationId,
      memberTypes: 'user',
      bin,
    });
  }

  const results = [];
  for (const q of list) {
    const found = await searchUsersMapped(q, { bin });
    const users = dedupeUserList(found);
    if (users.length === 0) {
      results.push({
        query: q,
        status: 'not_found',
        user: null,
        candidates: [],
        inGroup: null,
        group: groupProj,
        hint: `未找到匹配「${q}」的用户`,
      });
      continue;
    }
    if (users.length === 1) {
      const u = users[0];
      let proj = projectUser(u);
      let exact = isExactUserMatch(q, u);
      let enrichError = null;
      if (!exact) {
        // 真实 contact user search 无 jobNumber：单候选按 userId 补详情后再判工号/姓名
        const uid = u?.userId ?? u?.orgUserId ?? null;
        if (uid != null && String(uid).trim() !== '') {
          try {
            const got = await getUsersByIds({ ids: [String(uid).trim()], bin });
            const detail = pickDetailForUser(got, u);
            if (detail) {
              proj = projectUser(u, detail);
              const qn = normalizeName(q);
              exact = [detail.jobNumber, detail.orgUserName, detail.orgUserId, detail.userId]
                .some((v) => v != null && normalizeName(v) === qn);
            }
          } catch (e) {
            // 详情补全失败不能吞掉整个 resolve user：回退为 needs_confirmation（人工核对候选）
            enrichError = e;
          }
        }
      }
      if (exact) {
        const ms = members ? checkMembership({ user: proj, members }) : null;
        results.push({
          query: q,
          status: 'resolved',
          user: proj,
          candidates: [],
          inGroup: ms ? ms.inGroup : null,
          group: groupProj,
          hint: ms ? ms.hint : null,
        });
      } else {
        const label = proj.name ?? proj.orgUserName ?? proj.userId ?? '?';
        const baseHint = `「${q}」唯一候选「${label}」与查询不完全一致；请确认后改用完整姓名/工号或 userId`;
        const hint = enrichError
          ? `「${q}」唯一候选「${label}」详情补全失败（${String(enrichError?.message || 'contact user get 失败').slice(0, 120)}），请人工核对候选（可改用完整姓名/工号或 userId）`
          : baseHint;
        results.push({
          query: q,
          status: 'needs_confirmation',
          user: null,
          candidates: [proj],
          inGroup: null,
          group: groupProj,
          hint,
          ...(enrichError
            ? { warning: '用户详情补全失败（contact user get 失败），未校验工号；请人工核对候选' }
            : {}),
        });
      }
      continue;
    }
    const candidates = await enrichCandidates(users, { bin });
    results.push({
      query: q,
      status: 'ambiguous',
      user: null,
      candidates,
      inGroup: null,
      group: groupProj,
      hint: `「${q}」命中 ${candidates.length} 个用户，未自动选择；请用完整姓名/工号或 userId 再查`,
    });
  }

  const counts = { resolved: 0, ambiguous: 0, needs_confirmation: 0, not_found: 0 };
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;
  const allResolved = results.every((r) => r.status === 'resolved');
  const anyNotInGroup = results.some((r) => r.inGroup === false);
  const ok = allResolved && !anyNotInGroup;

  const warnings = [];
  if (members && !membersComplete(members) && results.some((r) => r.status === 'resolved')) {
    warnings.push('群成员列表不完整，无法确认 resolved 用户是否在群（inGroup=null）；请重试或复核');
  }

  const out = {
    ok,
    command: 'resolve.user',
    queries: list,
    count: results.length,
    resolved: counts.resolved,
    ambiguous: counts.ambiguous,
    needs_confirmation: counts.needs_confirmation,
    not_found: counts.not_found,
    results,
    group: groupProj,
    groupResolution,
    membersComplete: members ? membersComplete(members) : null,
    warnings,
  };
  if (!ok) {
    const fail = summarizeUserFailure(results);
    out.code = fail.code;
    out.message = fail.message;
    out.hints = fail.hints;
  }
  return out;
}
