/**
 * message-cli.mjs —— 消息只读 / 动作命令的 CLI 切片（dws-hub P1）
 *
 * 供 cli.mjs 接线（lead 负责）：
 *   · `read message` / `read messages` → runReadMessage(rest)
 *   · `recall`                         → runRecall(rest)
 *   · `forward`                        → runForward(rest)
 *   · `send status`                    → runSendStatus(rest)
 *
 * 约定：
 *   · 自包含参数解析（不依赖 cli.mjs / createHub / store / index；零 DB、零落盘）；
 *   · 不调用 process.exit，返回退出码：0 成功 / 1 业务未达成 / 2 参数 / 3 dws 失败 / 4 鉴权 / 5 未预期；
 *   · stdout 只有 JSON 信封（--json 单行压缩 / 缺省缩进 2）；人类错误/提示中文走 stderr；
 *   · `io` 可注入 `{ stdout, stderr, env, timeoutMs? }`（stdout/stderr 支持函数或流，缺省 process）；
 *   · bin 优先级：--bin > env.DWS_BIN > 'dws'。
 */
import { dwsJson } from './dws.mjs';
import {
  MAX_MGET_IDS,
  assessMget,
  buildForwardArgs,
  buildRecallArgs,
  buildSendStatusArgs,
  defaultForwardUuid,
  extractForwardedMessage,
  findMessageById,
  mgetMessagesDetailed,
  normalizeMessageIds,
  truncateText,
  verifyMessagePresence,
} from './message.mjs';
import { classifyDwsFailure } from './resource.mjs';
import { isConversationId } from './resolve.mjs';
import { normalizeIdempotent } from './send.mjs';

/** 参数/业务错误（默认 exit 2；调用方可覆盖）。 */
class CliErr extends Error {
  constructor(code, message, { hint = null, exit = 2, detail = undefined } = {}) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.exit = exit;
    this.detail = detail;
  }
}

/* ══ io / 输出 ══════════════════════════════════════════════════════════════ */

function toWriter(stream, fallback) {
  if (typeof stream === 'function') return stream;
  if (stream && typeof stream.write === 'function') return (text) => stream.write(text);
  return (text) => fallback.write(text);
}

function normalizeIo(io = {}) {
  return {
    stdout: toWriter(io.stdout, process.stdout),
    stderr: toWriter(io.stderr, process.stderr),
    env: io.env && typeof io.env === 'object' ? io.env : process.env,
    // 仅测试/内部注入用：覆盖 dws 默认超时（不改变 CLI 参数契约）
    timeoutMs: Number.isFinite(io.timeoutMs) && io.timeoutMs > 0 ? io.timeoutMs : undefined,
  };
}

/** 把可选的 io.timeoutMs 透传给模块调用（未注入时不传，使用模块默认）。 */
function timeoutOpt(io) {
  return io.timeoutMs ? { timeoutMs: io.timeoutMs } : {};
}

function emitEnvelope(io, obj, json) {
  io.stdout(`${json ? JSON.stringify(obj) : JSON.stringify(obj, null, 2)}\n`);
}

function toCliErr(e) {
  if (e instanceof CliErr) return e;
  return new CliErr('E_INTERNAL', e?.message || String(e), { exit: 5 });
}

function emitFailure(io, command, err, json) {
  const e = toCliErr(err);
  const env = { ok: false, command, code: e.code, message: e.message };
  if (e.hint) env.hint = e.hint;
  if (e.detail !== undefined) env.detail = e.detail;
  emitEnvelope(io, env, json);
  io.stderr(`[dws-hub ${command}] ✗ ${e.code}: ${e.message}${e.hint ? `\n  提示：${e.hint}` : ''}\n`);
  return e.exit ?? 2;
}

/** 输出已构造好的失败信封（保留字段），并同步一行中文 stderr。 */
function emitErrorEnvelope(io, env, json) {
  emitEnvelope(io, env, json);
  io.stderr(`[dws-hub ${env.command}] ✗ ${env.code}: ${env.message}${env.hint ? `\n  提示：${env.hint}` : ''}\n`);
}

/* ══ 参数解析（严格：未知 flag / 位置参数一律 exit 2） ═══════════════════════ */

function parseFlags(argv, {
  valueFlags = [],
  multiFlags = [],
  boolFlags = [],
  rejectFlags = {},
  missingValue = {},
} = {}) {
  const valueSet = new Set(valueFlags);
  const multiSet = new Set(multiFlags);
  const boolSet = new Set(boolFlags);
  const out = { _: [] };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (typeof raw !== 'string') {
      throw new CliErr('E_UNKNOWN_ARG', `不支持的参数：${String(raw)}`, { hint: '所有参数都要带 -- 前缀' });
    }
    if (!raw.startsWith('--')) {
      throw new CliErr('E_UNKNOWN_ARG', `不支持的参数（位置参数）：${raw}`, {
        hint: '所有参数都要带 -- 前缀；本命令不接受位置参数',
      });
    }
    let key = raw.slice(2);
    let inline;
    let hasInline = false;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      inline = key.slice(eq + 1);
      hasInline = true;
      key = key.slice(0, eq);
    }
    if (key === '') throw new CliErr('E_UNKNOWN_ARG', '不支持的参数：--');
    if (Object.prototype.hasOwnProperty.call(rejectFlags, key)) {
      const spec = typeof rejectFlags[key] === 'function' ? rejectFlags[key](out) : rejectFlags[key];
      throw new CliErr(spec.code || 'E_UNKNOWN_ARG', spec.message || `不支持参数 --${key}`, {
        hint: spec.hint ?? null,
      });
    }
    if (boolSet.has(key)) {
      if (hasInline) {
        throw new CliErr('E_BAD_VALUE', `--${key} 是布尔开关，不接受取值：${inline}`);
      }
      out[key] = true;
      continue;
    }
    if (valueSet.has(key) || multiSet.has(key)) {
      let val;
      if (hasInline) {
        val = inline;
      } else {
        const next = list[i + 1];
        if (next === undefined || (typeof next === 'string' && next.startsWith('--'))) {
          const spec = missingValue[key];
          if (spec) {
            throw new CliErr(spec.code || 'E_MISSING_VALUE', spec.message || `--${key} 需要一个值`, {
              hint: spec.hint ?? null,
            });
          }
          throw new CliErr('E_MISSING_VALUE', `--${key} 需要一个值（当前位于行尾或后面紧跟另一个 --flag）`, {
            hint: `请写成 --${key} <值>`,
          });
        }
        val = next;
        i += 1;
      }
      const s = typeof val === 'string' ? val : String(val);
      if (multiSet.has(key)) {
        (out[key] ||= []).push(s);
      } else {
        out[key] = s;
      }
      continue;
    }
    throw new CliErr('E_UNKNOWN_ARG', `不支持参数 --${key}`, {
      hint: '拼错的参数不会被静默忽略；请核对参数名',
    });
  }
  return out;
}

function resolveBin(a, env) {
  if ('bin' in a) {
    const v = String(a.bin ?? '').trim();
    if (!v) throw new CliErr('E_BAD_VALUE', '--bin 需要一个非空可执行文件路径');
    return v;
  }
  const envBin = env?.DWS_BIN;
  const s = envBin === undefined || envBin === null ? '' : String(envBin).trim();
  return s || 'dws';
}

/** 取第一个非空字符串（数字转字符串）；都没有 → null。 */
function pickStr(...vals) {
  for (const v of vals) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') {
      if (v.trim() !== '') return v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      return String(v);
    }
  }
  return null;
}

/**
 * 收集同义 flag 的取值：同值重复 OK；同时给不同值 → E_CONFLICT（exit 2）。
 * 返回值 `{ present, value }`（present=false 表示这些 flag 都未出现；value 已 trim，可能为空串）。
 */
function collectAlias(a, keys, label) {
  const vals = [];
  let present = false;
  for (const k of keys) {
    if (!(k in a)) continue;
    present = true;
    const rawList = Array.isArray(a[k]) ? a[k] : [a[k]];
    for (const v of rawList) vals.push(String(v ?? '').trim());
  }
  if (!present) return { present: false, value: null };
  const distinct = [];
  for (const v of vals) if (!distinct.includes(v)) distinct.push(v);
  if (distinct.length > 1) {
    const names = keys.map((k) => `--${k}`).join(' / ');
    throw new CliErr('E_CONFLICT', `${label} 的同义参数取值冲突：${distinct.map((v) => `「${v}」`).join('、')}`, {
      hint: `同义参数同时给出时必须取值一致；请只保留一个 ${names}`,
    });
  }
  return { present: true, value: distinct.length ? distinct[0] : '' };
}

/* ══ read message（只读） ═══════════════════════════════════════════════════ */

const READ_MESSAGE_USAGE = '用法：dws-hub read message --message-id <id> [--message-id <id> ...] [--with-reactions] [--with-threads] [--json] [--bin dws]';

/**
 * `dws-hub read message` / `read messages` 入口。
 *
 * @param {string[]} argv `read message` 之后的剩余参数
 * @param {{stdout?:object|Function, stderr?:object|Function, env?:object, timeoutMs?:number}} [io]
 * @returns {Promise<number>} 退出码（不调用 process.exit）
 */
export async function runReadMessage(argv = [], ioIn = {}) {
  const io = normalizeIo(ioIn);
  const command = 'read.message';
  const args = Array.isArray(argv) ? argv : [];
  const json = args.includes('--json');
  try {
    const a = parseFlags(args, {
      multiFlags: ['message-id', 'msg-id'],
      valueFlags: ['bin'],
      boolFlags: ['with-reactions', 'with-threads', 'json'],
      rejectFlags: {
        'conversation-id': {
          code: 'E_CONVERSATION_ARG',
          message: 'read message 按消息 id 读取，不需要 --conversation-id',
          hint: '按 --message-id 读取即可；去掉 --conversation-id',
        },
        'dry-run': {
          code: 'E_UNKNOWN_ARG',
          message: 'read message 是只读命令，不支持 --dry-run',
          hint: '只读读取无副作用，无需 --dry-run；直接去掉该参数',
        },
      },
    });

    const rawIds = [...(a['message-id'] || []), ...(a['msg-id'] || [])];
    const ids = normalizeMessageIds(rawIds);
    if (rawIds.length === 0) {
      throw new CliErr('E_MISSING_ARG', 'read message 缺少 --message-id（可重复或逗号分隔，1-50 条）', {
        hint: READ_MESSAGE_USAGE,
      });
    }
    if (ids.length === 0) {
      throw new CliErr('E_BAD_VALUE', '--message-id 不能为空', { hint: '请传入至少一个非空消息 id' });
    }
    if (ids.length > MAX_MGET_IDS) {
      throw new CliErr('E_TOO_MANY_IDS', `read message 单次最多 ${MAX_MGET_IDS} 条消息 id（收到 ${ids.length} 条，不截断）`, {
        hint: `请分批读取（每批 ≤ ${MAX_MGET_IDS} 条）后合并结果`,
      });
    }
    const bin = resolveBin(a, io.env);
    const res = await mgetMessagesDetailed({
      msgIds: ids,
      withReactions: a['with-reactions'] === true,
      withThreads: a['with-threads'] === true,
      bin,
      ...timeoutOpt(io),
    });

    if (res.ok === false) {
      const env = {
        ok: false,
        command,
        code: res.code,
        message: res.message,
        ...(res.hint ? { hint: res.hint } : {}),
        raw: res.raw ?? '',
        data: res.data ?? null,
        argv: res.argv ?? [],
      };
      emitErrorEnvelope(io, env, json);
      return res.exit ?? 3;
    }

    const messages = Array.isArray(res.messages) ? res.messages : [];
    const requestedIds = Array.isArray(res.requestedIds) ? res.requestedIds : ids;
    const foundIds = Array.isArray(res.foundIds) ? res.foundIds : [];
    const missingMessageIds = Array.isArray(res.missingMessageIds) ? res.missingMessageIds : [];
    const failures = Array.isArray(res.failures) ? res.failures : [];
    const base = {
      command,
      requested: res.requested ?? requestedIds.length,
      requestedIds,
      count: messages.length,
      foundCount: foundIds.length,
      partial: missingMessageIds.length > 0,
      missingMessageIds,
      complete: res.complete ?? null,
      messagesComplete: res.messagesComplete ?? null,
      failedCount: res.failedCount ?? null,
      failures,
      notFoundMessageIds: Array.isArray(res.notFoundMessageIds) ? res.notFoundMessageIds : [],
      messages,
      argv: res.argv,
    };

    // 判定顺序：先用 assessMget（D 核心语义）区分「显式缺失已解释」与真正不完整；
    // 真实混合形状（1 命中 + 1 显式缺失）不算 incomplete，单显式缺失落 E_MESSAGE_NOT_FOUND。
    if (assessMget(res).incomplete) {
      const env = {
        ok: false,
        ...base,
        code: 'E_READ_INCOMPLETE',
        message: `消息读取不完整（complete=${String(res.complete)}，messagesComplete=${String(res.messagesComplete)}，failedCount=${String(res.failedCount)}，failures=${failures.length}）：已返回 ${messages.length} 条，不能据此断定未返回的消息不存在`,
        hint: '读取结果不完整：请重试或分批读取后复核；不要把缺失消息当作 notFound / absent',
      };
      emitErrorEnvelope(io, env, json);
      return 1;
    }

    if (base.foundCount === 0) {
      const env = {
        ok: false,
        ...base,
        code: 'E_MESSAGE_NOT_FOUND',
        message: `未找到任何请求的消息（共 ${base.requested} 条）`,
        hint: '核对 --message-id 是否正确；消息可能已撤回或不在当前账号可读范围',
      };
      emitErrorEnvelope(io, env, json);
      return 1;
    }

    emitEnvelope(io, { ok: true, ...base }, json);
    if (base.partial) {
      io.stderr(`[dws-hub ${command}] ✓ 命中 ${base.foundCount}/${base.requested} 条；未找到：${missingMessageIds.join(', ')}\n`);
    } else {
      io.stderr(`[dws-hub ${command}] ✓ 命中 ${base.foundCount}/${base.requested} 条\n`);
    }
    return 0;
  } catch (e) {
    return emitFailure(io, command, e, json);
  }
}

/** 别名：`dws-hub read messages` 与 `read message` 同一实现。 */
export const runReadMessages = runReadMessage;

/* ══ recall（默认预览，--yes 才执行） ════════════════════════════════════════ */

const RECALL_USAGE = '用法：dws-hub recall --message-id <id> [--conversation-id <cid>] [--yes] [--dry-run] [--json] [--bin dws]';
const RECALL_PREVIEW_HINT = '未执行撤回；确认无误后加 --yes 才会真正撤回。内容/格式错误优先用 dws-hub edit（保留引用链）；recall 只用于确实必须收回的消息。';

/**
 * `dws-hub recall` 入口。
 *
 * @param {string[]} argv `recall` 之后的参数
 * @param {{stdout?:object|Function, stderr?:object|Function, env?:object, timeoutMs?:number}} [io]
 * @returns {Promise<number>} 退出码（不调用 process.exit）
 */
export async function runRecall(argv = [], ioIn = {}) {
  const io = normalizeIo(ioIn);
  const command = 'recall';
  const args = Array.isArray(argv) ? argv : [];
  const json = args.includes('--json');
  try {
    const a = parseFlags(args, {
      valueFlags: ['conversation-id', 'bin'],
      multiFlags: ['message-id', 'msg-id'],
      boolFlags: ['yes', 'dry-run', 'json'],
      missingValue: {
        'conversation-id': {
          code: 'E_BAD_VALUE',
          message: '--conversation-id 不能为空（缺少取值）',
          hint: '需 cid 开头的 openConversationId（可从 read chat / read message 的 conversationId 取）；或省略该参数',
        },
      },
      rejectFlags: {
        'message-ids': {
          code: 'E_UNKNOWN_ARG',
          message: 'recall 不支持 --message-ids（一次只撤回一条）',
          hint: '一次只撤回一条：用 --message-id <id>',
        },
        force: {
          code: 'E_UNKNOWN_ARG',
          message: 'recall 不提供 --force 绕过参数',
          hint: '请核对预览内容后用 --yes 执行；内容错误优先用 dws-hub edit',
        },
      },
    });

    const rawIds = [...(a['message-id'] || []), ...(a['msg-id'] || [])];
    const ids = normalizeMessageIds(rawIds);
    if (rawIds.length === 0) {
      throw new CliErr('E_MISSING_ARG', 'recall 缺少 --message-id', { hint: RECALL_USAGE });
    }
    if (ids.length === 0) {
      throw new CliErr('E_BAD_VALUE', '--message-id 不能为空', { hint: '请传入一个非空消息 id' });
    }
    if (ids.length > 1) {
      throw new CliErr('E_CONFLICT', `recall 一次只能撤回一条消息（收到 ${ids.length} 个不同 id）`, {
        hint: '一次只撤回一条：请只保留一个 --message-id',
      });
    }
    const msgId = ids[0];

    let userCid = null;
    if ('conversation-id' in a) {
      const cid = String(a['conversation-id'] ?? '').trim();
      if (cid === '') {
        throw new CliErr('E_BAD_VALUE', '--conversation-id 不能为空', {
          hint: '需 cid 开头的 openConversationId；或省略该参数',
        });
      }
      if (!isConversationId(cid)) {
        throw new CliErr('E_BAD_VALUE', `--conversation-id 形态非法：${cid}（需 cid 开头的 openConversationId）`, {
          hint: '要 openConversationId（cid 开头），可从 read chat / read message 的 conversationId 取；不解析群名/人名',
        });
      }
      userCid = cid;
    }
    const yes = a.yes === true;
    const dryRun = a['dry-run'] === true;
    const bin = resolveBin(a, io.env);

    // 必做只读预检（预览与执行都做；只 spawn mget，不 spawn recall）
    const pre = await mgetMessagesDetailed({
      msgIds: [msgId],
      withReactions: false,
      withThreads: false,
      bin,
      ...timeoutOpt(io),
    });
    if (pre.ok === false) {
      const env = {
        ok: false,
        command,
        messageId: msgId,
        ...(userCid ? { conversationId: userCid } : {}),
        code: pre.code,
        message: pre.message,
        ...(pre.hint ? { hint: pre.hint } : {}),
        raw: pre.raw ?? '',
        data: pre.data ?? null,
        argv: pre.argv ?? [],
      };
      emitErrorEnvelope(io, env, json);
      return pre.exit ?? 3;
    }

    const foundMessage = findMessageById(pre.messages, msgId);
    if (!foundMessage) {
      if (assessMget(pre).incomplete) {
        const env = {
          ok: false,
          command,
          messageId: msgId,
          ...(userCid ? { conversationId: userCid } : {}),
          code: 'E_READ_INCOMPLETE',
          message: '撤回前读取消息不完整，无法确认消息存在（未执行撤回）',
          hint: '读取结果不完整：不能据此断定消息不存在；请重试读取后再决定是否撤回',
          complete: pre.complete ?? null,
          messagesComplete: pre.messagesComplete ?? null,
          failedCount: pre.failedCount ?? null,
          failures: Array.isArray(pre.failures) ? pre.failures : [],
          raw: pre.raw ?? '',
          data: pre.data ?? null,
          argv: pre.argv ?? [],
        };
        emitErrorEnvelope(io, env, json);
        return 1;
      }
      const env = {
        ok: false,
        command,
        messageId: msgId,
        ...(userCid ? { conversationId: userCid } : {}),
        code: 'E_MESSAGE_NOT_FOUND',
        message: `未找到消息 ${msgId}（未执行撤回）`,
        hint: '核对 --message-id 是否正确；消息可能已撤回（不会冒充已撤回，也不会重复撤回）',
        raw: pre.raw ?? '',
        data: pre.data ?? null,
        argv: pre.argv ?? [],
      };
      emitErrorEnvelope(io, env, json);
      return 1;
    }

    const foundCid = pickStr(foundMessage.conversationId, foundMessage.openConversationId, foundMessage.conversation_id);
    const preview = {
      messageId: pickStr(foundMessage.messageId, foundMessage.openMessageId, foundMessage.msgId) ?? msgId,
      conversationId: foundCid ?? userCid ?? null,
      sender: foundMessage.sender ?? foundMessage.senderName ?? null,
      text: truncateText(foundMessage.text ?? '', 200),
      createTime: foundMessage.createTime ?? foundMessage.create_time ?? null,
    };

    if (userCid && foundCid && String(foundCid) !== userCid) {
      const env = {
        ok: false,
        command,
        messageId: msgId,
        conversationId: userCid,
        messageConversationId: foundCid,
        code: 'E_CONVERSATION_MISMATCH',
        message: `--conversation-id（${userCid}）与消息所属会话（${foundCid}）不一致，未执行撤回`,
        hint: '核对 --conversation-id（cid），或省略该参数',
        preview,
        raw: pre.raw ?? '',
        data: pre.data ?? null,
        argv: pre.argv ?? [],
      };
      emitErrorEnvelope(io, env, json);
      return 1;
    }

    const resolvedCid = userCid ?? preview.conversationId ?? null;
    // 用户未给 --conversation-id 时 argv 不带该 flag（不把消息自带会话悄悄塞进执行命令）
    const recallArgv = buildRecallArgs({ msgId, conversationId: userCid || undefined });

    if (!yes || dryRun) {
      const env = {
        ok: true,
        command,
        messageId: msgId,
        conversationId: resolvedCid,
        dryRun: true,
        executed: false,
        preview,
        argv: recallArgv,
        hint: RECALL_PREVIEW_HINT,
      };
      emitEnvelope(io, env, json);
      const dryRunNote = yes && dryRun ? '（同时给了 --yes 与 --dry-run：dry-run 优先，未执行撤回）' : '';
      io.stderr([
        `[dws-hub ${command}] 预览（未执行撤回）${dryRunNote}：消息 ${preview.messageId} · 会话 ${resolvedCid ?? '（未知）'} · 发送人 ${preview.sender ?? '（未知）'} · 时间 ${preview.createTime ?? '（未知）'}`,
        `  内容：${preview.text}`,
        `  将执行：${bin} ${recallArgv.join(' ')}`,
        `  提示：${RECALL_PREVIEW_HINT}`,
      ].join('\n') + '\n');
      return 0;
    }

    // 真执行（--yes 且非 --dry-run）
    const r = await dwsJson(recallArgv, { bin, ...timeoutOpt(io) });
    if (!r.ok) {
      const f = classifyDwsFailure(r);
      const env = {
        ok: false,
        command,
        messageId: msgId,
        conversationId: resolvedCid,
        dryRun: false,
        code: f.code,
        message: f.message,
        ...(f.hint ? { hint: f.hint } : {}),
        preview,
        data: r.data ?? null,
        raw: r.raw ?? '',
        argv: recallArgv,
      };
      emitErrorEnvelope(io, env, json);
      return f.exit ?? 3;
    }

    let vp;
    try {
      vp = await verifyMessagePresence({ messageId: msgId, bin, ...timeoutOpt(io) });
    } catch (e) {
      vp = { verified: false, state: 'unknown', complete: null, detail: { error: e?.message || String(e) } };
    }
    const state = vp?.state === 'present' || vp?.state === 'absent' ? vp.state : 'unknown';
    const verify = { verified: state === 'absent', state, complete: vp?.complete ?? null };

    emitEnvelope(io, {
      ok: true,
      command,
      messageId: msgId,
      conversationId: resolvedCid,
      dryRun: false,
      executed: true,
      preview,
      verify,
      data: r.data ?? null,
      raw: r.raw ?? '',
      argv: recallArgv,
    }, json);

    if (state === 'absent') {
      io.stderr(`[dws-hub ${command}] ✓ 已撤回 ${msgId}（读回确认已不可见）\n`);
    } else if (state === 'present') {
      io.stderr(`[dws-hub ${command}] ⚠️ 撤回回执成功但读回仍可见（可能延迟），勿重复撤回，稍后用 read message 复核\n`);
    } else {
      io.stderr(`[dws-hub ${command}] ⚠️ 撤回回执成功但读回未能确认（可能延迟）；请稍后用 read message 复核，勿重复撤回\n`);
    }
    return 0;
  } catch (e) {
    return emitFailure(io, command, e, json);
  }
}

/* ══ forward（默认真转发；--dry-run 零 spawn） ═══════════════════════════════ */

const FORWARD_USAGE = '用法：dws-hub forward --message-id <id> --from-conversation-id <srcCid> --to-conversation-id <destCid> [--uuid <k>] [--no-verify] [--dry-run] [--json] [--bin dws]';

/**
 * forward 失败分类（脱敏）：保留 code/exit/message/hint，但**不**把 raw/data 或原始响应片段
 * 带进信封/文案（forward 响应可能回显源消息正文）。message 只取 error.message 或通用描述。
 */
function sanitizeForwardFailure(r) {
  const f = classifyDwsFailure(r);
  const err = r?.data?.error;
  const type = err && typeof err === 'object' ? err.type : null;
  const errMsg = typeof err === 'string'
    ? err
    : (typeof err?.message === 'string' ? err.message : '');
  let message = 'dws 调用失败（已省略原始响应）';
  if (type === 'spawn_error') {
    message = `无法启动 dws：${errMsg || 'spawn 失败'}`;
  } else if (type === 'timeout') {
    message = 'dws 调用超时';
  } else if (f.code === 'E_INTERNAL') {
    message = 'dws 转发输出不是合法 JSON（已省略原始响应）';
  } else if (f.code === 'E_AUTH') {
    message = `dws 判定鉴权/身份不可用${errMsg ? `：${errMsg.slice(0, 200)}` : ''}`;
  } else if (f.code === 'E_DWS_FAILED') {
    message = `dws 返回失败${errMsg ? `：${errMsg.slice(0, 300)}` : '（已省略原始响应）'}`;
  } else {
    message = f.message;
  }
  return { code: f.code, exit: f.exit, message, hint: f.hint ?? null };
}

function emitForwardFailure(io, json, {
  r, argv, msgId, srcConversationId, destConversationId, uuid,
}) {
  const f = sanitizeForwardFailure(r);
  const env = {
    ok: false,
    command: 'forward',
    dryRun: false,
    requestedMessageId: msgId,
    srcConversationId,
    destConversationId,
    requestedDestConversationId: destConversationId,
    uuid,
    code: f.code,
    message: f.message,
    ...(f.hint ? { hint: f.hint } : {}),
    argv,
  };
  emitErrorEnvelope(io, env, json);
  return f.exit ?? 3;
}

/**
 * `dws-hub forward` 入口。
 *
 * @param {string[]} argv `forward` 之后的参数
 * @param {{stdout?:object|Function, stderr?:object|Function, env?:object, timeoutMs?:number}} [io]
 * @returns {Promise<number>} 退出码（不调用 process.exit）
 */
export async function runForward(argv = [], ioIn = {}) {
  const io = normalizeIo(ioIn);
  const command = 'forward';
  const args = Array.isArray(argv) ? argv : [];
  const json = args.includes('--json');
  try {
    const a = parseFlags(args, {
      valueFlags: ['uuid', 'bin'],
      multiFlags: [
        'message-id', 'msg-id',
        'from-conversation-id', 'src-conversation-id',
        'to-conversation-id', 'dest-conversation-id',
      ],
      boolFlags: ['no-verify', 'dry-run', 'json'],
      rejectFlags: {
        'conversation-id': {
          code: 'E_UNKNOWN_ARG',
          message: 'forward 不支持 --conversation-id（有歧义）',
          hint: '请明确使用 --from-conversation-id <源会话> 与 --to-conversation-id <目标会话>',
        },
        yes: {
          code: 'E_UNKNOWN_ARG',
          message: 'forward 默认真转发，不接受 --yes',
          hint: 'forward 默认执行真转发；预览请用 --dry-run',
        },
      },
    });

    const msgAlias = collectAlias(a, ['message-id', 'msg-id'], '--message-id');
    const fromAlias = collectAlias(a, ['from-conversation-id', 'src-conversation-id'], '--from-conversation-id');
    const toAlias = collectAlias(a, ['to-conversation-id', 'dest-conversation-id'], '--to-conversation-id');

    if (!msgAlias.present) {
      throw new CliErr('E_MISSING_ARG', 'forward 缺少 --message-id', { hint: FORWARD_USAGE });
    }
    const msgId = msgAlias.value;
    if (msgId === '') {
      throw new CliErr('E_BAD_VALUE', '--message-id 不能为空', { hint: FORWARD_USAGE });
    }

    if (!fromAlias.present) {
      throw new CliErr('E_MISSING_ARG', 'forward 缺少 --from-conversation-id（源会话）', { hint: FORWARD_USAGE });
    }
    const srcConversationId = fromAlias.value;
    if (srcConversationId === '') {
      throw new CliErr('E_BAD_VALUE', '--from-conversation-id 不能为空', {
        hint: '要 openConversationId（cid 开头），可从 read chat / read message 的 conversationId 取',
      });
    }
    if (!isConversationId(srcConversationId)) {
      throw new CliErr('E_BAD_CONVERSATION_ID', `--from-conversation-id 形态非法：${srcConversationId}（需 cid 开头的 openConversationId）`, {
        hint: '要 openConversationId（cid 开头），可从 read chat / read message 的 conversationId 取；forward 不解析群名/人名',
      });
    }

    if (!toAlias.present) {
      throw new CliErr('E_MISSING_ARG', 'forward 缺少 --to-conversation-id（目标会话）', { hint: FORWARD_USAGE });
    }
    const destConversationId = toAlias.value;
    if (destConversationId === '') {
      throw new CliErr('E_BAD_VALUE', '--to-conversation-id 不能为空', {
        hint: '要 openConversationId（cid 开头），可从 read chat / read message 的 conversationId 取',
      });
    }
    if (!isConversationId(destConversationId)) {
      throw new CliErr('E_BAD_CONVERSATION_ID', `--to-conversation-id 形态非法：${destConversationId}（需 cid 开头的 openConversationId）`, {
        hint: '要 openConversationId（cid 开头），可从 read chat / read message 的 conversationId 取；forward 不解析群名/人名',
      });
    }

    let uuid;
    if ('uuid' in a) {
      const u = String(a.uuid ?? '').trim();
      if (u === '') {
        throw new CliErr('E_BAD_VALUE', '--uuid 不能为空', { hint: '省略 --uuid 将自动生成幂等键，或传入非空幂等键' });
      }
      uuid = u;
    } else {
      uuid = defaultForwardUuid();
    }

    const noVerify = a['no-verify'] === true;
    const dryRun = a['dry-run'] === true;
    const bin = resolveBin(a, io.env);
    const forwardArgv = buildForwardArgs({
      msgId, srcConversationId, destConversationId, uuid,
    });

    if (dryRun) {
      // 完全零 spawn（不调 mget/dws）
      emitEnvelope(io, {
        ok: true,
        command,
        dryRun: true,
        messageId: msgId,
        srcConversationId,
        destConversationId,
        uuid,
        argv: forwardArgv,
      }, json);
      io.stderr(`[dws-hub ${command}] 预览（未执行转发，零调用）：${bin} ${forwardArgv.join(' ')}\n  提示：forward 默认真转发（无需 --yes）；请核对 --from-conversation-id / --to-conversation-id / --message-id。\n`);
      return 0;
    }

    const r = await dwsJson(forwardArgv, { bin, ...timeoutOpt(io) });
    const hardFailure = r.parsed === false
      || r.data?.error?.type === 'spawn_error'
      || r.data?.error?.type === 'timeout';
    if (!r.ok && hardFailure) {
      return emitForwardFailure(io, json, {
        r, argv: forwardArgv, msgId, srcConversationId, destConversationId, uuid,
      });
    }

    const norm = normalizeIdempotent(r);
    const idempotentHit = norm.duplicated === true || norm.deduped === true
      || norm.idempotentHit === true || norm.data?.duplicated === true;
    if (idempotentHit) {
      emitEnvelope(io, {
        ok: true,
        command,
        dryRun: false,
        messageId: null,
        srcConversationId,
        destConversationId,
        requestedDestConversationId: destConversationId,
        uuid,
        idempotentHit: true,
        verify: { skipped: 'idempotent' },
        argv: forwardArgv,
      }, json);
      io.stderr(`[dws-hub ${command}] ✓ 幂等命中（同 uuid「${uuid}」已转发过，未重复转发、未读回）\n`);
      return 0;
    }
    if (!norm.ok) {
      return emitForwardFailure(io, json, {
        r: norm, argv: forwardArgv, msgId, srcConversationId, destConversationId, uuid,
      });
    }

    const extracted = extractForwardedMessage(norm);
    const forwardedMessageId = extracted.messageId ? extracted.messageId.trim() : null;
    const returnedCid = extracted.conversationId ? extracted.conversationId.trim() : null;

    if (returnedCid && returnedCid !== destConversationId) {
      const env = {
        ok: false,
        command,
        dryRun: false,
        code: 'E_FORWARD_DEST_MISMATCH',
        message: `转发返回的消息归属会话（${returnedCid}）与 --to-conversation-id（${destConversationId}）不一致`,
        hint: '核对 --to-conversation-id 是否为目标会话；返回消息不在目标会话，请勿当作成功转发',
        messageId: forwardedMessageId,
        srcConversationId,
        destConversationId: returnedCid,
        requestedDestConversationId: destConversationId,
        uuid,
        idempotentHit: false,
        argv: forwardArgv,
      };
      emitErrorEnvelope(io, env, json);
      return 1;
    }

    if (!forwardedMessageId) {
      emitEnvelope(io, {
        ok: true,
        command,
        dryRun: false,
        messageId: null,
        srcConversationId,
        destConversationId: returnedCid ?? destConversationId,
        requestedDestConversationId: destConversationId,
        uuid,
        idempotentHit: false,
        verify: { verified: false, reason: 'no_message_id' },
        argv: forwardArgv,
      }, json);
      io.stderr(`[dws-hub ${command}] ⚠️ 转发回执成功但未返回 messageId，无法读回校验；请用 read message 或 read chat 人工复核\n`);
      return 0;
    }

    if (noVerify) {
      emitEnvelope(io, {
        ok: true,
        command,
        dryRun: false,
        messageId: forwardedMessageId,
        srcConversationId,
        destConversationId: returnedCid ?? destConversationId,
        requestedDestConversationId: destConversationId,
        uuid,
        idempotentHit: false,
        verify: { skipped: 'no-verify' },
        argv: forwardArgv,
      }, json);
      io.stderr(`[dws-hub ${command}] ✓ 已转发 ${forwardedMessageId}（--no-verify 跳过读回）\n`);
      return 0;
    }

    // 读回校验（present / absent / unknown；读回异常不当作失败）
    let vp;
    try {
      vp = await verifyMessagePresence({ messageId: forwardedMessageId, bin, ...timeoutOpt(io) });
    } catch (e) {
      vp = { verified: false, state: 'unknown', complete: null, detail: { error: e?.message || String(e) } };
    }
    const vstate = vp?.state;
    const forwardSuccessBase = {
      ok: true,
      command,
      dryRun: false,
      messageId: forwardedMessageId,
      srcConversationId,
      destConversationId: returnedCid ?? destConversationId,
      requestedDestConversationId: destConversationId,
      uuid,
      idempotentHit: false,
      argv: forwardArgv,
    };
    if (vstate === 'present') {
      const detailCid = pickStr(vp?.detail?.conversationId);
      if (detailCid && detailCid !== destConversationId) {
        const env = {
          ok: false,
          command,
          dryRun: false,
          code: 'E_FORWARD_DEST_MISMATCH',
          message: `读回消息 ${forwardedMessageId} 归属会话（${detailCid}）与 --to-conversation-id（${destConversationId}）不一致`,
          hint: '核对 --to-conversation-id 是否为目标会话；读回命中但不在目标会话，不能算转发成功',
          messageId: forwardedMessageId,
          srcConversationId,
          destConversationId: detailCid,
          requestedDestConversationId: destConversationId,
          uuid,
          idempotentHit: false,
          verify: { verified: false, found: true, conversationId: detailCid },
          argv: forwardArgv,
        };
        emitErrorEnvelope(io, env, json);
        return 1;
      }
      if (!detailCid) {
        // 读回未携带 conversationId：不能声称已确认到达目标会话
        emitEnvelope(io, {
          ...forwardSuccessBase,
          verify: {
            verified: false,
            found: true,
            conversationId: null,
            reason: 'conversation_unknown',
          },
        }, json);
        io.stderr(`[dws-hub ${command}] ⚠️ 读回已定位 ${forwardedMessageId}，但读回未确认所属会话（conversationId 缺失），无法确认已到达目标会话 ${destConversationId}；请用 read message 复核\n`);
        return 0;
      }
      emitEnvelope(io, {
        ...forwardSuccessBase,
        verify: { verified: true, found: true, conversationId: destConversationId },
      }, json);
      io.stderr(`[dws-hub ${command}] ✓ 已转发 ${forwardedMessageId} → ${returnedCid ?? destConversationId}（读回已定位）\n`);
      return 0;
    }

    const verify = { verified: false, found: false, state: vstate === 'absent' ? 'absent' : 'unknown' };
    emitEnvelope(io, { ...forwardSuccessBase, verify }, json);
    io.stderr(`[dws-hub ${command}] ⚠️ 读回未定位（可能延迟），用 read message 复核：${forwardedMessageId}（state=${verify.state}）\n`);
    return 0;
  } catch (e) {
    return emitFailure(io, command, e, json);
  }
}

/* ══ send status（只读） ═════════════════════════════════════════════════════ */

const SEND_STATUS_USAGE = '用法：dws-hub send status --open-task-id <openTaskId> [--json] [--bin dws]';

/**
 * `dws-hub send status` 入口。
 *
 * @param {string[]} argv `send status` 之后的参数
 * @param {{stdout?:object|Function, stderr?:object|Function, env?:object, timeoutMs?:number}} [io]
 * @returns {Promise<number>} 退出码（不调用 process.exit）
 */
export async function runSendStatus(argv = [], ioIn = {}) {
  const io = normalizeIo(ioIn);
  const command = 'send.status';
  const args = Array.isArray(argv) ? argv : [];
  const json = args.includes('--json');
  try {
    const a = parseFlags(args, {
      valueFlags: ['open-task-id', 'bin'],
      boolFlags: ['json'],
      rejectFlags: {
        'dry-run': {
          code: 'E_UNKNOWN_ARG',
          message: 'send status 是只读命令，不支持 --dry-run',
          hint: '只读查询无副作用，无需 --dry-run；直接去掉该参数',
        },
        'task-id': {
          code: 'E_UNKNOWN_ARG',
          message: 'send status 不支持 --task-id（不设别名）',
          hint: '请用 --open-task-id <openTaskId>',
        },
      },
    });

    if (!('open-task-id' in a)) {
      throw new CliErr('E_MISSING_ARG', 'send status 缺少 --open-task-id', { hint: SEND_STATUS_USAGE });
    }
    const openTaskId = String(a['open-task-id'] ?? '').trim();
    if (openTaskId === '') {
      throw new CliErr('E_BAD_VALUE', '--open-task-id 不能为空', { hint: '请传入非空 openTaskId' });
    }
    const bin = resolveBin(a, io.env);
    const dwsArgv = buildSendStatusArgs({ openTaskId });
    const r = await dwsJson(dwsArgv, { bin, ...timeoutOpt(io) });
    if (!r.ok) {
      const f = classifyDwsFailure(r);
      const env = {
        ok: false,
        command,
        openTaskId,
        code: f.code,
        message: f.message,
        ...(f.hint ? { hint: f.hint } : {}),
        raw: r.raw ?? '',
        data: r.data ?? null,
        argv: dwsArgv,
      };
      emitErrorEnvelope(io, env, json);
      return f.exit ?? 3;
    }

    const payload = r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : {};
    const messageRef = payload.messageRef ?? payload.data?.messageRef ?? payload.result?.messageRef ?? null;
    const messageId = messageRef?.openMessageId ?? messageRef?.messageId
      ?? payload.result?.openMessageId ?? payload.result?.messageId
      ?? payload.data?.result?.openMessageId ?? payload.data?.result?.messageId
      ?? payload.openMessageId ?? payload.data?.openMessageId
      ?? null;
    const conversationId = messageRef?.openConversationId ?? messageRef?.conversationId
      ?? payload.result?.openConversationId ?? payload.result?.conversationId
      ?? payload.data?.result?.openConversationId ?? payload.data?.result?.conversationId
      ?? payload.openConversationId ?? payload.data?.openConversationId
      ?? null;
    // sendStatus 只做字段投影（不造布尔）；查询成功即 exit 0，即使 sendStatus 表示失败
    const sendStatus = payload.result?.sendStatus ?? payload.result?.status
      ?? payload.sendStatus ?? payload.status
      ?? payload.data?.result?.sendStatus ?? payload.data?.result?.status
      ?? payload.data?.status ?? payload.data?.sendStatus
      ?? null;
    const nextActions = payload.nextActions ?? payload.data?.nextActions ?? payload.result?.nextActions ?? null;
    const result = payload.result ?? payload.data?.result ?? null;

    emitEnvelope(io, {
      ok: true,
      command,
      openTaskId,
      messageId,
      conversationId,
      messageRef,
      sendStatus,
      result,
      nextActions,
      raw: r.raw ?? '',
      data: payload,
    }, json);
    io.stderr(`[dws-hub ${command}] ✓ 已查询发送状态${sendStatus !== null ? `（sendStatus=${sendStatus}）` : ''}\n`);
    return 0;
  } catch (e) {
    return emitFailure(io, command, e, json);
  }
}
