import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

import {
  RESOURCE_TYPES,
  buildResourceDownloadArgs,
  buildResourceFilename,
  classifyDwsFailure,
  downloadResource,
  extractResourceRefs,
  fetchMessageResources,
  listResources,
  resolveResourceSelection,
  sanitizeFilenamePart,
  validateRelativePath,
} from './resource.mjs';
import { runReadResource, runReadResources } from './resource-cli.mjs';

/* ══ 测试脚手架（全部假 ID / 假 dws 脚本 / 临时 cwd） ═══════════════════════ */

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * 假 dws：支持 `chat +messages-mget` 与 `chat +messages-resource-download`。
 * 每个测试独立 temp 目录（cwd / log / mget payload 全部内嵌在脚本里）。
 * 脚本先校验子进程 cwd == 传入 cwd（pwd -P），否则 exit 98（防测试污染真实仓库）。
 */
function makeFake({
  downloadMode = 'ok',
  mgetMode = 'file',
  mgetPayload = null,
  failResourceId = '',
  authResourceId = '',
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dws-resource-test-'));
  const cwd = join(root, 'cwd');
  mkdirSync(cwd);
  const log = join(root, 'calls.log');
  const mgetFile = join(root, 'mget.json');
  const termMark = join(root, 'term.mark');
  if (mgetPayload !== null) {
    writeFileSync(mgetFile, typeof mgetPayload === 'string' ? mgetPayload : JSON.stringify(mgetPayload));
  }
  const fake = join(root, 'dws');
  const cwdReal = realpathSync(cwd);
  const script = `#!/bin/sh
LOG=${shq(log)}
MGET_FILE=${shq(mgetFile)}
MGET_MODE=${shq(mgetMode)}
DL_MODE=${shq(downloadMode)}
FAIL_RID=${shq(failResourceId)}
AUTH_RID=${shq(authResourceId)}
TERM_MARK=${shq(termMark)}
EXPECT_PWD=${shq(cwdReal)}
if [ "$(pwd -P)" != "$EXPECT_PWD" ]; then
  printf '%s\\n' '{"error":{"message":"wrong cwd"}}' >&2
  exit 98
fi
{
  printf '%s\\n' '===CALL==='
  for a in "$@"; do printf '%s\\n' "$a"; done
} >> "$LOG"
case "$1 $2" in
  "chat +messages-mget")
    case "$MGET_MODE" in
      fail) printf '%s\\n' '{"error":{"category":"api","message":"mget failed"}}' >&2; exit 1 ;;
      auth) printf '%s\\n' '{"error":{"category":"auth","message":"unauthorized"}}' >&2; exit 1 ;;
      nonjson) printf 'progress line\\n'; exit 0 ;;
      *)
        if [ -f "$MGET_FILE" ]; then cat "$MGET_FILE"; else printf '%s\\n' '{"messages":[]}'; fi
        ;;
    esac
    ;;
  "chat +messages-resource-download")
    out=""
    prev=""
    for a in "$@"; do
      if [ "$prev" = "--output" ]; then out="$a"; fi
      prev="$a"
    done
    if [ -n "$FAIL_RID" ]; then
      for a in "$@"; do
        if [ "$a" = "$FAIL_RID" ]; then
          printf '%s\\n' '{"error":{"category":"api","message":"download failed for resource"}}' >&2
          exit 1
        fi
      done
    fi
    if [ -n "$AUTH_RID" ]; then
      for a in "$@"; do
        if [ "$a" = "$AUTH_RID" ]; then
          printf '%s\\n' '{"error":{"category":"auth","message":"unauthorized"}}' >&2
          exit 1
        fi
      done
    fi
    case "$DL_MODE" in
      ok)
        mkdir -p "$(dirname "$out")"
        printf 'FAKEDATA-12' > "$out"
        printf '{"ok":true,"localPath":"%s","messageId":"msg_demo","messageVerified":true,"resourceId":"@res_demo","resourceType":"mediaId","sizeBytes":11}\\n' "$out"
        ;;
      noop)
        printf '{"ok":true,"localPath":"%s","messageId":"msg_demo","messageVerified":true,"resourceId":"@res_demo","resourceType":"mediaId","sizeBytes":11}\\n' "$out"
        ;;
      empty)
        mkdir -p "$(dirname "$out")"
        : > "$out"
        printf '{"ok":true,"localPath":"%s","messageId":"msg_demo","messageVerified":true,"resourceId":"@res_demo","resourceType":"mediaId","sizeBytes":0}\\n' "$out"
        ;;
      unchanged)
        sz=$(wc -c < "$out" | tr -d ' ')
        printf '{"ok":true,"localPath":"%s","messageId":"msg_demo","messageVerified":true,"resourceId":"@res_demo","resourceType":"mediaId","sizeBytes":%s}\\n' "$out" "$sz"
        ;;
      badsize)
        mkdir -p "$(dirname "$out")"
        printf 'FAKEDATA-12' > "$out"
        printf '{"ok":true,"localPath":"%s","messageId":"msg_demo","messageVerified":true,"resourceId":"@res_demo","resourceType":"mediaId","sizeBytes":999}\\n' "$out"
        ;;
      badpath)
        mkdir -p "$(dirname "$out")"
        printf 'FAKEDATA-12' > "$out"
        printf '{"ok":true,"localPath":"out/elsewhere.bin","messageId":"msg_demo","messageVerified":true,"resourceId":"@res_demo","resourceType":"mediaId","sizeBytes":11}\\n'
        ;;
      term)
        trap 'printf TERM > "$TERM_MARK"; exit 143' TERM
        while :; do sleep 0.2; done
        ;;
      ignoreterm)
        trap '' TERM
        while :; do sleep 0.2; done
        ;;
      fail) printf '%s\\n' '{"error":{"category":"api","message":"download failed"}}' >&2; exit 1 ;;
      auth) printf '%s\\n' '{"error":{"category":"auth","message":"unauthorized"}}' >&2; exit 1 ;;
      nonjson) printf 'progress line\\n'; exit 0 ;;
      *) printf '%s\\n' '{"error":{"message":"unknown dl mode"}}' >&2; exit 1 ;;
    esac
    ;;
  *)
    printf '%s\\n' '{"error":{"message":"unknown command"}}' >&2
    exit 1
    ;;
esac
`;
  writeFileSync(fake, script);
  chmodSync(fake, 0o755);
  return { root, cwd, log, fake, mgetFile, termMark };
}

function readCalls(logFile) {
  if (!existsSync(logFile)) return [];
  const lines = readFileSync(logFile, 'utf8').split('\n');
  const calls = [];
  let cur = null;
  for (const line of lines) {
    if (line === '===CALL===') {
      if (cur) calls.push(cur);
      cur = [];
    } else if (cur && line !== '') {
      cur.push(line);
    }
  }
  if (cur) calls.push(cur);
  return calls;
}

function makeIo(env, { useBinFlag = false } = {}) {
  const out = [];
  const err = [];
  return {
    io: {
      cwd: env.cwd,
      env: { DWS_BIN: useBinFlag ? '/nonexistent/dws-bin-should-not-run' : env.fake },
      stdout: { write: (s) => { out.push(String(s)); } },
      stderr: { write: (s) => { err.push(String(s)); } },
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

function parseEnvelope(stdout) {
  try { return JSON.parse(stdout); } catch { return null; }
}

async function cliSingle(env, argv) {
  const cap = makeIo(env);
  const code = await runReadResource(argv, cap.io);
  const stdout = cap.stdout();
  return { code, envelope: parseEnvelope(stdout), stdout, stderr: cap.stderr(), calls: readCalls(env.log) };
}

async function cliBatch(env, argv) {
  const cap = makeIo(env);
  const code = await runReadResources(argv, cap.io);
  const stdout = cap.stdout();
  return { code, envelope: parseEnvelope(stdout), stdout, stderr: cap.stderr(), calls: readCalls(env.log) };
}

function refOf(resourceId, type, extra = {}) {
  return {
    resourceId,
    resourceIdType: type,
    type,
    ...(extra.fileName ? { fileName: extra.fileName } : {}),
    download: {
      shortcut: '+messages-resource-download',
      arguments: {
        'message-id': extra.messageId || 'msg_demo',
        'open-conversation-id': extra.conversationId || 'cid_demo',
        'resource-id': resourceId,
        type,
      },
      ready: extra.ready !== undefined ? extra.ready : true,
      missing: [],
    },
  };
}

function withRefs(refs, msgExtra = {}) {
  return {
    messages: [{
      messageId: 'msg_demo', conversationId: 'cid_demo', text: 'demo',
      resourceRefs: refs, ...msgExtra,
    }],
    failures: [], failedCount: 0, complete: true,
  };
}

/* ══ 1. 模块：refs 提取 / 选择 / 列表 ═══════════════════════════════════════ */

test('extractResourceRefs：提取 mediaId/fileId/image/file 并继承 download.arguments 的 messageId/会话', () => {
  const msg = {
    messageId: 'msg_demo', conversationId: 'cid_demo',
    resourceRefs: [
      {
        resourceId: '@res_a', resourceIdType: 'mediaId', type: 'mediaId',
        download: {
          arguments: {
            'message-id': 'msg_demo', 'open-conversation-id': 'cid_demo',
            'resource-id': '@res_a', type: 'mediaId',
          },
          ready: true, missing: [],
        },
      },
      {
        resourceIdType: 'fileId',
        download: {
          arguments: {
            'resource-id': '@res_b', 'message-id': 'msg_other',
            'open-conversation-id': 'cid_other', type: 'fileId',
          },
          ready: true,
        },
      },
      { resourceId: '@res_c', type: 'image', download: { ready: false } },
      {
        resourceId: '@res_d', type: 'file',
        download: { arguments: { 'message-id': 'msg_xyz' }, ready: true },
      },
    ],
  };
  const refs = extractResourceRefs(msg);
  assert.equal(refs.length, 4);
  assert.deepEqual(refs.map((r) => r.index), [0, 1, 2, 3]);

  assert.equal(refs[0].resourceId, '@res_a');
  assert.equal(refs[0].type, 'mediaId');
  assert.equal(refs[0].resourceIdType, 'mediaId');
  assert.equal(refs[0].messageId, 'msg_demo');
  assert.equal(refs[0].conversationId, 'cid_demo');
  assert.equal(refs[0].ready, true);

  assert.equal(refs[1].resourceId, '@res_b');
  assert.equal(refs[1].type, 'fileId');
  assert.equal(refs[1].resourceIdType, 'fileId');
  assert.equal(refs[1].messageId, 'msg_other');
  assert.equal(refs[1].conversationId, 'cid_other');

  assert.equal(refs[2].type, 'image');
  assert.equal(refs[2].ready, false);
  assert.equal(refs[2].messageId, null);
  assert.equal(refs[2].conversationId, null);

  assert.equal(refs[3].type, 'file');
  assert.equal(refs[3].messageId, 'msg_xyz');
  assert.equal(refs[3].conversationId, null);

  assert.deepEqual(extractResourceRefs(null), []);
  assert.deepEqual(extractResourceRefs({ resourceRefs: 'nope' }), []);
});

test('resolveResourceSelection：0 / 1 / 多 refs 与直给 resourceId（绝不猜）', () => {
  const refs = [
    { resourceId: '@res_a', type: 'mediaId', resourceIdType: 'mediaId' },
    { resourceId: '@res_b', type: 'fileId', resourceIdType: 'fileId' },
  ];

  const zero = resolveResourceSelection([], null);
  assert.equal(zero.ok, false);
  assert.equal(zero.code, 'E_NO_RESOURCE');
  assert.equal(zero.exit, 1);

  const one = resolveResourceSelection([refs[0]], null);
  assert.equal(one.ok, true);
  assert.equal(one.ref.resourceId, '@res_a');
  assert.equal(one.typeSource, 'ref');
  assert.equal(one.fromRefs, true);

  const multi = resolveResourceSelection(refs, null);
  assert.equal(multi.ok, false);
  assert.equal(multi.code, 'E_AMBIGUOUS_RESOURCE');
  assert.equal(multi.exit, 2);
  assert.deepEqual(multi.candidates, [
    { resourceId: '@res_a', type: 'mediaId', resourceIdType: 'mediaId' },
    { resourceId: '@res_b', type: 'fileId', resourceIdType: 'fileId' },
  ]);

  const hit = resolveResourceSelection(refs, '@res_b');
  assert.equal(hit.ok, true);
  assert.equal(hit.ref.resourceId, '@res_b');
  assert.equal(hit.fromRefs, true);
  assert.equal(hit.typeSource, 'ref');

  const miss = resolveResourceSelection(refs, '@res_x');
  assert.equal(miss.ok, true);
  assert.equal(miss.ref.resourceId, '@res_x');
  assert.equal(miss.fromRefs, false);
  assert.equal(miss.typeSource, null);

  const notype = resolveResourceSelection([{ resourceId: '@res_n', type: null }], null);
  assert.equal(notype.ok, true);
  assert.equal(notype.typeSource, null);
});

test('listResources：只输出精简字段并保留 index', () => {
  const rows = listResources([
    { resourceId: '@res_a', type: 'mediaId', resourceIdType: 'mediaId', ready: true, messageId: 'm', raw: {} },
    { index: 3, resourceId: '@res_b', type: 'image', resourceIdType: null, ready: null },
  ]);
  assert.deepEqual(rows, [
    { index: 0, resourceId: '@res_a', type: 'mediaId', resourceIdType: 'mediaId', ready: true },
    { index: 3, resourceId: '@res_b', type: 'image', resourceIdType: null, ready: null },
  ]);
});

/* ══ 2. 模块：路径安全 / 文件名 / argv ══════════════════════════════════════ */

test('validateRelativePath：合法相对路径归一与目录模式', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dws-res-path-'));
  mkdirSync(join(cwd, 'out'));

  const a = validateRelativePath('./out/file.bin', { cwd, requireFile: true });
  assert.equal(a.ok, true);
  assert.equal(a.rel, 'out/file.bin');
  assert.equal(a.abs, resolve(cwd, 'out/file.bin'));

  const b = validateRelativePath('file.bin', { cwd, requireFile: true });
  assert.equal(b.ok, true);
  assert.equal(b.rel, 'file.bin');

  const d = validateRelativePath('out/newdir', { cwd, requireFile: false });
  assert.equal(d.ok, true);
  assert.equal(d.rel, 'out/newdir');

  const dot = validateRelativePath('.', { cwd, requireFile: false });
  assert.equal(dot.ok, true);
  assert.equal(dot.rel, '.');

  const slashDir = validateRelativePath('out/', { cwd, requireFile: false });
  assert.equal(slashDir.ok, true);
  assert.equal(slashDir.rel, 'out');
});

test('validateRelativePath：拒绝绝对路径 / ~ / .. / 反斜杠 / 控制字符 / 空 / 末尾斜杠 / 目录', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dws-res-path-'));
  const bad = [
    '', '   ', '/etc/passwd', '/tmp/x.bin', '~/x.bin', '~',
    '../x.bin', 'a/../../b.bin', 'a\\b.bin', 'bad\u0000name.bin', 'bad\nname.bin',
    'out/', '.', './', 'a/.', 'a/..',
  ];
  for (const p of bad) {
    const r = validateRelativePath(p, { cwd, requireFile: true });
    assert.equal(r.ok, false, `should reject ${JSON.stringify(p)}`);
    assert.equal(r.code, 'E_BAD_OUTPUT_PATH');
  }
  // 父级是普通文件 → 拒绝
  writeFileSync(join(cwd, 'plainfile'), 'x');
  const f = validateRelativePath('plainfile/x.bin', { cwd, requireFile: true });
  assert.equal(f.ok, false);
  assert.equal(f.code, 'E_BAD_OUTPUT_PATH');
  // 目录模式同样拒绝逃逸
  assert.equal(validateRelativePath('../out', { cwd, requireFile: false }).ok, false);
  assert.equal(validateRelativePath('/abs/out', { cwd, requireFile: false }).ok, false);
  assert.equal(validateRelativePath('a\\b', { cwd, requireFile: false }).ok, false);
});

test('validateRelativePath：父目录/目标符号链接逃出 cwd → 拒绝；cwd 内链接允许', () => {
  const root = mkdtempSync(join(tmpdir(), 'dws-res-sym-'));
  const cwd = join(root, 'cwd');
  mkdirSync(cwd);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'target.bin'), 'x');

  symlinkSync(outside, join(cwd, 'linkdir'));
  symlinkSync(join(outside, 'missing.bin'), join(cwd, 'broken-link.bin'));
  symlinkSync(join(outside, 'target.bin'), join(cwd, 'escape-target.bin'));

  for (const p of ['linkdir/file.bin', 'linkdir/sub/file.bin', 'linkdir', 'broken-link.bin', 'escape-target.bin']) {
    const requireFile = p !== 'linkdir';
    const r = validateRelativePath(p, { cwd, requireFile });
    assert.equal(r.ok, false, `should reject symlink escape: ${p}`);
    assert.equal(r.code, 'E_BAD_OUTPUT_PATH');
  }

  mkdirSync(join(cwd, 'inside'));
  mkdirSync(join(cwd, 'real'));
  symlinkSync(join(cwd, 'real'), join(cwd, 'inside-link'));
  assert.equal(validateRelativePath('inside-link/file.bin', { cwd, requireFile: true }).ok, true);
  assert.equal(validateRelativePath('inside-link', { cwd, requireFile: false }).ok, true);
});

test('sanitizeFilenamePart / buildResourceFilename：清洗不安全字符、保留扩展名、重名去重', () => {
  assert.equal(sanitizeFilenamePart('@res_demo'), 'res_demo');
  assert.equal(sanitizeFilenamePart('@lQL/ab+c=d'), 'lQL_ab_c_d');
  assert.equal(sanitizeFilenamePart('../../etc/passwd'), 'etc_passwd');
  assert.equal(sanitizeFilenamePart('@/+=', {}), 'res');
  assert.equal(sanitizeFilenamePart(''), 'res');
  assert.equal(sanitizeFilenamePart('a'.repeat(100), { maxLen: 10 }), 'a'.repeat(10));
  assert.equal(/[/\\@+=]/.test(sanitizeFilenamePart('@x/y\\z+=')), false);

  const used = new Set();
  const n1 = buildResourceFilename({ resourceId: '@res_demo', fileName: 'pic.PNG' }, 0, used);
  assert.equal(n1, 'resource-1-res_demo.png');
  const n2 = buildResourceFilename({ resourceId: '@res_demo' }, 1, used);
  assert.equal(n2, 'resource-2-res_demo.bin');
  // 同 index / 重名碰撞 → 追加序号
  const n3 = buildResourceFilename({ resourceId: '@res_demo' }, 1, used);
  assert.equal(n3, 'resource-2-res_demo-2.bin');
  const n4 = buildResourceFilename({ resourceId: '@res_c.pdf' }, 2, used);
  assert.equal(n4, 'resource-3-res_c_pdf.pdf');
});

test('buildResourceDownloadArgs：完整 argv / 无 --yes / 仅 overwrite 带 --overwrite / 缺参抛错', () => {
  const base = { type: 'image', resourceId: '@res_demo', messageId: 'msg_demo', conversationId: 'cid_demo', output: 'out/a.bin' };
  const args = buildResourceDownloadArgs(base);
  assert.deepEqual(args, [
    'chat', '+messages-resource-download',
    '--type', 'image',
    '--resource-id', '@res_demo',
    '--message-id', 'msg_demo',
    '--open-conversation-id', 'cid_demo',
    '--output', 'out/a.bin',
    '--format', 'json',
  ]);
  assert.equal(args.includes('--yes'), false);
  assert.equal(args.includes('--overwrite'), false);

  const ow = buildResourceDownloadArgs({ ...base, output: 'out/a.jpg', overwrite: true });
  assert.deepEqual(ow.slice(-3), ['--overwrite', '--format', 'json']);
  assert.equal(ow.includes('--yes'), false);

  assert.throws(() => buildResourceDownloadArgs({ ...base, output: undefined }), /output/);
  assert.throws(() => buildResourceDownloadArgs({ ...base, type: undefined }), /type/);
});

/* ══ 3. 模块：downloadResource / fetchMessageResources ═════════════════════ */

test('downloadResource：成功写文件并返回 stat / dws 字段', async () => {
  const env = makeFake({ downloadMode: 'ok' });
  const r = await downloadResource({
    type: 'mediaId', resourceId: '@res_demo', messageId: 'msg_demo', conversationId: 'cid_demo',
    output: 'out/test.bin', bin: env.fake, cwd: env.cwd,
  });
  assert.equal(r.ok, true);
  assert.equal(r.output, 'out/test.bin');
  assert.equal(r.path, resolve(env.cwd, 'out/test.bin'));
  assert.equal(r.bytes, 11);
  assert.equal(r.overwritten, false);
  assert.equal(r.localPath, 'out/test.bin');
  assert.equal(r.messageVerified, true);
  assert.equal(r.sizeBytes, 11);
  assert.equal(r.dws.resourceType, 'mediaId');
  assert.equal(existsSync(join(env.cwd, 'out/test.bin')), true);
  assert.equal(readFileSync(join(env.cwd, 'out/test.bin'), 'utf8'), 'FAKEDATA-12');
  assert.equal(readCalls(env.log).length, 1);
});

test('downloadResource：已存在未 overwrite → E_OUTPUT_EXISTS 零 spawn；overwrite 覆盖并带 --overwrite', async () => {
  const env = makeFake({ downloadMode: 'ok' });
  mkdirSync(join(env.cwd, 'out'));
  writeFileSync(join(env.cwd, 'out', 'old.bin'), 'old');
  const base = {
    type: 'mediaId', resourceId: '@res_demo', messageId: 'msg_demo', conversationId: 'cid_demo',
    output: 'out/old.bin', bin: env.fake, cwd: env.cwd,
  };
  const r = await downloadResource(base);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_OUTPUT_EXISTS');
  assert.equal(r.exit, 1);
  assert.equal(readCalls(env.log).length, 0);
  assert.equal(readFileSync(join(env.cwd, 'out', 'old.bin'), 'utf8'), 'old');

  const r2 = await downloadResource({ ...base, overwrite: true });
  assert.equal(r2.ok, true);
  assert.equal(r2.overwritten, true);
  assert.equal(r2.bytes, 11);
  const calls = readCalls(env.log);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].includes('--overwrite'), true);
  assert.equal(calls[0].includes('--yes'), false);
});

test('downloadResource：dws 失败分类 3/4/5；dws 假成功 → E_DOWNLOAD_VERIFY', async () => {
  for (const [mode, code, exit] of [['fail', 'E_DWS_FAILED', 3], ['auth', 'E_AUTH', 4], ['nonjson', 'E_INTERNAL', 5]]) {
    const env = makeFake({ downloadMode: mode });
    const r = await downloadResource({
      type: 'mediaId', resourceId: '@res_demo', messageId: 'msg_demo', conversationId: 'cid_demo',
      output: 'out/a.bin', bin: env.fake, cwd: env.cwd,
    });
    assert.equal(r.ok, false, mode);
    assert.equal(r.code, code, mode);
    assert.equal(r.exit, exit, mode);
  }
  for (const mode of ['noop', 'empty']) {
    const env = makeFake({ downloadMode: mode });
    const r = await downloadResource({
      type: 'mediaId', resourceId: '@res_demo', messageId: 'msg_demo', conversationId: 'cid_demo',
      output: 'out/a.bin', bin: env.fake, cwd: env.cwd,
    });
    assert.equal(r.ok, false, mode);
    assert.equal(r.code, 'E_DOWNLOAD_VERIFY', mode);
    assert.equal(r.exit, 1, mode);
  }
});

test('classifyDwsFailure：spawn_error/timeout/非 JSON/鉴权/业务失败', () => {
  assert.equal(classifyDwsFailure({ data: { error: { type: 'spawn_error', message: 'x' } } }).exit, 5);
  assert.equal(classifyDwsFailure({ data: { error: { type: 'timeout' } } }).exit, 5);
  assert.equal(classifyDwsFailure({ data: { _raw: 'noise' }, parsed: false }).exit, 5);
  assert.equal(classifyDwsFailure({ data: { error: { category: 'auth' } }, raw: '' }).exit, 4);
  const biz = classifyDwsFailure({ data: { error: { category: 'api', message: 'bad' } }, raw: '', code: 1 });
  assert.equal(biz.exit, 3);
  assert.equal(biz.code, 'E_DWS_FAILED');
});

test('fetchMessageResources：解析 refs / 0 消息 → E_MESSAGE_NOT_FOUND / 失败分类', async () => {
  const msg = { messageId: 'msg_demo', conversationId: 'cid_demo', resourceRefs: [refOf('@res_a', 'image')] };
  const env = makeFake({ mgetPayload: { messages: [msg], failures: [], failedCount: 0, complete: true } });
  const r = await fetchMessageResources({ messageId: 'msg_demo', bin: env.fake, cwd: env.cwd });
  assert.equal(r.ok, true);
  assert.equal(r.refs.length, 1);
  assert.equal(r.refs[0].resourceId, '@res_a');
  assert.equal(r.refs[0].type, 'image');
  assert.equal(r.message.messageId, 'msg_demo');
  assert.deepEqual(r.argv, ['chat', '+messages-mget', '--msg-ids', 'msg_demo', '--no-reactions', '--no-threads', '--format', 'json']);

  const empty = makeFake({ mgetPayload: { messages: [], failures: [], failedCount: 0, complete: true } });
  const r0 = await fetchMessageResources({ messageId: 'msg_demo', bin: empty.fake, cwd: empty.cwd });
  assert.equal(r0.ok, false);
  assert.equal(r0.code, 'E_MESSAGE_NOT_FOUND');
  assert.equal(r0.exit, 1);

  for (const [mode, code, exit] of [['fail', 'E_DWS_FAILED', 3], ['auth', 'E_AUTH', 4], ['nonjson', 'E_INTERNAL', 5]]) {
    const e2 = makeFake({ mgetMode: mode });
    const x = await fetchMessageResources({ messageId: 'msg_demo', bin: e2.fake, cwd: e2.cwd });
    assert.equal(x.ok, false, mode);
    assert.equal(x.code, code, mode);
    assert.equal(x.exit, exit, mode);
  }
});

/* ══ 4. CLI：read resource 单资源 ══════════════════════════════════════════ */

test('CLI read resource：直给 resource-id 真下载（默认 mediaId/dws-default；零 mget；只写目标文件）', async () => {
  const env = makeFake({ downloadMode: 'ok' });
  const t = await cliSingle(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'out/file.bin',
  ]);
  assert.equal(t.code, 0);
  assert.equal(t.envelope.ok, true);
  assert.equal(t.envelope.command, 'read.resource');
  assert.equal(t.envelope.dryRun, false);
  assert.equal(t.envelope.conversationId, 'cid_demo');
  assert.equal(t.envelope.messageId, 'msg_demo');
  assert.equal(t.envelope.resourceId, '@res_demo');
  assert.equal(t.envelope.type, 'mediaId');
  assert.equal(t.envelope.typeSource, 'dws-default');
  assert.equal(t.envelope.output, 'out/file.bin');
  assert.equal(t.envelope.path, resolve(env.cwd, 'out/file.bin'));
  assert.equal(t.envelope.bytes, 11);
  assert.equal(t.envelope.overwritten, false);
  assert.equal(t.envelope.localPath, 'out/file.bin');
  assert.equal(t.envelope.messageVerified, true);
  assert.equal(t.envelope.sizeBytes, 11);

  // 只写下载目标（cwd 内无 DB / 其他文件）
  assert.deepEqual(readdirSync(env.cwd), ['out']);
  assert.deepEqual(readdirSync(join(env.cwd, 'out')), ['file.bin']);

  assert.equal(t.calls.length, 1);
  assert.deepEqual(t.calls[0], [
    'chat', '+messages-resource-download',
    '--type', 'mediaId',
    '--resource-id', '@res_demo',
    '--message-id', 'msg_demo',
    '--open-conversation-id', 'cid_demo',
    '--output', 'out/file.bin',
    '--format', 'json',
  ]);
  assert.equal(t.calls[0].includes('--yes'), false);
  assert.equal(t.calls[0].includes('--overwrite'), false);
  assert.match(t.stdout, /\n  "ok": true/);
  assert.match(t.stderr, /\[dws-hub read\.resource\]/);
});

test('CLI read resource：显式 --type（flag）、--overwrite 透传、--json 单行', async () => {
  const env = makeFake({ downloadMode: 'ok' });
  mkdirSync(join(env.cwd, 'out'));
  writeFileSync(join(env.cwd, 'out', 'pic.jpg'), 'old');
  const t = await cliSingle(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--type', 'image',
    '--output', 'out/pic.jpg', '--overwrite', '--json',
  ]);
  assert.equal(t.code, 0);
  assert.equal(t.envelope.type, 'image');
  assert.equal(t.envelope.typeSource, 'flag');
  assert.equal(t.envelope.overwritten, true);
  assert.equal(t.envelope.bytes, 11);
  assert.equal(t.stdout.trim().split('\n').length, 1);
  assert.deepEqual(t.calls[0], [
    'chat', '+messages-resource-download',
    '--type', 'image',
    '--resource-id', '@res_demo',
    '--message-id', 'msg_demo',
    '--open-conversation-id', 'cid_demo',
    '--output', 'out/pic.jpg',
    '--overwrite',
    '--format', 'json',
  ]);
});

test('CLI read resource：目标已存在未 overwrite → exit 1 E_OUTPUT_EXISTS 零 spawn（含无 resource-id 提前拦截）', async () => {
  const env = makeFake({ downloadMode: 'ok' });
  mkdirSync(join(env.cwd, 'out'));
  writeFileSync(join(env.cwd, 'out', 'file.bin'), 'keep');
  const t = await cliSingle(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'out/file.bin',
  ]);
  assert.equal(t.code, 1);
  assert.equal(t.envelope.ok, false);
  assert.equal(t.envelope.code, 'E_OUTPUT_EXISTS');
  assert.equal(t.calls.length, 0);
  assert.equal(readFileSync(join(env.cwd, 'out', 'file.bin'), 'utf8'), 'keep');

  const env2 = makeFake({ downloadMode: 'ok', mgetPayload: withRefs([refOf('@res_a', 'image')]) });
  mkdirSync(join(env2.cwd, 'out'));
  writeFileSync(join(env2.cwd, 'out', 'file.bin'), 'keep');
  const t2 = await cliSingle(env2, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output', 'out/file.bin',
  ]);
  assert.equal(t2.code, 1);
  assert.equal(t2.envelope.code, 'E_OUTPUT_EXISTS');
  assert.equal(t2.calls.length, 0);
});

test('CLI read resource：省略 resource-id 走 mget（1 选中 / 0 / 多 / 缺 type）', async () => {
  const one = makeFake({ downloadMode: 'ok', mgetPayload: withRefs([refOf('@res_a', 'image')]) });
  const t1 = await cliSingle(one, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output', 'out/pic.bin',
  ]);
  assert.equal(t1.code, 0);
  assert.equal(t1.envelope.resourceId, '@res_a');
  assert.equal(t1.envelope.type, 'image');
  assert.equal(t1.envelope.typeSource, 'ref');
  assert.equal(t1.calls.length, 2);
  assert.deepEqual(t1.calls[0], ['chat', '+messages-mget', '--msg-ids', 'msg_demo', '--no-reactions', '--no-threads', '--format', 'json']);
  assert.deepEqual(t1.calls[1], [
    'chat', '+messages-resource-download',
    '--type', 'image',
    '--resource-id', '@res_a',
    '--message-id', 'msg_demo',
    '--open-conversation-id', 'cid_demo',
    '--output', 'out/pic.bin',
    '--format', 'json',
  ]);
  assert.equal(t1.calls[1].includes('--yes'), false);

  const zero = makeFake({ mgetPayload: withRefs([]) });
  const t0 = await cliSingle(zero, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output', 'out/pic.bin',
  ]);
  assert.equal(t0.code, 1);
  assert.equal(t0.envelope.ok, false);
  assert.equal(t0.envelope.code, 'E_NO_RESOURCE');
  assert.equal(t0.calls.length, 1);

  const multi = makeFake({ mgetPayload: withRefs([refOf('@res_a', 'image'), refOf('@res_b', 'fileId')]) });
  const tm = await cliSingle(multi, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output', 'out/pic.bin',
  ]);
  assert.equal(tm.code, 2);
  assert.equal(tm.envelope.ok, false);
  assert.equal(tm.envelope.code, 'E_AMBIGUOUS_RESOURCE');
  assert.deepEqual(tm.envelope.candidates, [
    { resourceId: '@res_a', type: 'image', resourceIdType: 'image' },
    { resourceId: '@res_b', type: 'fileId', resourceIdType: 'fileId' },
  ]);
  assert.equal(tm.calls.length, 1);
  assert.equal(tm.calls.some((c) => c.includes('+messages-resource-download')), false);

  const noType = makeFake({ mgetPayload: withRefs([{ resourceId: '@res_n', download: { ready: true } }]) });
  const tn = await cliSingle(noType, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output', 'out/pic.bin',
  ]);
  assert.equal(tn.code, 2);
  assert.equal(tn.envelope.code, 'E_TYPE_REQUIRED');
  assert.equal(tn.calls.length, 1);
});

test('CLI read resource：显式 --type 覆盖 ref 类型（flag）；ref 无 type 但显式 --type 可用', async () => {
  const env = makeFake({
    downloadMode: 'ok',
    mgetPayload: withRefs([{ resourceId: '@res_n', download: { ready: true } }]),
  });
  const t = await cliSingle(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--type', 'fileId', '--output', 'out/doc.bin',
  ]);
  assert.equal(t.code, 0);
  assert.equal(t.envelope.type, 'fileId');
  assert.equal(t.envelope.typeSource, 'flag');
  assert.equal(t.calls[1].includes('--type'), true);
  assert.equal(t.calls[1][t.calls[1].indexOf('--type') + 1], 'fileId');
});

test('CLI read resource：mget 0 条 → E_MESSAGE_NOT_FOUND exit 1；mget 失败 3/4/5', async () => {
  const missing = makeFake({ mgetPayload: { messages: [], failures: [], failedCount: 0, complete: true } });
  const t = await cliSingle(missing, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output', 'out/a.bin',
  ]);
  assert.equal(t.code, 1);
  assert.equal(t.envelope.code, 'E_MESSAGE_NOT_FOUND');
  assert.equal(t.calls.length, 1);

  for (const [mode, code, exit] of [['fail', 'E_DWS_FAILED', 3], ['auth', 'E_AUTH', 4], ['nonjson', 'E_INTERNAL', 5]]) {
    const env = makeFake({ mgetMode: mode });
    const x = await cliSingle(env, [
      '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output', 'out/a.bin',
    ]);
    assert.equal(x.code, exit, mode);
    assert.equal(x.envelope.ok, false, mode);
    assert.equal(x.envelope.code, code, mode);
    assert.equal(x.calls.length, 1, mode);
  }
});

test('CLI read resource：路径逃逸/非法参数 exit 2 零 spawn', async () => {
  const badOutputs = [
    '', '   ', '/abs/file.bin', '~/file.bin', '../file.bin', 'a/../../b.bin',
    'a\\b.bin', 'bad\u0000.bin', 'bad\n.bin', 'out/', '.', './',
  ];
  for (const out of badOutputs) {
    const env = makeFake({ downloadMode: 'ok' });
    const t = await cliSingle(env, [
      '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
      '--resource-id', '@res_demo', '--output', out,
    ]);
    assert.equal(t.code, 2, `output=${JSON.stringify(out)}`);
    assert.equal(t.envelope.ok, false);
    assert.equal(t.calls.length, 0, `zero spawn for ${JSON.stringify(out)}`);
    assert.ok(
      ['E_BAD_OUTPUT_PATH', 'E_BAD_VALUE'].includes(t.envelope.code),
      `code=${t.envelope.code} output=${JSON.stringify(out)}`,
    );
  }

  // 父目录符号链接逃逸
  const env = makeFake({ downloadMode: 'ok' });
  const outside = join(dirname(env.cwd), 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(env.cwd, 'linkdir'));
  const ts = await cliSingle(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'linkdir/x.bin',
  ]);
  assert.equal(ts.code, 2);
  assert.equal(ts.envelope.code, 'E_BAD_OUTPUT_PATH');
  assert.equal(ts.calls.length, 0);

  // 无 resource-id 时也必须在 mget 前拦截
  const env2 = makeFake({ downloadMode: 'ok', mgetPayload: withRefs([refOf('@res_a', 'image')]) });
  const t2 = await cliSingle(env2, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output', '../x.bin',
  ]);
  assert.equal(t2.code, 2);
  assert.equal(t2.calls.length, 0);

  // 未知参数 / 缺必填 / 非法 type / 缺值 / 位置参数
  const env3 = makeFake({});
  for (const argv of [
    ['--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output', 'out/a.bin', '--bogus', 'x'],
    ['--conversation-id', 'cid_demo', '--message-id', 'msg_demo'],
    ['--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--resource-id', '@res_demo', '--output', 'out/a.bin', '--type', 'video'],
    ['--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--resource-id', '@res_demo', '--output'],
    ['positional'],
  ]) {
    const x = await cliSingle(env3, argv);
    assert.equal(x.code, 2, argv.join(' '));
    assert.equal(x.envelope.ok, false, argv.join(' '));
    assert.equal(x.calls.length, 0, argv.join(' '));
  }
});

test('CLI read resource：--json 错误信封单行 + stderr 中文提示', async () => {
  const env = makeFake({});
  const t = await cliSingle(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--output', '../x.bin', '--json',
  ]);
  assert.equal(t.code, 2);
  assert.equal(t.stdout.trim().split('\n').length, 1);
  assert.equal(t.envelope.ok, false);
  assert.match(t.stderr, /\[dws-hub read\.resource\]/);
});

test('CLI read resource：dws 假成功（无文件 / 0 字节）→ E_DOWNLOAD_VERIFY exit 1', async () => {
  for (const mode of ['noop', 'empty']) {
    const env = makeFake({ downloadMode: mode });
    const t = await cliSingle(env, [
      '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
      '--resource-id', '@res_demo', '--output', 'out/a.bin',
    ]);
    assert.equal(t.code, 1, mode);
    assert.equal(t.envelope.ok, false, mode);
    assert.equal(t.envelope.code, 'E_DOWNLOAD_VERIFY', mode);
    assert.equal(t.calls.length, 1, mode);
  }
});

test('CLI read resource：dws 下载失败 3/4/5；spawn 失败 → 5；--bin 优先于 env.DWS_BIN', async () => {
  for (const [mode, code, exit] of [['fail', 'E_DWS_FAILED', 3], ['auth', 'E_AUTH', 4], ['nonjson', 'E_INTERNAL', 5]]) {
    const env = makeFake({ downloadMode: mode });
    const t = await cliSingle(env, [
      '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
      '--resource-id', '@res_demo', '--output', 'out/a.bin',
    ]);
    assert.equal(t.code, exit, mode);
    assert.equal(t.envelope.ok, false, mode);
    assert.equal(t.envelope.code, code, mode);
  }

  // env.DWS_BIN 指向不存在可执行文件 → spawn 失败 exit 5
  const envBad = makeFake({ downloadMode: 'ok' });
  const capBad = makeIo(envBad, { useBinFlag: true });
  const codeBad = await runReadResource([
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'out/a.bin',
  ], capBad.io);
  const envlBad = parseEnvelope(capBad.stdout());
  assert.equal(codeBad, 5);
  assert.equal(envlBad.code, 'E_INTERNAL');
  assert.match(envlBad.message, /无法启动 dws/);

  // --bin 优先于 env.DWS_BIN
  const envOk = makeFake({ downloadMode: 'ok' });
  const capOk = makeIo(envOk, { useBinFlag: true });
  const codeOk = await runReadResource([
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'out/a.bin', '--bin', envOk.fake,
  ], capOk.io);
  assert.equal(codeOk, 0);
  assert.equal(parseEnvelope(capOk.stdout()).ok, true);
  assert.equal(readCalls(envOk.log).length, 1);
});

test('CLI read resource：dry-run 不 spawn 下载（直给 resource-id 零 spawn；无 resource-id 仅 mget）', async () => {
  const env = makeFake({ downloadMode: 'ok' });
  const t = await cliSingle(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'out/dry.bin', '--dry-run',
  ]);
  assert.equal(t.code, 0);
  assert.equal(t.envelope.ok, true);
  assert.equal(t.envelope.dryRun, true);
  assert.equal(t.envelope.resourceId, '@res_demo');
  assert.equal(t.envelope.type, 'mediaId');
  assert.equal(t.envelope.typeSource, 'dws-default');
  assert.equal(t.envelope.output, 'out/dry.bin');
  assert.equal(t.envelope.path, resolve(env.cwd, 'out/dry.bin'));
  assert.deepEqual(t.envelope.argv, [
    'chat', '+messages-resource-download',
    '--type', 'mediaId',
    '--resource-id', '@res_demo',
    '--message-id', 'msg_demo',
    '--open-conversation-id', 'cid_demo',
    '--output', 'out/dry.bin',
    '--format', 'json',
  ]);
  assert.equal(t.calls.length, 0);
  assert.equal(existsSync(join(env.cwd, 'out')), false);

  const env2 = makeFake({ downloadMode: 'ok', mgetPayload: withRefs([refOf('@res_a', 'fileId')]) });
  const t2 = await cliSingle(env2, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--output', 'out/dry.bin', '--dry-run',
  ]);
  assert.equal(t2.code, 0);
  assert.equal(t2.envelope.dryRun, true);
  assert.equal(t2.envelope.resourceId, '@res_a');
  assert.equal(t2.envelope.type, 'fileId');
  assert.equal(t2.envelope.typeSource, 'ref');
  assert.equal(t2.calls.length, 1);
  assert.deepEqual(t2.calls[0], ['chat', '+messages-mget', '--msg-ids', 'msg_demo', '--no-reactions', '--no-threads', '--format', 'json']);
  assert.equal(t2.calls.some((c) => c.includes('+messages-resource-download')), false);
  assert.equal(existsSync(join(env2.cwd, 'out')), false);
});

/* ══ 5. CLI：read resources 批量 / 列举 ════════════════════════════════════ */

test('CLI read resources --list：列出 refs（0 refs 也 ok:true count:0，不下载不建目录）', async () => {
  const refs = [
    refOf('@res_a', 'mediaId'),
    refOf('@res_b', 'fileId'),
    refOf('@res_c', 'image'),
    {
      ...refOf('@res_d', 'file'),
      download: {
        arguments: {
          'message-id': 'msg_demo', 'open-conversation-id': 'cid_demo',
          'resource-id': '@res_d', type: 'file',
        },
        ready: false, missing: ['x'],
      },
    },
  ];
  const env = makeFake({ mgetPayload: withRefs(refs) });
  const t = await cliBatch(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out', '--list',
  ]);
  assert.equal(t.code, 0);
  assert.equal(t.envelope.ok, true);
  assert.equal(t.envelope.command, 'read.resources');
  assert.equal(t.envelope.list, true);
  assert.equal(t.envelope.conversationId, 'cid_demo');
  assert.equal(t.envelope.messageId, 'msg_demo');
  assert.equal(t.envelope.count, 4);
  assert.deepEqual(t.envelope.resources, [
    { index: 0, resourceId: '@res_a', type: 'mediaId', resourceIdType: 'mediaId', ready: true },
    { index: 1, resourceId: '@res_b', type: 'fileId', resourceIdType: 'fileId', ready: true },
    { index: 2, resourceId: '@res_c', type: 'image', resourceIdType: 'image', ready: true },
    { index: 3, resourceId: '@res_d', type: 'file', resourceIdType: 'file', ready: false },
  ]);
  assert.equal(t.calls.length, 1); // 仅 mget
  assert.equal(t.calls[0].includes('+messages-mget'), true);
  assert.equal(existsSync(join(env.cwd, 'out')), false);

  const empty = makeFake({ mgetPayload: withRefs([]) });
  const t0 = await cliBatch(empty, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out', '--list',
  ]);
  assert.equal(t0.code, 0);
  assert.equal(t0.envelope.ok, true);
  assert.equal(t0.envelope.list, true);
  assert.equal(t0.envelope.count, 0);
  assert.deepEqual(t0.envelope.resources, []);
  assert.equal(t0.calls.length, 1);
});

test('CLI read resources：批量下载安全命名 / 保留扩展名 / 建目录 / 逐项 argv', async () => {
  const refs = [
    refOf('@res_a', 'image', { fileName: 'pic.PNG' }),
    refOf('@res_b', 'fileId'),
    refOf('@res_c.pdf', 'file'),
  ];
  const env = makeFake({ downloadMode: 'ok', mgetPayload: withRefs(refs) });
  const t = await cliBatch(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out/sub',
  ]);
  assert.equal(t.code, 0);
  assert.equal(t.envelope.ok, true);
  assert.equal(t.envelope.command, 'read.resources');
  assert.equal(t.envelope.dryRun, false);
  assert.equal(t.envelope.count, 3);
  assert.equal(t.envelope.succeeded, 3);
  assert.equal(t.envelope.failed, 0);
  assert.deepEqual(t.envelope.results.map((r) => r.output), [
    'out/sub/resource-1-res_a.png',
    'out/sub/resource-2-res_b.bin',
    'out/sub/resource-3-res_c_pdf.pdf',
  ]);
  assert.equal(t.envelope.results.every((r) => r.ok && r.bytes === 11), true);

  for (const name of ['resource-1-res_a.png', 'resource-2-res_b.bin', 'resource-3-res_c_pdf.pdf']) {
    assert.equal(existsSync(join(env.cwd, 'out', 'sub', name)), true, name);
  }

  assert.equal(t.calls.length, 4); // mget + 3 downloads
  assert.deepEqual(t.calls[0], ['chat', '+messages-mget', '--msg-ids', 'msg_demo', '--no-reactions', '--no-threads', '--format', 'json']);
  assert.deepEqual(t.calls[1], [
    'chat', '+messages-resource-download', '--type', 'image',
    '--resource-id', '@res_a', '--message-id', 'msg_demo', '--open-conversation-id', 'cid_demo',
    '--output', 'out/sub/resource-1-res_a.png', '--format', 'json',
  ]);
  assert.deepEqual(t.calls[2], [
    'chat', '+messages-resource-download', '--type', 'fileId',
    '--resource-id', '@res_b', '--message-id', 'msg_demo', '--open-conversation-id', 'cid_demo',
    '--output', 'out/sub/resource-2-res_b.bin', '--format', 'json',
  ]);
  assert.deepEqual(t.calls[3], [
    'chat', '+messages-resource-download', '--type', 'file',
    '--resource-id', '@res_c.pdf', '--message-id', 'msg_demo', '--open-conversation-id', 'cid_demo',
    '--output', 'out/sub/resource-3-res_c_pdf.pdf', '--format', 'json',
  ]);
  assert.equal(t.calls.every((c) => !c.includes('--yes')), true);
});

test('CLI read resources：部分失败不中断其余项，逐项结果，整体 exit 1', async () => {
  const refs = [refOf('@res_a', 'image'), refOf('@res_b', 'fileId'), refOf('@res_c', 'file')];
  const env = makeFake({ downloadMode: 'ok', mgetPayload: withRefs(refs), failResourceId: '@res_b' });
  const t = await cliBatch(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out',
  ]);
  assert.equal(t.code, 1);
  assert.equal(t.envelope.ok, false);
  assert.equal(t.envelope.code, 'E_PARTIAL_FAILED');
  assert.equal(t.envelope.count, 3);
  assert.equal(t.envelope.succeeded, 2);
  assert.equal(t.envelope.failed, 1);
  assert.equal(t.envelope.results.length, 3);
  assert.equal(t.envelope.results[0].ok, true);
  assert.equal(t.envelope.results[1].ok, false);
  assert.equal(t.envelope.results[1].resourceId, '@res_b');
  assert.equal(t.envelope.results[1].code, 'E_DWS_FAILED');
  assert.equal(t.envelope.results[1].exit, 3);
  assert.ok(t.envelope.results[1].error);
  assert.equal(t.envelope.results[2].ok, true);
  assert.equal(existsSync(join(env.cwd, 'out', 'resource-1-res_a.bin')), true);
  assert.equal(existsSync(join(env.cwd, 'out', 'resource-2-res_b.bin')), false);
  assert.equal(existsSync(join(env.cwd, 'out', 'resource-3-res_c.bin')), true);
  assert.equal(t.calls.length, 4); // mget + 3 downloads（未中断）
});

test('CLI read resources：全部失败也 exit 1（E_RESOURCE_DOWNLOAD_FAILED）', async () => {
  const refs = [refOf('@res_a', 'image'), refOf('@res_b', 'fileId')];
  const env = makeFake({ downloadMode: 'fail', mgetPayload: withRefs(refs) });
  const t = await cliBatch(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out',
  ]);
  assert.equal(t.code, 1);
  assert.equal(t.envelope.ok, false);
  assert.equal(t.envelope.code, 'E_RESOURCE_DOWNLOAD_FAILED');
  assert.equal(t.envelope.succeeded, 0);
  assert.equal(t.envelope.failed, 2);
  assert.equal(t.calls.length, 3);
});

test('CLI read resources：已存在未 overwrite → 该项 E_OUTPUT_EXISTS 零 spawn 且不覆盖；overwrite 透传', async () => {
  const refs = [refOf('@res_a', 'image'), refOf('@res_b', 'fileId')];
  const env = makeFake({ downloadMode: 'ok', mgetPayload: withRefs(refs) });
  mkdirSync(join(env.cwd, 'out'));
  writeFileSync(join(env.cwd, 'out', 'resource-1-res_a.bin'), 'OLD');
  const t = await cliBatch(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out',
  ]);
  assert.equal(t.code, 1);
  assert.equal(t.envelope.ok, false);
  assert.equal(t.envelope.code, 'E_PARTIAL_FAILED');
  assert.equal(t.envelope.results[0].ok, false);
  assert.equal(t.envelope.results[0].code, 'E_OUTPUT_EXISTS');
  assert.equal(t.envelope.results[0].exit, 1);
  assert.equal(t.envelope.results[1].ok, true);
  assert.equal(readFileSync(join(env.cwd, 'out', 'resource-1-res_a.bin'), 'utf8'), 'OLD');
  assert.equal(t.calls.length, 2); // mget + 仅第二项下载

  const env2 = makeFake({ downloadMode: 'ok', mgetPayload: withRefs(refs) });
  mkdirSync(join(env2.cwd, 'out'));
  writeFileSync(join(env2.cwd, 'out', 'resource-1-res_a.bin'), 'OLD');
  const t2 = await cliBatch(env2, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out', '--overwrite',
  ]);
  assert.equal(t2.code, 0);
  assert.equal(t2.envelope.ok, true);
  assert.equal(t2.envelope.results[0].overwritten, true);
  assert.equal(readCalls(env2.log).length, 3);
  assert.equal(readCalls(env2.log)[1].includes('--overwrite'), true);
  assert.equal(readCalls(env2.log)[1].includes('--yes'), false);
});

test('CLI read resources：dry-run 不 spawn 下载、不建目录，返回每项 argv 计划', async () => {
  const refs = [refOf('@res_a', 'image'), refOf('@res_b', 'fileId')];
  const env = makeFake({ downloadMode: 'ok', mgetPayload: withRefs(refs) });
  const t = await cliBatch(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out', '--dry-run',
  ]);
  assert.equal(t.code, 0);
  assert.equal(t.envelope.ok, true);
  assert.equal(t.envelope.dryRun, true);
  assert.equal(t.envelope.count, 2);
  assert.equal(t.calls.length, 1); // 仅 mget
  assert.equal(t.calls[0].includes('+messages-mget'), true);
  assert.equal(existsSync(join(env.cwd, 'out')), false);
  assert.deepEqual(t.envelope.results.map((r) => r.output), [
    'out/resource-1-res_a.bin',
    'out/resource-2-res_b.bin',
  ]);
  assert.deepEqual(t.envelope.results[0].argv, [
    'chat', '+messages-resource-download', '--type', 'image',
    '--resource-id', '@res_a', '--message-id', 'msg_demo', '--open-conversation-id', 'cid_demo',
    '--output', 'out/resource-1-res_a.bin', '--format', 'json',
  ]);
});

test('CLI read resources：输出目录逃逸 / 未知参数 exit 2 零 spawn；0 refs 下载 → E_NO_RESOURCE exit 1', async () => {
  for (const dir of ['../out', '/abs/out', '~/out', 'a\\b', 'bad\u0000dir', 'a/../../b']) {
    const env = makeFake({ downloadMode: 'ok', mgetPayload: withRefs([refOf('@res_a', 'image')]) });
    const t = await cliBatch(env, [
      '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', dir,
    ]);
    assert.equal(t.code, 2, JSON.stringify(dir));
    assert.equal(t.envelope.ok, false, JSON.stringify(dir));
    assert.equal(t.envelope.code, 'E_BAD_OUTPUT_PATH', JSON.stringify(dir));
    assert.equal(t.calls.length, 0, JSON.stringify(dir));
  }

  // 符号链接目录逃逸
  const envSym = makeFake({ downloadMode: 'ok', mgetPayload: withRefs([refOf('@res_a', 'image')]) });
  const outside = join(dirname(envSym.cwd), 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(envSym.cwd, 'linkdir'));
  const ts = await cliBatch(envSym, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'linkdir',
  ]);
  assert.equal(ts.code, 2);
  assert.equal(ts.envelope.code, 'E_BAD_OUTPUT_PATH');
  assert.equal(ts.calls.length, 0);

  // 缺 output-dir / 未知参数（--type 不在批量契约内）/ 位置参数
  const envBad = makeFake({});
  for (const argv of [
    ['--conversation-id', 'cid_demo', '--message-id', 'msg_demo'],
    ['--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out', '--type', 'image'],
    ['--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out', 'extra'],
  ]) {
    const x = await cliBatch(envBad, argv);
    assert.equal(x.code, 2, argv.join(' '));
    assert.equal(x.envelope.ok, false, argv.join(' '));
    assert.equal(x.calls.length, 0, argv.join(' '));
  }

  // 0 refs 下载模式 → E_NO_RESOURCE exit 1（只 mget）
  const envZero = makeFake({ mgetPayload: withRefs([]) });
  const t0 = await cliBatch(envZero, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out',
  ]);
  assert.equal(t0.code, 1);
  assert.equal(t0.envelope.code, 'E_NO_RESOURCE');
  assert.equal(t0.calls.length, 1);
});

test('CLI read resources：mget 失败映射 3/4/5 且 0 消息 → E_MESSAGE_NOT_FOUND exit 1', async () => {
  const missing = makeFake({ mgetPayload: { messages: [], failures: [], failedCount: 0, complete: true } });
  const t = await cliBatch(missing, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out',
  ]);
  assert.equal(t.code, 1);
  assert.equal(t.envelope.code, 'E_MESSAGE_NOT_FOUND');
  for (const [mode, code, exit] of [['fail', 'E_DWS_FAILED', 3], ['auth', 'E_AUTH', 4], ['nonjson', 'E_INTERNAL', 5]]) {
    const env = makeFake({ mgetMode: mode });
    const x = await cliBatch(env, [
      '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out',
    ]);
    assert.equal(x.code, exit, mode);
    assert.equal(x.envelope.code, code, mode);
    assert.equal(x.calls.length, 1, mode);
  }
});

/* ══ 6. redteam 修复：--overwrite 假成功 / 批量鉴权聚合 / 超时 SIGTERM→SIGKILL ══ */

test('CLI read resource：--overwrite 旧文件 + dws 假成功不改文件 → E_DOWNLOAD_VERIFY exit 1', async () => {
  const env = makeFake({ downloadMode: 'unchanged' });
  mkdirSync(join(env.cwd, 'out'));
  writeFileSync(join(env.cwd, 'out', 'stale.bin'), 'OLD5!');
  const t = await cliSingle(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'out/stale.bin', '--overwrite',
  ]);
  assert.equal(t.code, 1);
  assert.equal(t.envelope.ok, false);
  assert.equal(t.envelope.code, 'E_DOWNLOAD_VERIFY');
  assert.equal(t.calls.length, 1);
  assert.equal(readFileSync(join(env.cwd, 'out', 'stale.bin'), 'utf8'), 'OLD5!');
});

test('CLI read resource：dws 返回的 sizeBytes / localPath 与实际不一致 → E_DOWNLOAD_VERIFY exit 1', async () => {
  const envSize = makeFake({ downloadMode: 'badsize' });
  const ts = await cliSingle(envSize, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'out/size.bin',
  ]);
  assert.equal(ts.code, 1);
  assert.equal(ts.envelope.ok, false);
  assert.equal(ts.envelope.code, 'E_DOWNLOAD_VERIFY');
  assert.match(ts.envelope.message, /sizeBytes/);

  const envPath = makeFake({ downloadMode: 'badpath' });
  const tp = await cliSingle(envPath, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'out/path.bin',
  ]);
  assert.equal(tp.code, 1);
  assert.equal(tp.envelope.ok, false);
  assert.equal(tp.envelope.code, 'E_DOWNLOAD_VERIFY');
  assert.match(tp.envelope.message, /localPath/);
});

test('CLI read resources：全部项鉴权失败 → exit 4 / code E_AUTH（保留 results）', async () => {
  const env = makeFake({
    downloadMode: 'auth',
    mgetPayload: withRefs([refOf('@res_a', 'image')]),
  });
  const t = await cliBatch(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out',
  ]);
  assert.equal(t.code, 4);
  assert.equal(t.envelope.ok, false);
  assert.equal(t.envelope.code, 'E_AUTH');
  assert.equal(t.envelope.failed, 1);
  assert.equal(t.envelope.authFailed, 1);
  assert.equal(t.envelope.results.length, 1);
  assert.equal(t.envelope.results[0].code, 'E_AUTH');
  assert.equal(t.envelope.results[0].exit, 4);
  assert.equal(t.calls.length, 2); // mget + download
  assert.match(t.stderr, /\[dws-hub read\.resources\]/);
});

test('CLI read resources：部分成功 + 部分鉴权失败保持 exit 1（E_PARTIAL_FAILED + authFailed）', async () => {
  const refs = [refOf('@res_a', 'image'), refOf('@res_b', 'fileId')];
  const env = makeFake({ downloadMode: 'ok', mgetPayload: withRefs(refs), authResourceId: '@res_b' });
  const t = await cliBatch(env, [
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo', '--output-dir', 'out',
  ]);
  assert.equal(t.code, 1);
  assert.equal(t.envelope.ok, false);
  assert.equal(t.envelope.code, 'E_PARTIAL_FAILED');
  assert.equal(t.envelope.succeeded, 1);
  assert.equal(t.envelope.failed, 1);
  assert.equal(t.envelope.authFailed, 1);
  assert.match(t.envelope.hint, /鉴权/);
  assert.equal(t.envelope.results[0].ok, true);
  assert.equal(t.envelope.results[1].code, 'E_AUTH');
  assert.equal(t.envelope.results[1].exit, 4);
});

test('downloadResource：超时先 SIGTERM（fake dws 捕获）→ E_INTERNAL exit 5，只 resolve 一次', async () => {
  const env = makeFake({ downloadMode: 'term' });
  const started = Date.now();
  const r = await downloadResource({
    type: 'mediaId', resourceId: '@res_demo', messageId: 'msg_demo', conversationId: 'cid_demo',
    output: 'out/a.bin', bin: env.fake, cwd: env.cwd, timeoutMs: 1500,
  });
  const elapsed = Date.now() - started;
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_INTERNAL');
  assert.equal(r.exit, 5);
  assert.match(r.message, /超时/);
  assert.equal(existsSync(env.termMark), true);
  assert.equal(readFileSync(env.termMark, 'utf8'), 'TERM');
  assert.ok(elapsed >= 1400, `elapsed=${elapsed}`);
  assert.ok(elapsed < 3800, `elapsed=${elapsed}`);
});

test('downloadResource：SIGTERM 被忽略约 2s 后 SIGKILL 收口 timeout；CLI 超时注入 → exit 5', async () => {
  const env = makeFake({ downloadMode: 'ignoreterm' });
  const started = Date.now();
  const r = await downloadResource({
    type: 'mediaId', resourceId: '@res_demo', messageId: 'msg_demo', conversationId: 'cid_demo',
    output: 'out/a.bin', bin: env.fake, cwd: env.cwd, timeoutMs: 800,
  });
  const elapsed = Date.now() - started;
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_INTERNAL');
  assert.equal(r.exit, 5);
  assert.match(r.message, /超时/);
  assert.ok(elapsed >= 2600, `elapsed=${elapsed}`);
  assert.ok(elapsed < 6000, `elapsed=${elapsed}`);

  // CLI 内部注入 timeoutMs（io.timeoutMs，非 CLI flag）：超时也映射 E_INTERNAL/exit5
  const envCli = makeFake({ downloadMode: 'term' });
  const cap = makeIo(envCli);
  const code = await runReadResource([
    '--conversation-id', 'cid_demo', '--message-id', 'msg_demo',
    '--resource-id', '@res_demo', '--output', 'out/a.bin',
  ], { ...cap.io, timeoutMs: 1500 });
  const envl = parseEnvelope(cap.stdout());
  assert.equal(code, 5);
  assert.equal(envl.ok, false);
  assert.equal(envl.code, 'E_INTERNAL');
  assert.match(envl.message, /超时/);
  assert.equal(existsSync(envCli.termMark), true);
});

test('RESOURCE_TYPES 常量覆盖四种合法类型', () => {
  assert.deepEqual(RESOURCE_TYPES, ['mediaId', 'fileId', 'image', 'file']);
});
