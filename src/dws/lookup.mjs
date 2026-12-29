/**
 * lookup.mjs —— 钉钉「找人 / 考勤」查询（dws-hub L1 能力，2026-11-06）
 *
 * 覆盖 contact user search / contact +me / user get-self / attendance approve list。
 *
 * 只做「查询」：不缓存、不判定业务（缓存/请假判定留在调用方）。
 * 失败抛错（含 dws 原文），由调用方决定降级策略。
 */
import { dwsJson } from './dws.mjs';
import { mapDwsExit } from './query.mjs';

function unwrap(r, what) {
  if (!r.ok) {
    const detail = (r.raw || '').slice(0, 300) || r.data?.error?.message || `exit ${r.code}`;
    const err = new Error(`${what} 失败：${detail}`);
    err.code = r.code;
    err.data = r.data;
    throw err;
  }
  return r.data;
}

/** 按姓名/工号/关键词找用户 → [{name, userId, openDingTalkId, ...}] */
export async function searchUsers(query, { bin } = {}) {
  const d = unwrap(
    await dwsJson(['contact', 'user', 'search', '--query', String(query), '--format', 'json'], { bin }),
    'contact user search',
  );
  return d.result || d.users || d.data?.users || d.data?.result || [];
}

/** 当前登录用户 → {name, userId, openDingTalkId, ...} */
export async function selfUser({ bin } = {}) {
  const d = unwrap(await dwsJson(['contact', '+me', '--format', 'json'], { bin }), 'contact +me');
  return d.data || d.result || d;
}

/** 请假审批单（指定日期）→ 记录数组（空数组 = 未请假） */
export async function leaveRecords({ userIds, date, bin } = {}) {
  const ids = (Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean).join(',');
  if (!ids) return [];
  const d = unwrap(
    await dwsJson(
      ['attendance', 'approve', 'list', '--users', ids, '--types', 'leave', '--start', String(date), '--end', String(date), '--format', 'json'],
      { bin },
    ),
    'attendance approve list',
  );
  return d.result || d.data?.result || d.records || [];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * P0：按 id 批量取用户详情（`contact user get --ids`）——只读、不缓存
 * 错误按 hub 契约码抛出（2 参数 / 3 上游失败 / 4 鉴权），不透传 dws 原始码。
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 参数错误（hub code 2）。 */
function badRequest(msg) {
  const err = new Error(msg);
  err.code = 2;
  err.retryable = false;
  throw err;
}

/** dwsJson 结果 → payload（失败按 hub 契约码抛错）。 */
function unwrapHub(r, what) {
  if (r?.ok) return r.data || {};
  const mapped = mapDwsExit(r);
  const detail = (r?.raw || '').slice(0, 300) || r?.data?.error?.message || `exit ${r?.code}`;
  const err = new Error(`${what} 失败：${detail}`);
  err.code = mapped.code === 0 ? 3 : mapped.code;
  err.retryable = mapped.retryable;
  err.data = r?.data;
  throw err;
}

/** 是否像单个用户详情对象。 */
function looksLikeUser(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  return ['orgUserId', 'userId', 'openDingTalkId', 'openDingtalkId', 'orgUserName', 'name', 'nick', 'flowerName', 'orgEmployeeModel']
    .some((k) => k in o);
}

/**
 * 解包真实 `contact user get` 详情形状：
 *   result[i] = { isAdmin, orgEmployeeModel: { orgUserId, orgUserName, orgTitle,
 *     orgMasterDisplayName, jobNumber, depts:[{deptId,deptName}], labels, positions, ... } }
 * 把 orgEmployeeModel 展平并与外层 isAdmin 合并；已是扁平形状则原样返回。
 */
export function normalizeUserDetail(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const model = item.orgEmployeeModel;
  if (!model || typeof model !== 'object' || Array.isArray(model)) return item;
  const merged = { ...item, ...model };
  if (item.isAdmin !== undefined) merged.isAdmin = item.isAdmin;
  else if (model.isAdmin !== undefined) merged.isAdmin = model.isAdmin;
  else merged.isAdmin = null;
  delete merged.orgEmployeeModel;
  return merged;
}

/**
 * 容错抽取用户详情数组：兼容 result 为数组 / 映射（id→user）/ 单对象 /
 * `{users|items|list|records:[...]}`，以及顶层 `data.*` 包裹；每项解包 orgEmployeeModel。
 */
function extractUserList(payload) {
  const roots = [
    payload?.result,
    payload?.users,
    payload?.data?.result,
    payload?.data?.users,
    payload?.data,
    payload,
  ];
  for (const root of roots) {
    if (root == null) continue;
    if (Array.isArray(root)) {
      return root.filter((x) => x && typeof x === 'object' && !Array.isArray(x)).map(normalizeUserDetail);
    }
    if (typeof root === 'object') {
      for (const k of ['users', 'items', 'list', 'records']) {
        if (Array.isArray(root[k])) {
          return root[k].filter((x) => x && typeof x === 'object' && !Array.isArray(x)).map(normalizeUserDetail);
        }
      }
      if (looksLikeUser(root)) return [normalizeUserDetail(root)];
      const vals = Object.values(root).filter((v) => v && typeof v === 'object' && !Array.isArray(v));
      if (vals.length > 0) return vals.map(normalizeUserDetail);
    }
  }
  return [];
}

/**
 * 按 ids 批量取用户详情（`contact user get --ids <id,id,...>`）→ 用户详情数组
 *
 * 真实顶层 `{ result, success }`；详情含 orgUserId/orgUserName/depts[]/orgTitle/
 * positions/jobNumber/labels/orgMasterDisplayName 等。
 * ids 为空 → 返回 []；最多 50 个（超过 → 参数错误 code 2，调用层可分批）。
 *
 * @param {{ids?:string[]|string, bin?:string}} [opts]
 * @returns {Promise<Array<object>>}
 */
export async function getUsersByIds({ ids, bin } = {}) {
  const rawList = Array.isArray(ids)
    ? ids
    : String(ids ?? '').split(',');
  const uniq = [];
  for (const raw of rawList) {
    const id = String(raw ?? '').trim();
    if (id && !uniq.includes(id)) uniq.push(id);
  }
  if (uniq.length === 0) return [];
  if (uniq.length > 50) {
    badRequest(`getUsersByIds：ids 最多 50 个（收到 ${uniq.length} 个）`);
  }
  const r = await dwsJson(['contact', 'user', 'get', '--ids', uniq.join(','), '--format', 'json'], { bin });
  const d = unwrapHub(r, 'contact user get');
  return extractUserList(d);
}
