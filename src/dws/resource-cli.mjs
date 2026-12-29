/**
 * resource-cli.mjs —— `dws-hub read resource` / `read resources` 命令实现（P0）
 *
 * 由 `src/cli.mjs` 的 runRead 在开头接线：
 *   `read resource  ...` → runReadResource(rest.slice(1))
 *   `read resources ...` → runReadResources(rest.slice(1))
 *
 * 自包含参数解析（不依赖 cli.mjs 的 parseArgs/print/CliError），不调用 process.exit；
 * 所有输出经 `io.stdout` / `io.stderr`（默认 process），返回退出码：
 *   0 成功/dry-run / 1 业务未达成 / 2 参数 / 3 dws 失败 / 4 鉴权 / 5 未预期。
 * stdout 只有 JSON 信封（--json 单行，缺省缩进 2）；人类提示一律 stderr（中文）。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  RESOURCE_TYPES,
  buildResourceDownloadArgs,
  buildResourceFilename,
  downloadResource,
  fetchMessageResources,
  listResources,
  resolveResourceSelection,
  validateRelativePath,
} from './resource.mjs';

const TYPE_VALUES = ['auto', ...RESOURCE_TYPES];

class CliErr extends Error {
  constructor(code, message, { hint = null, exit = 2, candidates = undefined, detail = undefined } = {}) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.exit = exit;
    this.candidates = candidates;
    this.detail = detail;
  }
}

function normalizeIo(io = {}) {
  return {
    stdout: io.stdout || process.stdout,
    stderr: io.stderr || process.stderr,
    env: io.env || process.env,
    cwd: io.cwd || process.cwd(),
    // 仅测试/内部注入用：覆盖 dws 默认超时（不改变 CLI 参数契约）
    timeoutMs: Number.isFinite(io.timeoutMs) && io.timeoutMs > 0 ? io.timeoutMs : undefined,
  };
}

/** 把可选的 io.timeoutMs 透传给模块调用（未注入时不传，使用模块默认 300000ms）。 */
function timeoutOpt(io) {
  return io.timeoutMs ? { timeoutMs: io.timeoutMs } : {};
}

function writeStream(stream, text) {
  if (typeof stream === 'function') { stream(text); return; }
  if (stream && typeof stream.write === 'function') { stream.write(text); return; }
  process.stdout.write(text);
}

function emitEnvelope(io, obj, json) {
  writeStream(io.stdout, `${json ? JSON.stringify(obj) : JSON.stringify(obj, null, 2)}\n`);
}

function toCliErr(e) {
  if (e instanceof CliErr) return e;
  return new CliErr('E_INTERNAL', e?.message || String(e), { exit: 5 });
}

function emitFailure(io, command, err, json) {
  const e = toCliErr(err);
  const env = { ok: false, command, code: e.code, message: e.message };
  if (e.hint) env.hint = e.hint;
  if (e.candidates !== undefined) env.candidates = e.candidates;
  if (e.detail !== undefined) env.detail = e.detail;
  emitEnvelope(io, env, json);
  writeStream(io.stderr, `[dws-hub ${command}] ✗ ${e.code}: ${e.message}${e.hint ? `\n  提示：${e.hint}` : ''}\n`);
  return e.exit ?? 2;
}

/** 小参数解析器：`--key value` / `--key=value` / 布尔 `--flag`；未知参数/位置参数 → exit 2。 */
function parseFlags(argv, { valueFlags, boolFlags }) {
  const out = { _: [] };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (typeof raw !== 'string') throw new CliErr('E_UNKNOWN_ARG', `不支持的参数：${String(raw)}`);
    if (!raw.startsWith('--')) {
      throw new CliErr('E_UNKNOWN_ARG', `不支持的参数：${raw}`, { hint: '所有参数都要带 -- 前缀' });
    }
    let key = raw.slice(2);
    let val;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      val = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (key === '') throw new CliErr('E_UNKNOWN_ARG', '不支持的参数：--');
    if (boolFlags.has(key)) {
      if (val !== undefined) {
        throw new CliErr('E_BAD_VALUE', `--${key} 是布尔开关，不接受取值：${val}`);
      }
      out[key] = true;
      continue;
    }
    if (valueFlags.has(key)) {
      if (val === undefined) {
        const next = list[i + 1];
        if (next === undefined || (typeof next === 'string' && next.startsWith('--'))) {
          throw new CliErr('E_MISSING_VALUE', `--${key} 需要一个值（当前位于行尾或后面紧跟另一个 --flag）`, {
            hint: `请写成 --${key} <值>`,
          });
        }
        val = next;
        i += 1;
      }
      out[key] = typeof val === 'string' ? val : String(val);
      continue;
    }
    throw new CliErr('E_UNKNOWN_ARG', `不支持参数 --${key}`, { hint: '拼错的参数不会被静默忽略；请核对参数名' });
  }
  return out;
}

function needStr(a, key, label) {
  if (!(key in a)) throw new CliErr('E_MISSING_ARG', `缺少必填参数 ${label}`);
  const v = a[key];
  if (v === undefined || v === null || String(v).trim() === '') {
    throw new CliErr('E_BAD_VALUE', `${label} 不能为空`);
  }
  return String(v);
}

function optNonEmptyStr(a, key, label) {
  if (!(key in a)) return null;
  const v = a[key];
  if (v === undefined || v === null || String(v).trim() === '') {
    throw new CliErr('E_BAD_VALUE', `${label} 不能为空`);
  }
  return String(v);
}

function resolveBin(a, env) {
  if ('bin' in a) {
    const v = a.bin;
    if (v === undefined || v === null || String(v).trim() === '') {
      throw new CliErr('E_BAD_VALUE', '--bin 需要一个非空可执行文件路径');
    }
    return String(v);
  }
  return (env && env.DWS_BIN) || 'dws';
}

function throwFromFetch(fr) {
  throw new CliErr(fr.code || 'E_DWS_FAILED', fr.message || 'dws 读取消息失败', {
    hint: fr.hint || null,
    exit: fr.exit ?? 3,
    ...(fr.detail !== undefined ? { detail: fr.detail } : {}),
  });
}

function throwFromDownload(r) {
  throw new CliErr(r.code || 'E_DWS_FAILED', r.message || 'dws 下载资源失败', {
    hint: r.hint || null,
    exit: r.exit ?? 3,
  });
}

/* ══ read resource（单资源） ═════════════════════════════════════════════════ */

/**
 * `dws-hub read resource` 入口。
 * @param {string[]} argv `read resource` 之后的参数
 * @param {{stdout?:object|Function, stderr?:object|Function, env?:object, cwd?:string}} [io]
 * @returns {Promise<number>} 退出码（不调用 process.exit）
 */
export async function runReadResource(argv = [], ioIn = {}) {
  const io = normalizeIo(ioIn);
  const command = 'read.resource';
  const json = Array.isArray(argv) && argv.includes('--json');
  try {
    const a = parseFlags(argv, {
      valueFlags: new Set(['conversation-id', 'message-id', 'resource-id', 'type', 'output', 'bin']),
      boolFlags: new Set(['overwrite', 'dry-run', 'json']),
    });
    const conversationId = needStr(a, 'conversation-id', '--conversation-id');
    const messageId = needStr(a, 'message-id', '--message-id');
    const outputRaw = needStr(a, 'output', '--output');
    const resourceIdFlag = optNonEmptyStr(a, 'resource-id', '--resource-id');
    const bin = resolveBin(a, io.env);
    const overwrite = a.overwrite === true;
    const dryRun = a['dry-run'] === true;

    let typeFlag = 'auto';
    if ('type' in a) {
      typeFlag = String(a.type);
      if (typeFlag === '') throw new CliErr('E_BAD_VALUE', '--type 不能为空');
    }
    if (!TYPE_VALUES.includes(typeFlag)) {
      throw new CliErr('E_BAD_VALUE', `--type 取值非法：${typeFlag}`, { hint: `可选值：${TYPE_VALUES.join(' | ')}` });
    }
    const explicitType = typeFlag !== 'auto' ? typeFlag : null;

    const vp = validateRelativePath(outputRaw, { cwd: io.cwd, requireFile: true });
    if (!vp.ok) throw new CliErr('E_BAD_OUTPUT_PATH', vp.message, { hint: vp.hint, exit: 2 });
    const output = vp.rel;

    // 目标已存在且未 --overwrite：spawn 前直接失败（省网络、确定性；对无 resource-id 也零 spawn）
    if (!dryRun && existsSync(vp.abs) && !overwrite) {
      throw new CliErr('E_OUTPUT_EXISTS', `目标文件已存在：${output}（未加 --overwrite，拒绝覆盖）`, {
        hint: '换一个输出路径，或加 --overwrite 显式覆盖',
        exit: 1,
      });
    }

    let resourceId;
    let type;
    let typeSource;
    let resMessageId = messageId;
    let resConversationId = conversationId;

    if (resourceIdFlag) {
      // 直给 resource-id：无需 mget（dry-run 也零 spawn）
      resourceId = resourceIdFlag;
      if (explicitType) {
        type = explicitType;
        typeSource = 'flag';
      } else {
        type = 'mediaId';
        typeSource = 'dws-default';
      }
    } else {
      const fr = await fetchMessageResources({ messageId, bin, cwd: io.cwd, ...timeoutOpt(io) });
      if (!fr.ok) throwFromFetch(fr);
      const sel = resolveResourceSelection(fr.refs, null);
      if (!sel.ok) {
        throw new CliErr(sel.code, sel.message, {
          hint: sel.hint || null,
          exit: sel.exit ?? 1,
          candidates: sel.candidates,
        });
      }
      const ref = sel.ref;
      if (!ref?.resourceId) {
        throw new CliErr('E_BAD_RESOURCE_REF', '消息资源缺少 resourceId，无法下载', {
          hint: '请用 --resource-id 指定资源 id',
          exit: 2,
        });
      }
      resourceId = ref.resourceId;
      if (ref.messageId) resMessageId = ref.messageId;
      if (ref.conversationId) resConversationId = ref.conversationId;
      if (explicitType) {
        type = explicitType;
        typeSource = 'flag';
      } else if (ref.type && RESOURCE_TYPES.includes(ref.type)) {
        type = ref.type;
        typeSource = 'ref';
      } else if (ref.type) {
        throw new CliErr('E_TYPE_REQUIRED', `资源类型 ${ref.type} 不在支持列表（${RESOURCE_TYPES.join('|')}）`, {
          hint: '用 --type 显式指定资源类型',
          exit: 2,
        });
      } else {
        throw new CliErr('E_TYPE_REQUIRED', '消息资源未携带可用类型（type/resourceIdType），拒绝猜测', {
          hint: `请用 --type 指定：${RESOURCE_TYPES.join(' | ')}`,
          exit: 2,
        });
      }
    }

    const dwsArgv = buildResourceDownloadArgs({
      type, resourceId, messageId: resMessageId, conversationId: resConversationId,
      output, overwrite,
    });

    if (dryRun) {
      writeStream(io.stderr, `[dws-hub ${command}] dry-run（未调用 dws 下载）：${bin} ${dwsArgv.join(' ')}\n`);
      emitEnvelope(io, {
        ok: true, command, dryRun: true,
        conversationId: resConversationId, messageId: resMessageId,
        resourceId, type, typeSource, output, path: vp.abs,
        overwrite: Boolean(overwrite), argv: dwsArgv,
      }, json);
      return 0;
    }

    const r = await downloadResource({
      type, resourceId, messageId: resMessageId, conversationId: resConversationId,
      output, overwrite, bin, cwd: io.cwd, ...timeoutOpt(io),
    });
    if (!r.ok) throwFromDownload(r);

    emitEnvelope(io, {
      ok: true, command, dryRun: false,
      conversationId: resConversationId, messageId: resMessageId,
      resourceId, type, typeSource,
      output: r.output, path: r.path, bytes: r.bytes, overwritten: r.overwritten,
      localPath: r.localPath ?? null,
      messageVerified: r.messageVerified ?? null,
      sizeBytes: r.sizeBytes ?? null,
      raw: r.raw ?? null,
      data: r.data ?? null,
      argv: r.argv,
    }, json);
    writeStream(io.stderr, `[dws-hub ${command}] ✓ 已下载 ${r.output}（${r.bytes} 字节）\n`);
    return 0;
  } catch (e) {
    return emitFailure(io, command, e, json);
  }
}

/* ══ read resources（批量 / 列举） ═══════════════════════════════════════════ */

function typeForBatchRef(ref) {
  const t = ref?.type || ref?.resourceIdType || null;
  if (!t) return { ok: false, type: null, reason: '资源未携带类型元数据（拒绝猜测）' };
  if (!RESOURCE_TYPES.includes(t)) {
    return { ok: false, type: t, reason: `资源类型 ${t} 不在支持列表（${RESOURCE_TYPES.join('|')}）` };
  }
  return { ok: true, type: t };
}

function batchOutputPath(dirRel, filename) {
  return dirRel === '.' ? filename : join(dirRel, filename);
}

/**
 * `dws-hub read resources` 入口（先 mget 取消息 resourceRefs；--list 只列，下载模式逐项调用单资源下载）。
 * @param {string[]} argv `read resources` 之后的参数
 * @param {{stdout?:object|Function, stderr?:object|Function, env?:object, cwd?:string}} [io]
 * @returns {Promise<number>} 退出码（不调用 process.exit）
 */
export async function runReadResources(argv = [], ioIn = {}) {
  const io = normalizeIo(ioIn);
  const command = 'read.resources';
  const json = Array.isArray(argv) && argv.includes('--json');
  try {
    const a = parseFlags(argv, {
      valueFlags: new Set(['conversation-id', 'message-id', 'output-dir', 'bin']),
      boolFlags: new Set(['list', 'overwrite', 'dry-run', 'json']),
    });
    const conversationId = needStr(a, 'conversation-id', '--conversation-id');
    const messageId = needStr(a, 'message-id', '--message-id');
    const outputDirRaw = needStr(a, 'output-dir', '--output-dir');
    const bin = resolveBin(a, io.env);
    const overwrite = a.overwrite === true;
    const dryRun = a['dry-run'] === true;
    const listMode = a.list === true;

    const vp = validateRelativePath(outputDirRaw, { cwd: io.cwd, requireFile: false });
    if (!vp.ok) throw new CliErr('E_BAD_OUTPUT_PATH', vp.message, { hint: vp.hint, exit: 2 });
    const outputDir = vp.rel;

    const fr = await fetchMessageResources({ messageId, bin, cwd: io.cwd, ...timeoutOpt(io) });
    if (!fr.ok) throwFromFetch(fr);
    const refs = fr.refs;

    if (listMode) {
      // list 只列：0 refs 也是 ok:true count:0（下载模式 0 refs 才 E_NO_RESOURCE）
      emitEnvelope(io, {
        ok: true, command, list: true,
        conversationId, messageId, count: refs.length,
        resources: listResources(refs),
      }, json);
      return 0;
    }

    if (refs.length === 0) {
      throw new CliErr('E_NO_RESOURCE', '该消息没有可下载的资源（resourceRefs 为空）', {
        hint: '可用 read resources --list 确认；或确认消息是否含图片/文件',
        exit: 1,
      });
    }

    if (dryRun) {
      const used = new Set();
      const results = refs.map((ref, i) => {
        const rid = ref?.resourceId ?? null;
        const t = typeForBatchRef(ref);
        if (!rid) {
          return {
            index: i, ok: false, resourceId: null, type: t.type, output: null,
            code: 'E_BAD_RESOURCE_REF', error: '资源缺少 resourceId', exit: 2,
          };
        }
        if (!t.ok) {
          return {
            index: i, ok: false, resourceId: rid, type: t.type, output: null,
            code: 'E_TYPE_REQUIRED', error: t.reason, exit: 2,
          };
        }
        const filename = buildResourceFilename(ref, i, used);
        const outRel = batchOutputPath(outputDir, filename);
        const argvDws = buildResourceDownloadArgs({
          type: t.type,
          resourceId: rid,
          messageId: ref.messageId || messageId,
          conversationId: ref.conversationId || conversationId,
          output: outRel,
          overwrite,
        });
        return {
          index: i, ok: true, resourceId: rid, type: t.type, typeSource: 'ref',
          output: outRel, overwrite: Boolean(overwrite), argv: argvDws,
        };
      });
      emitEnvelope(io, {
        ok: true, command, dryRun: true,
        conversationId, messageId, outputDir,
        count: refs.length, results,
      }, json);
      return 0;
    }

    // 真实下载：安全校验后在 cwd 内递归建目录（dws 不会替我们建父目录）
    try {
      mkdirSync(vp.abs, { recursive: true });
    } catch (e) {
      throw new CliErr('E_INTERNAL', `无法创建输出目录 ${outputDir}：${e?.message || e}`, { exit: 5 });
    }

    const used = new Set();
    const results = [];
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i];
      const rid = ref?.resourceId ?? null;
      const t = typeForBatchRef(ref);
      if (!rid) {
        results.push({
          index: i, ok: false, resourceId: null, type: t.type, output: null, bytes: 0,
          error: '资源缺少 resourceId', code: 'E_BAD_RESOURCE_REF', exit: 2,
        });
        continue;
      }
      if (!t.ok) {
        results.push({
          index: i, ok: false, resourceId: rid, type: t.type, output: null, bytes: 0,
          error: t.reason, code: 'E_TYPE_REQUIRED', exit: 2,
        });
        continue;
      }
      const filename = buildResourceFilename(ref, i, used);
      const outRel = batchOutputPath(outputDir, filename);
      // 逐项调用单资源下载（一资源一次 dws 调用；失败不中断其余项）
      const r = await downloadResource({
        type: t.type,
        resourceId: rid,
        messageId: ref.messageId || messageId,
        conversationId: ref.conversationId || conversationId,
        output: outRel,
        overwrite,
        bin,
        cwd: io.cwd,
        ...timeoutOpt(io),
      });
      if (r.ok) {
        results.push({
          index: i, ok: true, resourceId: rid, type: t.type, typeSource: 'ref',
          output: r.output, path: r.path, bytes: r.bytes, overwritten: r.overwritten,
          localPath: r.localPath ?? null,
          messageVerified: r.messageVerified ?? null,
          sizeBytes: r.sizeBytes ?? null,
        });
      } else {
        results.push({
          index: i, ok: false, resourceId: rid, type: t.type, typeSource: 'ref',
          output: outRel, bytes: 0,
          error: r.message, code: r.code, exit: r.exit,
          ...(r.hint ? { hint: r.hint } : {}),
        });
      }
    }

    const succeeded = results.filter((x) => x.ok).length;
    const failed = results.length - succeeded;
    if (failed === 0) {
      emitEnvelope(io, {
        ok: true, command, dryRun: false,
        conversationId, messageId, outputDir,
        count: refs.length, succeeded, failed: 0, results,
      }, json);
      writeStream(io.stderr, `[dws-hub ${command}] ✓ 已下载 ${succeeded}/${refs.length} 个资源 → ${outputDir}\n`);
      return 0;
    }

    const authFailed = results.filter((x) => !x.ok && (x.code === 'E_AUTH' || x.exit === 4)).length;

    // 全部失败且全部是鉴权失败（E_AUTH/exit4）→ 与单资源同口径 exit 4 / code E_AUTH（保留 results）
    if (succeeded === 0 && authFailed === failed) {
      const message = `资源下载鉴权失败：全部 ${failed} 项失败（dws 鉴权/登录态不可用）`;
      emitEnvelope(io, {
        ok: false, command, dryRun: false,
        conversationId, messageId, outputDir,
        code: 'E_AUTH', message,
        count: refs.length, succeeded, failed, authFailed, results,
      }, json);
      writeStream(io.stderr, `[dws-hub ${command}] ✗ E_AUTH: ${message}\n  提示：检查 dws 登录态（dws auth status）\n`);
      return 4;
    }

    const code = succeeded > 0 ? 'E_PARTIAL_FAILED' : 'E_RESOURCE_DOWNLOAD_FAILED';
    const message = `资源下载未全部成功：成功 ${succeeded}，失败 ${failed}（共 ${refs.length} 个）`;
    const hint = authFailed > 0
      ? `其中 ${authFailed} 项因鉴权/登录态失效失败（检查 dws auth status）`
      : null;
    emitEnvelope(io, {
      ok: false, command, dryRun: false,
      conversationId, messageId, outputDir,
      code, message,
      ...(hint ? { hint } : {}),
      count: refs.length, succeeded, failed, authFailed, results,
    }, json);
    writeStream(io.stderr, `[dws-hub ${command}] ✗ ${code}: ${message}${hint ? `\n  提示：${hint}` : ''}\n`);
    return 1;
  } catch (e) {
    return emitFailure(io, command, e, json);
  }
}
