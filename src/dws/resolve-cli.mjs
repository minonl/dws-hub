/**
 * resolve-cli.mjs —— `dws-hub resolve …` 与 `dws-hub read members …` 的 CLI 实现
 *
 * 供 cli.mjs 接线（lead 负责）：
 *   · `runResolve(argv, io)`：argv = `dws-hub resolve ...` 去掉 `resolve` 后的数组
 *   · `runReadMembers(argv, io)`：argv = `dws-hub read members ...` 去掉 `members` 后的数组
 *
 * 约定：
 *   · stdout 仅 JSON 信封（--json 单行压缩 / 缺省缩进 2）；人类错误/提示走 stderr；
 *   · 返回 exit code（**不**调用 process.exit）：
 *       0 成功 / 1 业务未解析（ambiguous/needs_confirmation/not_found/unknown/不在群/成员未命中）
 *       2 参数错误 / 3 dws 失败 / 4 鉴权 / 5 未预期；
 *   · 只读：不建 hub DB、不缓存、不落盘（不 import createHub/store/index）。
 *
 * `io` 可注入 `{ stdout, stderr, env }`（默认 process.stdout.write / process.stderr.write / process.env）。
 * bin 优先级：--bin > env.DWS_BIN > 'dws'。
 */
import { groupMembers } from './query.mjs';
import {
  MAX_USER_QUERIES,
  describeGroupFailure,
  isConversationId,
  normalizeName,
  projectMember,
  resolveGroup,
  resolveUser,
} from './resolve.mjs';

/** 参数错误（exit 2）。 */
class CliParamError extends Error {
  constructor(code, message, hint = null) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.exit = 2;
  }
}

function makeIO(io = {}) {
  return {
    stdout: typeof io.stdout === 'function' ? io.stdout : (s) => process.stdout.write(s),
    stderr: typeof io.stderr === 'function' ? io.stderr : (s) => process.stderr.write(s),
    env: io.env && typeof io.env === 'object' ? io.env : process.env,
  };
}

/** 解析子命令 flag（支持 --k v、--k=v；多值 flag 可重复）。 */
function parseFlags(argv, { valueFlags = [], multiFlags = [], boolFlags = [] } = {}) {
  const valueSet = new Set(valueFlags);
  const multiSet = new Set(multiFlags);
  const boolSet = new Set(boolFlags);
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    if (!raw.startsWith('--')) {
      out._.push(raw);
      continue;
    }
    let key = raw.slice(2);
    let inline = null;
    const eq = key.indexOf('=');
    if (eq > 0) {
      inline = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (boolSet.has(key)) {
      if (inline !== null) throw new CliParamError('E_BAD_VALUE', `--${key} 是布尔参数，不接受取值`);
      out[key] = true;
      continue;
    }
    if (!valueSet.has(key) && !multiSet.has(key)) {
      throw new CliParamError('E_UNKNOWN_ARG', `不支持参数 --${key}`, '核对参数名；拼错的参数不会被静默忽略');
    }
    let val = inline;
    if (val === null) {
      const next = argv[i + 1];
      if (next === undefined || String(next).startsWith('--')) {
        throw new CliParamError('E_MISSING_VALUE', `--${key} 需要一个值`, `请写成 --${key} <值>`);
      }
      val = next;
      i += 1;
    }
    if (multiSet.has(key)) {
      (out[key] ||= []).push(String(val));
    } else {
      out[key] = String(val);
    }
  }
  return out;
}

function resolveBin(a, env) {
  if (a.bin !== undefined) {
    const s = String(a.bin).trim();
    if (!s) throw new CliParamError('E_BAD_VALUE', '--bin 需要一个可执行文件路径');
    return s;
  }
  const envBin = env?.DWS_BIN;
  return envBin && String(envBin).trim() ? String(envBin).trim() : 'dws';
}

function collectQueries(values) {
  const out = [];
  for (const raw of values || []) {
    for (const part of String(raw).split(',')) {
      const q = part.trim();
      if (!q) continue;
      if (!out.includes(q)) out.push(q);
    }
  }
  return out;
}

function emit(io, obj, json) {
  io.stdout((json ? JSON.stringify(obj) : JSON.stringify(obj, null, 2)) + '\n');
}

function emitFailure(io, obj, json) {
  emit(io, obj, json);
  const hints = Array.isArray(obj.hints) ? obj.hints : (obj.hint ? [obj.hint] : []);
  const head = `[dws-hub] ✗ ${obj.code ?? 'E_FAILED'}${obj.message ? `: ${obj.message}` : ''}`;
  io.stderr(`${head}${hints.length ? `\n  提示：${hints.join('；')}` : ''}\n`);
}

/** 鉴权类错误判定（结构化 category 优先，其次文案）。 */
function looksAuth(e) {
  if (e?.code === 4) return true;
  const d = e?.data;
  if (d?.error?.category === 'auth') return true;
  const hay = `${e?.message || ''} ${JSON.stringify(d?.error ?? '')}`;
  return /unauthoriz|authentication|invalid[\s_-]?token|token[\s_-]?(expired|invalid)|鉴权|未授权|授权失效|登录态失效|not logged in|请先登录/i.test(hay);
}

/** 抛出异常 → { exit, code, message, hint }（3 dws 失败 / 4 鉴权 / 5 未预期；spawn/超时/非 JSON → 5）。 */
function classifyThrown(e) {
  if (e instanceof CliParamError) return { exit: 2, code: e.code, message: e.message, hint: e.hint ?? null };
  const numCode = typeof e?.code === 'number' ? e.code : null;
  if (numCode === 2) return { exit: 2, code: 'E_USAGE', message: e?.message || '参数错误', hint: e?.hint ?? null };
  if (numCode === 4 || looksAuth(e)) {
    return {
      exit: 4,
      code: 'E_AUTH',
      message: `dws 判定鉴权/身份不可用：${e?.message || String(e)}`,
      hint: '检查 dws 登录态（dws auth status）',
    };
  }
  if (numCode === 3) {
    const type = e?.data?.error?.type;
    if (type === 'spawn_error') {
      return {
        exit: 5,
        code: 'E_INTERNAL',
        message: `无法启动 dws：${e?.data?.error?.message || 'spawn 失败'}`,
        hint: '检查 --bin / DWS_BIN / PATH 是否指向可执行的 dws',
      };
    }
    if (type === 'timeout') {
      return { exit: 5, code: 'E_INTERNAL', message: 'dws 调用超时', hint: '稍后重试；持续超时检查 dws 可用性' };
    }
    if (e?.data?._raw !== undefined) {
      return {
        exit: 5,
        code: 'E_INTERNAL',
        message: `dws 输出不是合法 JSON：${String(e.data._raw).slice(0, 200)}`,
        hint: '用 --bin 确认 dws 版本/输出格式',
      };
    }
    return { exit: 3, code: 'E_DWS_FAILED', message: e?.message || 'dws 返回失败', hint: null };
  }
  if (numCode === 5) return { exit: 5, code: 'E_INTERNAL', message: e?.message || '未预期错误', hint: null };
  return { exit: 5, code: 'E_INTERNAL', message: `未预期错误：${e?.message || String(e)}`, hint: null };
}

/**
 * `dws-hub resolve group|user …`
 *
 *   resolve group --query <群名关键词|openConversationId> [--json] [--bin dws]
 *   resolve user  --query <q> [--query <q>...] [--group <cid|精确群名>] [--json] [--bin dws]
 *
 * @param {string[]} argv 去掉 `resolve` 后的参数数组
 * @param {{stdout?:Function, stderr?:Function, env?:object}} [io]
 * @returns {Promise<number>} exit code
 */
export async function runResolve(argv, io = {}) {
  const cap = makeIO(io);
  const args = Array.isArray(argv) ? argv : [];
  const json = args.includes('--json');
  const sub = args[0];
  let command = 'resolve';
  try {
    if (!sub || String(sub).startsWith('--')) {
      throw new CliParamError(
        'E_MISSING_ARG',
        '缺少 resolve 子命令',
        '用法：dws-hub resolve group --query <群名|openConversationId> | resolve user --query <姓名> [--group <群>]',
      );
    }
    if (sub !== 'group' && sub !== 'user') {
      throw new CliParamError('E_UNKNOWN_SUBCOMMAND', `未知 resolve 子命令：${sub}`, '可用子命令：group | user');
    }
    command = `resolve.${sub}`;
    const rest = args.slice(1);

    if (sub === 'group') {
      const a = parseFlags(rest, { valueFlags: ['query', 'bin'], boolFlags: ['json'] });
      if (a._.length) {
        throw new CliParamError('E_UNKNOWN_ARG', `resolve group 有多余的位置参数：${a._.join(' ')}`, '用法：dws-hub resolve group --query <群名|openConversationId> [--json] [--bin dws]');
      }
      const q = a.query === undefined ? '' : String(a.query).trim();
      if (!q) {
        throw new CliParamError(
          'E_MISSING_ARG',
          'resolve group 缺少 --query（群名关键词或 openConversationId）',
          '用法：dws-hub resolve group --query <群名|openConversationId> [--json] [--bin dws]',
        );
      }
      const bin = resolveBin(a, cap.env);
      const r = await resolveGroup({ query: q, bin });
      if (r.status === 'resolved') {
        const out = { ok: true, command, ...r };
        emit(cap, out, json);
        const label = [out.group?.openConversationId, out.group?.name ?? out.group?.title].filter(Boolean).join(' ');
        cap.stderr(`[dws-hub resolve] ✓ ${label || q}\n`);
        return 0;
      }
      const desc = describeGroupFailure(r);
      const out = {
        ok: false,
        command,
        ...r,
        code: desc.code,
        message: desc.message,
        hints: desc.hints,
        hint: desc.hints[0] ?? null,
      };
      emitFailure(cap, out, json);
      return 1;
    }

    /* sub === 'user' */
    const a = parseFlags(rest, { valueFlags: ['group', 'bin'], multiFlags: ['query'], boolFlags: ['json'] });
    if (a._.length) {
      throw new CliParamError('E_UNKNOWN_ARG', `resolve user 有多余的位置参数：${a._.join(' ')}`, '用法：dws-hub resolve user --query <q> [--query <q>...] [--group <cid|群名>] [--json] [--bin dws]');
    }
    const queries = collectQueries(a.query);
    if (queries.length === 0) {
      throw new CliParamError(
        'E_MISSING_ARG',
        'resolve user 缺少 --query（姓名/工号/关键词，可重复或逗号分隔）',
        '用法：dws-hub resolve user --query <q> [--query <q>...] [--group <cid|群名>] [--json] [--bin dws]',
      );
    }
    if (queries.length > MAX_USER_QUERIES) {
      throw new CliParamError(
        'E_TOO_MANY_QUERIES',
        `resolve user 单次最多 ${MAX_USER_QUERIES} 个 --query（收到 ${queries.length} 个）`,
        '拆分批次查询',
      );
    }
    let group;
    if (a.group !== undefined) {
      group = String(a.group).trim();
      if (!group) throw new CliParamError('E_BAD_VALUE', '--group 需要一个非空值', '群 openConversationId（cid 开头）或精确群名');
    }
    const bin = resolveBin(a, cap.env);
    const r = await resolveUser({ queries, group, bin });
    if (r.ok) {
      emit(cap, r, json);
      if (Array.isArray(r.warnings) && r.warnings.length) {
        cap.stderr(`[dws-hub resolve] ⚠️ ${r.warnings.join('；')}\n`);
      }
      return 0;
    }
    const out = {
      ...r,
      ok: false,
      command,
      hints: Array.isArray(r.hints) ? r.hints : (r.hint ? [r.hint] : []),
      hint: r.hint ?? (Array.isArray(r.hints) && r.hints.length ? r.hints[0] : null),
    };
    if (!out.code) {
      out.code = 'E_USER_UNRESOLVED';
      out.message = out.message || 'resolve user 未全部解析';
    }
    emitFailure(cap, out, json);
    return 1;
  } catch (e) {
    const f = classifyThrown(e);
    const out = {
      ok: false,
      command,
      code: f.code,
      message: f.message,
      hint: f.hint ?? null,
      hints: f.hint ? [f.hint] : [],
    };
    emitFailure(cap, out, json);
    return f.exit;
  }
}

/** `--types` 解析（缺省 user）。 */
function parseTypes(raw) {
  if (raw === undefined) return { list: ['user'], str: 'user' };
  const parts = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) throw new CliParamError('E_BAD_VALUE', '--types 需要非空值（user | bot | user,bot）', '可选值：user | bot | user,bot');
  const list = [];
  for (const p of parts) {
    const low = p.toLowerCase();
    if (low !== 'user' && low !== 'bot') {
      throw new CliParamError('E_BAD_VALUE', `--types 取值非法：${p}`, '可选值：user | bot | user,bot');
    }
    if (!list.includes(low)) list.push(low);
  }
  return { list, str: list.join(',') };
}

/**
 * 在投影成员里规范化精确匹配（大小写不敏感）：
 * name / nick / memberNick / memberGroupNick（群昵称）/ openDingTalkId；
 * 若成员对象恰有 userId 仍参与匹配（不对外承诺 --query 支持 userId）。
 */
function findMemberMatches(list, query) {
  const q = normalizeName(query);
  if (!q) return [];
  const out = [];
  const seen = new Set();
  for (const m of list || []) {
    if (!m) continue;
    const fields = [m.name, m.nick, m.memberNick, m.memberGroupNick, m.groupNick, m.openDingTalkId, m.userId]
      .filter((v) => v != null && String(v).trim() !== '');
    if (!fields.some((v) => normalizeName(v) === q)) continue;
    const id = m.openDingTalkId || m.userId || null;
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(m);
  }
  return out;
}

/**
 * `dws-hub read members --group <cid|精确群名> [--types user|bot|user,bot] [--query <姓名|群昵称|openDingTalkId>] [--page-limit N] [--json] [--bin dws]`
 *
 * @param {string[]} argv 去掉 `read members` 后的参数数组
 * @param {{stdout?:Function, stderr?:Function, env?:object}} [io]
 * @returns {Promise<number>} exit code
 */
export async function runReadMembers(argv, io = {}) {
  const cap = makeIO(io);
  const args = Array.isArray(argv) ? argv : [];
  const json = args.includes('--json');
  const command = 'read.members';
  const usageHint = '用法：dws-hub read members --group <cid|群名> [--types user|bot|user,bot] [--query <姓名|群昵称|openDingTalkId>] [--page-limit N] [--json] [--bin dws]';
  try {
    const a = parseFlags(args, {
      valueFlags: ['group', 'types', 'query', 'page-limit', 'bin'],
      boolFlags: ['json'],
    });
    if (a._.length) {
      throw new CliParamError('E_UNKNOWN_ARG', `read members 有多余的位置参数：${a._.join(' ')}`, usageHint);
    }
    const groupArg = a.group === undefined ? '' : String(a.group).trim();
    if (!groupArg) {
      throw new CliParamError('E_MISSING_ARG', 'read members 缺少 --group（openConversationId 或精确群名）', usageHint);
    }
    const { list: typeList, str: typesStr } = parseTypes(a.types);
    let pageLimit;
    if (a['page-limit'] !== undefined) {
      const s = String(a['page-limit']).trim();
      if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 500) {
        throw new CliParamError('E_BAD_VALUE', `--page-limit 取值非法：${s}`, '1..500 的整数（dws 侧为最大页数）');
      }
      pageLimit = Number(s);
    }
    const query = a.query === undefined ? null : String(a.query).trim();
    if (a.query !== undefined && !query) {
      throw new CliParamError('E_BAD_VALUE', '--query 需要一个非空值', '姓名 / 群昵称 / openDingTalkId');
    }
    const bin = resolveBin(a, cap.env);

    let groupProj;
    let groupResolution = null;
    if (isConversationId(groupArg)) {
      groupProj = { openConversationId: groupArg, name: null, title: null, memberCount: null, source: 'cid' };
    } else {
      groupResolution = await resolveGroup({ query: groupArg, bin });
      if (groupResolution.status !== 'resolved') {
        const desc = describeGroupFailure(groupResolution);
        const out = {
          ok: false,
          command,
          status: groupResolution.status,
          query: groupArg,
          group: null,
          groupResolution,
          code: desc.code,
          message: desc.message,
          hints: desc.hints,
          hint: desc.hints[0] ?? null,
        };
        emitFailure(cap, out, json);
        return 1;
      }
      groupProj = groupResolution.group;
    }

    const m = await groupMembers({
      conversationId: groupProj.openConversationId,
      memberTypes: typesStr,
      pageLimit,
      bin,
    });
    let users = (Array.isArray(m.users) ? m.users : []).map((u) => projectMember(u, 'user'));
    let bots = (Array.isArray(m.bots) ? m.bots : []).map((b) => projectMember(b, 'bot'));
    if (!typeList.includes('user')) users = [];
    if (!typeList.includes('bot')) bots = [];

    const complete = m.complete === true;
    const baseOut = {
      ok: true,
      command,
      group: {
        openConversationId: groupProj.openConversationId,
        name: groupProj.name ?? null,
        title: groupProj.title ?? null,
        memberCount: groupProj.memberCount ?? null,
      },
      types: typesStr,
      count: users.length + bots.length,
      users,
      bots,
      complete,
      hasMore: m.hasMore === true,
      partial: m.partial === true,
      failedCount: m.failedCount ?? 0,
      failures: Array.isArray(m.failures) ? m.failures : [],
      buckets: m.buckets ?? null,
      nextCursor: m.nextCursor ?? null,
      counts: m.counts ?? null,
    };
    if (!complete) {
      baseOut.warning = '群成员列表不完整（complete=false / hasMore / partial / failures），结果可能缺人，请重试或复核';
    }

    if (query != null) {
      const matches = findMemberMatches([...users, ...bots], query);
      if (matches.length === 0) {
        if (!complete) {
          const hint = '成员列表不完整（complete=false / hasMore / partial / failures）；请重试或复核';
          const out = {
            ...baseOut,
            ok: false,
            query,
            matches: [],
            matchCount: 0,
            found: false,
            code: 'E_MEMBER_LOOKUP_INCOMPLETE',
            message: `成员列表不完整，无法确认「${query}」不在群成员中（不能断定不存在）`,
            hints: [hint, '可去掉 --query 查看已返回成员'],
            hint,
          };
          emitFailure(cap, out, json);
          return 1;
        }
        const hint = '核对姓名/群昵称/openDingTalkId；可先去掉 --query 查看全部成员';
        const out = {
          ...baseOut,
          ok: false,
          query,
          matches: [],
          matchCount: 0,
          found: false,
          code: 'E_MEMBER_NOT_FOUND',
          message: `群内未找到匹配「${query}」的成员`,
          hints: [hint],
          hint,
        };
        emitFailure(cap, out, json);
        return 1;
      }
      if (matches.length > 1) {
        const hint = '改用完整姓名、群昵称或 openDingTalkId 精确指定';
        const out = {
          ...baseOut,
          ok: false,
          query,
          matches,
          matchCount: matches.length,
          found: false,
          code: 'E_MEMBER_AMBIGUOUS',
          message: `--query「${query}」命中 ${matches.length} 个成员（未自动选择）`,
          hints: [hint, '候选见 matches'],
          hint,
        };
        emitFailure(cap, out, json);
        return 1;
      }
      emit(cap, { ...baseOut, ok: true, query, matches, matchCount: 1, found: true }, json);
      return 0;
    }
    emit(cap, baseOut, json);
    return 0;
  } catch (e) {
    const f = classifyThrown(e);
    const out = {
      ok: false,
      command,
      code: f.code,
      message: f.message,
      hint: f.hint ?? null,
      hints: f.hint ? [f.hint] : [],
    };
    emitFailure(cap, out, json);
    return f.exit;
  }
}
