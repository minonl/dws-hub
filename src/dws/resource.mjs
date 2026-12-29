/**
 * resource.mjs —— 消息资源（图片/媒体/文件）列举与下载（dws-hub P0）
 *
 * 设计事实（已实测 dws v1.0.69）：
 *   · `chat +messages-mget --msg-ids <id> [--no-reactions --no-threads] --format json`
 *     返回顶层 `{messages:[{messageId,conversationId,text,resourceRefs,...}], failures, failedCount, complete}`；
 *   · `resourceRefs[]` 每项形如：
 *     `{resourceId, resourceIdType, type, download:{shortcut, arguments:{message-id, open-conversation-id,
 *       resource-id, type}, ready, missing}}`；
 *   · `chat +messages-resource-download --type <mediaId|fileId|image|file> --resource-id <id>
 *       --message-id <mid> --open-conversation-id <cid> --output <相对文件路径含文件名>
 *       [--overwrite] --format json`
 *     **--output 必须是含文件名的相对文件路径**（只传目录会失败；dws 自己拒绝绝对路径与 `..`）；
 *     默认不覆盖，只有 `--overwrite` 才覆盖；安全契约 read/not_required → **不传 `--yes`**；
 *     成功 JSON 含 `localPath, messageId, messageVerified, resourceId, resourceType, sizeBytes`。
 *
 * 约定：
 *   · 下载是显式本地操作，默认真下载；只认显式 `--dry-run` 预览（不 spawn 下载、不写盘）；
 *   · 路径安全由 hub 侧复核（相对、无 `..`/`~`/反斜杠/控制字符、解析后不出 cwd、
 *     已存在父目录 realpath 不得经符号链接逃出 cwd）；
 *   · 成功判定 = dws 成功信封 + hub 亲自 stat 目标文件（不存在或 size<=0 → E_DOWNLOAD_VERIFY，防假成功）。
 */
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

/** 支持的资源类型（与 dws `--type` 对齐）。 */
export const RESOURCE_TYPES = ['mediaId', 'fileId', 'image', 'file'];

/* ══ dws 调用（自带 cwd 支持的最小 JSON 解析；语义对齐 dws.mjs.dwsJson） ══════════ */

const PAYLOAD_KEYS = [
  'messages', 'conversations', 'chats', 'data', 'result', 'ok', 'success', 'outcome',
  'error', 'authenticated', 'token_valid', 'users', 'records', 'tasks', 'files', 'events',
  'agenda', 'calendar', 'todos', 'contacts', 'content',
  'openDingId', 'openTaskId', 'messageId', 'eventId', 'taskId', 'userId', 'conversationId',
  'localPath', 'messageVerified', 'sizeBytes', 'resourceType', 'resourceRefs', 'failedCount',
];

function looksLikeLogRecord(v) {
  const hasLevel = typeof v.level === 'string' || typeof v.logLevel === 'string' || typeof v.severity === 'string';
  if (!hasLevel) return false;
  return 'msg' in v || 'message' in v || 'err' in v || 'error' in v
    || 'time' in v || 'ts' in v || 'timestamp' in v || 'caller' in v;
}

function looksLikePayload(v) {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  if (looksLikeLogRecord(v)) return false;
  return Object.keys(v).some((k) => PAYLOAD_KEYS.includes(k));
}

/** 解析 dws 输出：整段 JSON 优先（stdout → stderr），再逐行倒序兜底（仅业务信封形状）。 */
function parseDwsOutput(out, err) {
  const sources = [String(out || ''), String(err || '')].filter((s) => s.trim());
  for (const s of sources) {
    try {
      const v = JSON.parse(s.trim());
      if (looksLikePayload(v)) return { data: v, raw: s.trim(), parsed: true };
    } catch { /* 试下一种 */ }
  }
  for (const s of sources) {
    const lines = s.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const v = JSON.parse(line);
        if (looksLikePayload(v)) return { data: v, raw: s.trim(), parsed: true };
      } catch { /* 继续往上找 */ }
    }
  }
  const noise = (out && String(out).trim()) || (err && String(err).trim()) || '';
  return { data: { _raw: noise.slice(0, 400) }, raw: noise, parsed: false };
}

function hasErrorEnvelope(data) {
  const e = data?.error;
  if (e == null) return false;
  if (typeof e === 'string') return e.trim() !== '';
  if (Array.isArray(e)) return e.length > 0;
  return typeof e === 'object' && Object.keys(e).length > 0;
}

/** 超时后先温和 SIGTERM（让 Node 包装器转发给 detached vendor 子进程），~2s 未退再 SIGKILL。 */
const KILL_GRACE_MS = 2000;
/** 资源类 dws 调用默认超时：至少 5 分钟（文件传输可能很慢）。 */
const DEFAULT_TIMEOUT_MS = 300_000;

/**
 * 调 dws 并解析 JSON（支持 cwd；不修改 dws.mjs）。
 *
 * 超时处理：先 `SIGTERM`（给 detached vendor 包装器转发机会），等待 `KILL_GRACE_MS`（2s）
 * 仍未退出则 `SIGKILL`；promise 只 resolve 一次（错误 type 恒为 `timeout` → E_INTERNAL/exit5）。
 *
 * @returns {Promise<{ok:boolean, data:object, raw:string, code:number|null, parsed:boolean}>}
 */
function invokeDwsJson(args, { bin = 'dws', cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, args, { shell: false, cwd });
    } catch (e) {
      resolvePromise({ ok: false, data: { error: { type: 'spawn_error', message: String(e?.message || e) } }, raw: '', code: null, parsed: false });
      return;
    }
    let out = '', err = '', done = false;
    let timer = null;
    let killTimer = null;
    const timeoutResult = () => ({
      ok: false, data: { error: { type: 'timeout' } }, raw: out || err, code: null, parsed: false,
    });
    const settle = (res) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise(res);
    };
    timer = setTimeout(() => {
      if (done) return;
      try { child.kill('SIGTERM'); } catch { /* noop */ }
      killTimer = setTimeout(() => {
        if (done) return;
        try { child.kill('SIGKILL'); } catch { /* noop */ }
        settle(timeoutResult());
      }, KILL_GRACE_MS);
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      if (done) return;
      // 超时后 child 再报错/退出：仍按 timeout 收口，不翻成 spawn_error
      if (timer && killTimer) { settle(timeoutResult()); return; }
      settle({ ok: false, data: { error: { type: 'spawn_error', message: String(e?.message || e) } }, raw: '', code: null, parsed: false });
    });
    child.on('close', (code) => {
      if (done) return;
      // 已触发超时（如收到 SIGTERM 后退出）：一律按 timeout 收口，绝不把半截输出当成功
      if (killTimer) { settle(timeoutResult()); return; }
      const { data, raw, parsed } = parseDwsOutput(out, err);
      const ok = code === 0 && parsed
        && !(data && (data.ok === false || data.success === false || data.outcome === 'failure'))
        && !hasErrorEnvelope(data);
      settle({ ok, data, raw, code, parsed });
    });
  });
}

/** dws 失败分类：3 业务失败 / 4 鉴权 / 5 未预期（spawn/超时/非 JSON）。 */
export function classifyDwsFailure(r) {
  const d = r && typeof r.data === 'object' && r.data ? r.data : {};
  const type = d?.error?.type || null;
  const raw = String(r?.raw || '');
  let errJson = '';
  try { errJson = JSON.stringify(d?.error ?? d ?? ''); } catch { errJson = ''; }
  const hay = `${raw} ${errJson}`;
  if (type === 'spawn_error') {
    return { code: 'E_INTERNAL', exit: 5, message: `无法启动 dws：${d?.error?.message || 'spawn 失败'}`, hint: '检查 --bin / DWS_BIN / PATH 是否指向可执行的 dws' };
  }
  if (type === 'timeout') {
    return { code: 'E_INTERNAL', exit: 5, message: 'dws 调用超时', hint: '稍后重试或检查 dws 可用性' };
  }
  if (d._raw !== undefined || r?.parsed === false) {
    return {
      code: 'E_INTERNAL', exit: 5,
      message: `dws 输出不是合法 JSON：${String(d._raw ?? raw).slice(0, 200)}`,
      hint: '用 --bin 确认 dws 版本/输出格式（本 CLI 需要 JSON 信封）',
    };
  }
  if (d?.error?.category === 'auth'
    || /unauthorized|401|403|forbidden|invalid[\s_-]?token|token[\s_-]?(?:expired|invalid)|not logged in|请先登录|鉴权|未授权|授权失效|登录态失效|无权限/i.test(hay)) {
    return {
      code: 'E_AUTH', exit: 4,
      message: `dws 判定鉴权/身份不可用：${hay.trim().slice(0, 200)}`,
      hint: '检查 dws 登录态（dws auth status）',
    };
  }
  return { code: 'E_DWS_FAILED', exit: 3, message: `dws 返回失败：${hay.trim().slice(0, 300)}` };
}

/* ══ resourceRefs 解析与选择 ══════════════════════════════════════════════════ */

function asStr(v) {
  if (v === undefined || v === null) return null;
  const s = String(v);
  return s === '' ? null : s;
}

/**
 * 从消息对象提取并归一 `resourceRefs`。
 *
 * 归一字段：`{index, resourceId, type, resourceIdType, messageId, conversationId, ready, download, raw}`。
 * `download.arguments` 里的 `message-id` / `open-conversation-id` / `resource-id` / `type`
 * 会在顶层字段缺失时被继承（同一资源可能来自转发/其它消息上下文）。
 *
 * @param {object|null} message mget 返回的单条消息
 * @returns {Array<object>}
 */
export function extractResourceRefs(message) {
  const list = message?.resourceRefs ?? message?.data?.resourceRefs ?? message?.result?.resourceRefs;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (!raw || typeof raw !== 'object') continue;
    const dl = raw.download && typeof raw.download === 'object' ? raw.download : null;
    const args = dl && dl.arguments && typeof dl.arguments === 'object' ? dl.arguments : {};
    const resourceId = asStr(
      raw.resourceId ?? raw.resource_id ?? raw.resource?.resourceId ?? args['resource-id'] ?? args.resourceId,
    );
    const resourceIdType = asStr(
      raw.resourceIdType ?? raw.resource_id_type ?? args.resourceIdType ?? args.type,
    );
    const type = asStr(raw.type ?? resourceIdType ?? args.type);
    const messageId = asStr(
      args['message-id'] ?? args.messageId ?? raw.messageId ?? raw.message_id,
    );
    const conversationId = asStr(
      args['open-conversation-id'] ?? args.openConversationId
        ?? raw.conversationId ?? raw.openConversationId ?? raw.conversation_id,
    );
    let ready = null;
    if (typeof dl?.ready === 'boolean') ready = dl.ready;
    else if (typeof raw.ready === 'boolean') ready = raw.ready;
    out.push({
      index: i,
      resourceId,
      type,
      resourceIdType,
      messageId,
      conversationId,
      ready,
      download: dl,
      raw,
    });
  }
  return out;
}

/** 候选摘要（错误信封 candidates 形状）。 */
function candidateOf(ref) {
  return {
    resourceId: ref?.resourceId ?? null,
    type: ref?.type ?? null,
    resourceIdType: ref?.resourceIdType ?? null,
  };
}

/**
 * 选择要下载的资源（**绝不猜**）：
 *   · 给了 resourceId → 命中 ref 则返回该 ref；未命中返回合成 ref（resourceId + type:null）；
 *   · 未给 resourceId：0 → E_NO_RESOURCE(1)；1 → 选中；>1 → E_AMBIGUOUS_RESOURCE(2)+candidates。
 *
 * @param {Array<object>} refs extractResourceRefs 的结果
 * @param {string|null} resourceId
 * @returns {{ok:true, ref:object, typeSource:'ref'|null, fromRefs:boolean}
 *          |{ok:false, code:string, exit:number, message:string, hint?:string, candidates?:Array<object>}}
 */
export function resolveResourceSelection(refs = [], resourceId = null) {
  const list = Array.isArray(refs) ? refs : [];
  if (resourceId !== undefined && resourceId !== null && String(resourceId).trim() !== '') {
    const wanted = String(resourceId);
    const hit = list.find((r) => r && r.resourceId === wanted) || null;
    if (hit) {
      return { ok: true, ref: hit, typeSource: hit.type ? 'ref' : null, fromRefs: true };
    }
    return {
      ok: true,
      ref: {
        index: -1, resourceId: wanted, type: null, resourceIdType: null,
        messageId: null, conversationId: null, ready: null, download: null, raw: null,
      },
      typeSource: null,
      fromRefs: false,
    };
  }
  if (list.length === 0) {
    return {
      ok: false, code: 'E_NO_RESOURCE', exit: 1,
      message: '该消息没有可下载的资源（resourceRefs 为空）',
      hint: '确认消息是否含图片/文件；也可直接给 --resource-id 指定资源',
    };
  }
  if (list.length > 1) {
    return {
      ok: false, code: 'E_AMBIGUOUS_RESOURCE', exit: 2,
      message: `该消息含 ${list.length} 个资源，无法自动选择（拒绝猜测）`,
      hint: '用 --resource-id 指定要下载的资源；或用 read resources --list 查看全部',
      candidates: list.map(candidateOf),
    };
  }
  const ref = list[0];
  return { ok: true, ref, typeSource: ref?.type ? 'ref' : null, fromRefs: true };
}

/** 资源列表条目（干净字段，供 `--list` 输出）。 */
export function listResources(refs = []) {
  const list = Array.isArray(refs) ? refs : [];
  return list.map((r, i) => ({
    index: Number.isInteger(r?.index) ? r.index : i,
    resourceId: r?.resourceId ?? null,
    type: r?.type ?? null,
    resourceIdType: r?.resourceIdType ?? null,
    ready: r?.ready ?? null,
  }));
}

/* ══ 路径安全 ══════════════════════════════════════════════════════════════ */

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const PATH_HINT = '只允许工作目录内的相对路径（禁止绝对路径 / ~ / 反斜杠 / .. 段 / 控制字符）';

function pathError(message, hint = PATH_HINT) {
  return { ok: false, code: 'E_BAD_OUTPUT_PATH', message, hint };
}

function toPosix(p) {
  return sep === '/' ? p : p.split(sep).join('/');
}

function isOutsideRel(rel) {
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function isInsideReal(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return rel === '' || !isOutsideRel(rel);
}

function nearestExisting(pathAbs) {
  let cur = pathAbs;
  for (let i = 0; i < 64; i += 1) {
    try {
      lstatSync(cur);
      return cur;
    } catch { /* ENOENT：继续往上 */ }
    const parent = dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
  return cur;
}

/** 已存在祖先（含自身）必须真实位于 cwd 内，且必须是目录。 */
function checkExistingAncestor(targetAbs, cwdReal) {
  const existing = nearestExisting(targetAbs);
  let real;
  try {
    real = realpathSync(existing);
  } catch {
    return { ok: false, message: '输出路径经过失效的符号链接，拒绝使用' };
  }
  if (!isInsideReal(cwdReal, real)) {
    return {
      ok: false,
      message: '输出路径的父目录经符号链接解析后越出工作目录（cwd）',
      hint: '不允许通过符号链接逃出 cwd',
    };
  }
  let st = null;
  try { st = statSync(existing); } catch { st = null; }
  if (st && !st.isDirectory()) {
    return { ok: false, message: '输出路径的父级/目标已存在但不是目录，拒绝使用' };
  }
  return { ok: true };
}

/**
 * 校验并解析「工作目录内相对路径」。
 *
 * 拒绝：非字符串 / 空 / 控制字符（含 NUL） / 反斜杠 / `~` 开头 / 绝对路径 /
 * 任何 `..` 段 / 解析后越出 cwd / 已存在父目录或目标的 realpath 经符号链接逃出 cwd。
 * `requireFile:true` 还要求路径含明确文件名（不能以 `/` 结尾，不能是 `.`/`./`），
 * 且目标不能是已存在目录。`requireFile:false` 用于输出目录（`.` 合法）。
 *
 * @returns {{ok:true, rel:string, abs:string, cwd:string}|{ok:false, code:string, message:string, hint:string}}
 */
export function validateRelativePath(p, { cwd = process.cwd(), requireFile = true } = {}) {
  if (typeof p !== 'string') return pathError('输出路径必须是字符串');
  if (p === '' || p.trim() === '') return pathError('输出路径不能为空');
  if (CONTROL_RE.test(p)) return pathError('输出路径含控制字符/NUL，拒绝使用');
  if (p.includes('\\')) return pathError('输出路径不允许反斜杠（\\）');
  if (p.startsWith('~')) return pathError('输出路径不允许 ~ 展开，请写工作目录内相对路径');
  if (isAbsolute(p) || /^[A-Za-z]:/.test(p)) return pathError(`输出路径必须是相对路径：${p}`);

  const rawSegs = p.split('/');
  if (rawSegs.some((s) => s === '..')) return pathError('输出路径不允许包含 .. 段（防逃出工作目录）');
  if (requireFile) {
    if (p.endsWith('/')) return pathError('输出路径必须包含文件名（不能以 / 结尾）');
    const lastSeg = rawSegs[rawSegs.length - 1];
    if (lastSeg === '' || lastSeg === '.' || lastSeg === '..') {
      return pathError('输出路径必须包含文件名（不能指向目录本身）');
    }
  }

  const absCwd = resolve(cwd);
  const abs = resolve(absCwd, p);
  const rel = relative(absCwd, abs);
  if (isOutsideRel(rel)) return pathError('输出路径越出工作目录（cwd）');
  if (requireFile && rel === '') return pathError('输出路径必须包含文件名（不能指向工作目录本身）');

  let cwdReal;
  try { cwdReal = realpathSync(absCwd); } catch { cwdReal = absCwd; }

  if (requireFile) {
    const parentCheck = checkExistingAncestor(dirname(abs), cwdReal);
    if (!parentCheck.ok) return pathError(parentCheck.message, parentCheck.hint || PATH_HINT);
    let lst = null;
    try { lst = lstatSync(abs); } catch { lst = null; }
    if (lst) {
      let realTarget;
      try {
        realTarget = realpathSync(abs);
      } catch {
        return pathError('目标路径是失效的符号链接，拒绝写入');
      }
      if (!isInsideReal(cwdReal, realTarget)) {
        return pathError('目标路径（符号链接）指向工作目录外，拒绝写入');
      }
      let stTarget = null;
      try { stTarget = statSync(abs); } catch { stTarget = null; }
      if (stTarget && stTarget.isDirectory()) {
        return pathError('输出路径指向已存在的目录，必须给出文件名');
      }
    }
  } else {
    const dirCheck = checkExistingAncestor(abs, cwdReal);
    if (!dirCheck.ok) return pathError(dirCheck.message, dirCheck.hint || PATH_HINT);
  }

  const relNorm = rel ? toPosix(rel) : '.';
  return { ok: true, rel: relNorm, abs, cwd: absCwd };
}

/* ══ 安全文件名（批量用） ═══════════════════════════════════════════════════ */

/**
 * 把任意字符串（resourceId 等）清洗成安全文件片段：
 * 非 `[A-Za-z0-9_-]` 一律折叠成 `_`，去首尾 `_`，限长；空结果回退 `res`。
 */
export function sanitizeFilenamePart(input, { maxLen = 32 } = {}) {
  let s = String(input ?? '').replace(/[^A-Za-z0-9_-]+/g, '_');
  s = s.replace(/^_+|_+$/g, '');
  s = s.replace(/_+/g, '_');
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen).replace(/_+$/g, '');
  return s || 'res';
}

/** 从 ref 的 fileName/name/resourceId 里提取安全扩展名；无扩展名 → `.bin`。 */
function resourceExtension(ref) {
  const candidates = [
    ref?.fileName, ref?.filename, ref?.name, ref?.resourceName,
    ref?.raw?.fileName, ref?.raw?.filename, ref?.raw?.name,
    ref?.raw?.resourceId, ref?.resourceId,
  ];
  for (const c of candidates) {
    if (!c) continue;
    const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(c));
    if (m) return `.${m[1].toLowerCase()}`;
  }
  return '.bin';
}

/**
 * 生成批量下载的安全文件名：`resource-<index+1>-<safeId><ext>`。
 * `used`（Set）用于同一批次去重（重名自动追加 `-2`、`-3`…）并就地登记。
 */
export function buildResourceFilename(ref, index = 0, used = new Set()) {
  const obj = typeof ref === 'string' ? { resourceId: ref } : (ref || {});
  const safeId = sanitizeFilenamePart(obj.resourceId);
  const ext = resourceExtension(obj);
  const base = `resource-${Number(index) + 1}-${safeId}`;
  let name = `${base}${ext}`;
  let n = 2;
  while (used.has(name)) {
    name = `${base}-${n}${ext}`;
    n += 1;
  }
  used.add(name);
  return name;
}

/* ══ dws argv 构造 ═════════════════════════════════════════════════════════ */

/**
 * 构造 `+messages-resource-download` argv（顺序固定；**绝不加 `--yes`**）。
 * 只有 overwrite=true 才追加 `--overwrite`；`--format json` 恒在末尾。
 */
export function buildResourceDownloadArgs({
  type, resourceId, messageId, conversationId, output, overwrite = false,
} = {}) {
  const need = { type, resourceId, messageId, conversationId, output };
  for (const [k, v] of Object.entries(need)) {
    if (v === undefined || v === null || String(v).trim() === '') {
      throw new Error(`buildResourceDownloadArgs：缺少 ${k}`);
    }
  }
  const args = [
    'chat', '+messages-resource-download',
    '--type', String(type),
    '--resource-id', String(resourceId),
    '--message-id', String(messageId),
    '--open-conversation-id', String(conversationId),
    '--output', String(output),
  ];
  if (overwrite) args.push('--overwrite');
  args.push('--format', 'json');
  return args;
}

/* ══ mget：按消息 id 取 message / resourceRefs ══════════════════════════════ */

function pickMessages(payload) {
  for (const key of ['messages']) {
    if (Array.isArray(payload?.[key])) return payload[key];
    if (Array.isArray(payload?.data?.[key])) return payload.data[key];
    if (Array.isArray(payload?.result?.[key])) return payload.result[key];
  }
  return [];
}

/**
 * 读取指定消息并解析 resourceRefs（`chat +messages-mget`）。
 *
 * @returns {Promise<object>} 成功：`{ok:true, message, messages, refs, failures, failedCount, complete, raw, data, argv}`；
 *   失败：`{ok:false, code, exit, message, hint?, detail?, raw?, data?, argv}`
 */
export async function fetchMessageResources({ messageId, bin = 'dws', cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!messageId) {
    return { ok: false, code: 'E_MISSING_ARG', exit: 2, message: 'fetchMessageResources：缺少 messageId' };
  }
  const argv = [
    'chat', '+messages-mget', '--msg-ids', String(messageId),
    '--no-reactions', '--no-threads', '--format', 'json',
  ];
  const r = await invokeDwsJson(argv, { bin, cwd, timeoutMs });
  if (!r.ok) {
    const f = classifyDwsFailure(r);
    return { ok: false, ...f, raw: r.raw ?? '', data: r.data ?? null, argv };
  }
  const payload = r.data && typeof r.data === 'object' ? r.data : {};
  const messages = pickMessages(payload);
  if (messages.length === 0) {
    const failures = payload.failures ?? payload.data?.failures ?? null;
    const failedCount = payload.failedCount ?? payload.data?.failedCount ?? null;
    return {
      ok: false, code: 'E_MESSAGE_NOT_FOUND', exit: 1,
      message: `未找到消息 ${messageId}（mget 返回 0 条消息）`,
      hint: '确认 --message-id 正确且消息未撤回；也可先用 read chat 核对消息',
      detail: { failures, failedCount, complete: payload.complete ?? payload.data?.complete ?? null },
      raw: r.raw ?? '', data: payload, argv,
    };
  }
  const msg = messages.find((m) => m && [m.messageId, m.openMessageId, m.msgId]
    .filter(Boolean).map(String).includes(String(messageId))) || messages[0];
  const refs = extractResourceRefs(msg);
  return {
    ok: true,
    message: msg,
    messages,
    refs,
    failures: payload.failures ?? payload.data?.failures ?? [],
    failedCount: payload.failedCount ?? payload.data?.failedCount ?? 0,
    complete: payload.complete ?? payload.data?.complete ?? null,
    raw: r.raw ?? '',
    data: payload,
    argv,
  };
}

/* ══ 单资源下载（dws + stat 校验） ═══════════════════════════════════════════ */

function pickDwsField(d, key) {
  if (d && d[key] !== undefined) return d[key];
  if (d?.data && d.data[key] !== undefined) return d.data[key];
  if (d?.result && d.result[key] !== undefined) return d.result[key];
  if (d?.result?.data && d.result.data[key] !== undefined) return d.result.data[key];
  return null;
}

/** dws 报告的 localPath（相对 cwd 或绝对）是否指向目标文件（逐字或 realpath 一致）。 */
function sameReportedPath(cwd, targetAbs, reported) {
  if (typeof reported !== 'string' || reported.trim() === '') return true;
  const resolved = resolve(cwd, reported);
  if (resolved === targetAbs) return true;
  try {
    return realpathSync(resolved) === realpathSync(targetAbs);
  } catch {
    return false;
  }
}

function verifyFail(vp, argv, r, why) {
  return {
    ok: false, code: 'E_DOWNLOAD_VERIFY', exit: 1,
    message: `下载校验失败：${why}（${vp.rel}）`,
    hint: '检查 dws 版本/输出路径权限；可用 --dry-run 核对 argv',
    output: vp.rel, path: vp.abs, argv, raw: r.raw ?? '', data: r.data ?? null,
  };
}

/**
 * 下载单个资源到 `output`（工作目录内相对文件路径）。
 *
 * 流程：路径安全校验 → 若目标已存在且未 overwrite → E_OUTPUT_EXISTS(1)（零 spawn）→
 *       记录覆盖前 stat（size/mtimeMs/ino）→ spawn dws 下载 → 失败映射 3/4/5 →
 *       校验目标文件：
 *         · 必须存在、是普通文件、size>0；
 *         · 响应含 `localPath`（字符串）→ 解析后必须等于目标路径（或 realpath 一致）；
 *         · 响应含 `sizeBytes`（数字）→ 必须等于实际 stat.size；
 *         · --overwrite 且目标原先存在 → size/mtimeMs/ino 至少一项必须变化（防 dws 假成功不改旧文件）；
 *       失败一律 `E_DOWNLOAD_VERIFY`(1)。
 *
 * @returns {Promise<object>} 成功：`{ok:true, output, path, bytes, overwritten, argv, raw, data,
 *   dws:{localPath,messageId,messageVerified,resourceId,resourceType,sizeBytes}, localPath, messageVerified, sizeBytes}`；
 *   失败：`{ok:false, code, exit, message, hint?}`
 */
export async function downloadResource({
  type, resourceId, messageId, conversationId, output, overwrite = false,
  bin = 'dws', cwd = process.cwd(), timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const vp = validateRelativePath(output, { cwd, requireFile: true });
  if (!vp.ok) return { ok: false, code: vp.code, exit: 2, message: vp.message, hint: vp.hint };

  for (const [k, v] of Object.entries({ type, resourceId, messageId, conversationId })) {
    if (v === undefined || v === null || String(v).trim() === '') {
      return { ok: false, code: 'E_MISSING_ARG', exit: 2, message: `downloadResource：缺少 ${k}` };
    }
  }

  const existedBefore = existsSync(vp.abs);
  if (existedBefore && !overwrite) {
    return {
      ok: false, code: 'E_OUTPUT_EXISTS', exit: 1,
      message: `目标文件已存在：${vp.rel}（未加 --overwrite，拒绝覆盖）`,
      hint: '换一个输出路径，或加 --overwrite 显式覆盖',
    };
  }
  // 覆盖前快照（size / mtimeMs / ino）：dws 假成功不改文件时必须能识别出来
  let before = null;
  if (existedBefore && overwrite) {
    try {
      const b = statSync(vp.abs);
      before = { size: b.size, mtimeMs: b.mtimeMs, ino: b.ino };
    } catch {
      before = null;
    }
  }

  const argv = buildResourceDownloadArgs({
    type, resourceId, messageId, conversationId,
    output: vp.rel, overwrite: Boolean(overwrite),
  });
  const r = await invokeDwsJson(argv, { bin, cwd: vp.cwd, timeoutMs });
  if (!r.ok) {
    const f = classifyDwsFailure(r);
    return {
      ok: false, code: f.code, exit: f.exit, message: f.message,
      ...(f.hint ? { hint: f.hint } : {}),
      argv, raw: r.raw ?? '', data: r.data ?? null,
    };
  }

  const d = r.data && typeof r.data === 'object' ? r.data : {};
  const dws = {
    localPath: pickDwsField(d, 'localPath'),
    messageId: pickDwsField(d, 'messageId'),
    messageVerified: pickDwsField(d, 'messageVerified'),
    resourceId: pickDwsField(d, 'resourceId'),
    resourceType: pickDwsField(d, 'resourceType'),
    sizeBytes: pickDwsField(d, 'sizeBytes'),
  };

  let st = null;
  try { st = statSync(vp.abs); } catch { st = null; }
  if (!st || !st.isFile() || st.size <= 0) {
    const why = !st
      ? 'dws 返回成功，但目标文件不存在'
      : (!st.isFile() ? 'dws 返回成功，但目标路径不是普通文件' : `dws 返回成功，但目标文件大小为 ${st.size} 字节`);
    return verifyFail(vp, argv, r, why);
  }

  // localPath 指向校验：dws 报告的路径必须就是目标文件（防「写去别处但自称成功」）
  if (typeof dws.localPath === 'string' && dws.localPath.trim() !== ''
    && !sameReportedPath(vp.cwd, vp.abs, dws.localPath)) {
    return verifyFail(vp, argv, r, `dws 返回的 localPath 与目标路径不一致（localPath=${dws.localPath}）`);
  }

  // sizeBytes 校验：声明的字节数必须与实际文件一致
  if (typeof dws.sizeBytes === 'number' && Number.isFinite(dws.sizeBytes)
    && dws.sizeBytes !== st.size) {
    return verifyFail(vp, argv, r, `dws 返回的 sizeBytes=${dws.sizeBytes} 与实际文件大小 ${st.size} 不一致`);
  }

  // --overwrite 且原文件存在：必须观察到文件确实被改写（size / mtimeMs / ino 任一变化）
  if (before) {
    const unchanged = before.size === st.size
      && before.mtimeMs === st.mtimeMs
      && before.ino === st.ino;
    if (unchanged) {
      return verifyFail(vp, argv, r, '--overwrite 后目标文件未发生变化（dws 假成功，旧文件未被替换）');
    }
  }

  return {
    ok: true,
    dryRun: false,
    output: vp.rel,
    path: vp.abs,
    bytes: st.size,
    overwritten: Boolean(existedBefore && overwrite),
    argv,
    raw: r.raw ?? '',
    data: r.data ?? null,
    dws,
    localPath: dws.localPath,
    messageVerified: dws.messageVerified,
    sizeBytes: dws.sizeBytes,
  };
}
