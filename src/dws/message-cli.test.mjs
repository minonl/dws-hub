/**
 * message-cli.test.mjs —— message-cli 单测（全合成 ID / 示例文案 / 临时目录假 dws 脚本；不触网/不真发）
 *
 * 覆盖：read message(s) / recall（预览与 --yes 执行）/ forward（dry-run 零 spawn 与真执行）/ send status。
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  runForward,
  runReadMessage,
  runRecall,
  runSendStatus,
} from './message-cli.mjs';

/* ══ 测试脚手架：可配置响应队列的 fake dws + io 捕获 ══════════════════════ */

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * 假 dws：按 `chat +messages-*` 子命令路由，从 state.json 的 queues.<kind> 取响应。
 * 队列长度 >1 时 shift（支持 mget 预检 + 读回两次不同响应）；长度=1 时重复使用。
 * 每次调用把 argv 追加到 state.calls。
 * mode：ok（stdout JSON）/ fail/auth/repeated（stderr JSON + exit1）/ nonjson（进度行 + exit0）。
 */
function makeFake(queues = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dws-message-cli-test-'));
  const stateFile = join(dir, 'state.json');
  writeFileSync(stateFile, JSON.stringify({
    calls: [],
    queues: { mget: [], recall: [], forward: [], sendStatus: [], ...queues },
  }));
  const implFile = join(dir, 'fake-dws.mjs');
  writeFileSync(implFile, `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(statePath, 'utf8'));
state.calls.push(args);
const keyMap = {
  '+messages-mget': 'mget',
  '+messages-recall': 'recall',
  '+messages-forward': 'forward',
  '+messages-query-send-status': 'sendStatus',
};
const cmd = args[0] === 'chat' && args[1] ? args[1] : (args[0] || '');
const kind = keyMap[cmd] || 'unknown';
const queue = Array.isArray(state.queues[kind]) ? state.queues[kind] : [];
let resp;
if (queue.length > 1) resp = queue.shift();
else if (queue.length === 1) resp = queue[0];
else resp = {
  mode: 'ok',
  payload: kind === 'mget'
    ? { messages: [], complete: true, messagesComplete: true, failedCount: 0, failures: [] }
    : { ok: true },
};
writeFileSync(statePath, JSON.stringify(state));
const mode = resp.mode || 'ok';
const payload = resp.payload;
const text = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
if (mode === 'ok' || mode === 'stderr') {
  (mode === 'stderr' ? process.stderr : process.stdout).write(text + '\\n');
  process.exit(0);
}
if (mode === 'nonjson') {
  process.stdout.write((resp.text || 'paging 1/1 ...') + '\\n');
  process.exit(0);
}
if (mode === 'fail' || mode === 'auth' || mode === 'repeated') {
  process.stderr.write(text + '\\n');
  process.exit(1);
}
process.stderr.write(JSON.stringify({ error: { message: 'unknown fake mode' } }) + '\\n');
process.exit(1);
`);
  const bin = join(dir, 'dws');
  writeFileSync(bin, `#!/bin/sh\nexec bun ${shq(implFile)} "$@"\n`);
  chmodSync(bin, 0o755);
  return {
    dir,
    bin,
    stateFile,
    calls: () => JSON.parse(readFileSync(stateFile, 'utf8')).calls,
  };
}

const qOk = (payload) => ({ mode: 'ok', payload });
const qFail = (message = '业务拒绝示例') => ({
  mode: 'fail',
  payload: { ok: false, error: { category: 'api', message } },
});
const qAuth = () => ({
  mode: 'auth',
  payload: { ok: false, error: { category: 'auth', message: 'unauthorized' } },
});
const qNonjson = (text = 'paging 1/1 ...') => ({ mode: 'nonjson', text });
const qRepeated = (uuid = 'uuid_demo_1') => ({
  mode: 'repeated',
  payload: {
    ok: false,
    error: {
      category: 'api',
      reason: 'business_error',
      code: 1,
      message: `Request is repeated with uuid '${uuid}'`,
    },
    sourceEcho: '敏感示例正文',
  },
});

function makeCap(fake, envExtra = null) {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: (s) => out.push(String(s)),
      stderr: (s) => err.push(String(s)),
      env: { DWS_BIN: fake.bin, ...(envExtra || {}) },
    },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

async function runCli(fn, fake, argv, { envExtra = null, ioFactory = null } = {}) {
  const cap = makeCap(fake, envExtra);
  const io = ioFactory ? ioFactory(cap.io) : cap.io;
  const code = await fn(argv, io);
  const stdout = cap.stdout();
  let envelope = null;
  try { envelope = JSON.parse(stdout); } catch { envelope = null; }
  return {
    code,
    envelope,
    stdout,
    stderr: cap.stderr(),
    calls: fake.calls(),
  };
}

function mgetPayload(messages, extra = {}) {
  return {
    messages,
    complete: true,
    messagesComplete: true,
    failedCount: 0,
    failures: [],
    ...extra,
  };
}

/* ══ 公共 fixture（合成 ID / 示例文案） ════════════════════════════════════ */

const MGET_ARGV = (ids) => [
  'chat', '+messages-mget', '--msg-ids', ids,
  '--no-reactions', '--no-threads', '--format', 'json',
];

const MSG_DEMO = {
  messageId: 'msg_demo',
  conversationId: 'cid_demo_a',
  sender: '示例发送人',
  text: '示例消息内容',
  createTime: '2026-01-01 10:00:00',
  resourceRefs: [{ resourceId: '@res_demo', type: 'mediaId' }],
  quotedMessage: { messageId: 'msg_quote_demo', text: '引用示例' },
  reactions: [{ emoji: 'like', count: 1 }],
  threads: [{ threadId: 'thread_demo' }],
};
const MSG_DEMO2 = {
  messageId: 'msg_demo2',
  conversationId: 'cid_demo_a',
  sender: '示例发送人乙',
  text: '第二条示例',
  createTime: '2026-01-01 10:01:00',
};

/* ══ 1. read message ═══════════════════════════════════════════════════════ */

describe('runReadMessage', () => {
  test('单条读取：信封字段完整、默认 argv 精简、--json 单行纯 JSON', async () => {
    const f = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO]))] });
    const r = await runCli(runReadMessage, f, ['--message-id', 'msg_demo', '--json']);
    expect(r.code).toBe(0);
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'read.message',
      requested: 1,
      requestedIds: ['msg_demo'],
      count: 1,
      foundCount: 1,
      partial: false,
      missingMessageIds: [],
      complete: true,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
      notFoundMessageIds: [],
      argv: MGET_ARGV('msg_demo'),
    });
    expect(r.envelope.messages).toEqual([MSG_DEMO]);
    expect(r.calls).toEqual([MGET_ARGV('msg_demo')]);
    expect(r.stdout.trim().split('\n').length).toBe(1);
    expect(JSON.parse(r.stdout.trim()).ok).toBe(true);
    expect(r.stderr).toContain('命中 1/1');
  });

  test('多条 / 逗号 / --msg-id 别名合并去重', async () => {
    const f1 = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO, MSG_DEMO2]))] });
    const r1 = await runCli(runReadMessage, f1, [
      '--message-id', 'msg_demo', '--message-id', 'msg_demo2', '--json',
    ]);
    expect(r1.code).toBe(0);
    expect(r1.envelope.requestedIds).toEqual(['msg_demo', 'msg_demo2']);
    expect(r1.envelope.requested).toBe(2);
    expect(r1.calls).toEqual([MGET_ARGV('msg_demo,msg_demo2')]);

    const f2 = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO, MSG_DEMO2]))] });
    const r2 = await runCli(runReadMessage, f2, ['--message-id', 'msg_demo,msg_demo2', '--json']);
    expect(r2.code).toBe(0);
    expect(r2.envelope.requestedIds).toEqual(['msg_demo', 'msg_demo2']);
    expect(r2.calls).toEqual([MGET_ARGV('msg_demo,msg_demo2')]);

    const f3 = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO, MSG_DEMO2]))] });
    const r3 = await runCli(runReadMessage, f3, [
      '--message-id', 'msg_demo',
      '--msg-id', 'msg_demo,msg_demo2',
      '--msg-id', 'msg_demo',
      '--json',
    ]);
    expect(r3.code).toBe(0);
    expect(r3.envelope.requestedIds).toEqual(['msg_demo', 'msg_demo2']);
    expect(r3.envelope.requested).toBe(2);
    expect(r3.calls).toEqual([MGET_ARGV('msg_demo,msg_demo2')]);
  });

  test('--with-reactions / --with-threads 分别省略对应 --no-*', async () => {
    const f1 = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO]))] });
    const r1 = await runCli(runReadMessage, f1, ['--message-id', 'msg_demo', '--with-reactions', '--json']);
    expect(r1.code).toBe(0);
    expect(r1.calls).toEqual([[
      'chat', '+messages-mget', '--msg-ids', 'msg_demo', '--no-threads', '--format', 'json',
    ]]);

    const f2 = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO]))] });
    const r2 = await runCli(runReadMessage, f2, ['--message-id', 'msg_demo', '--with-threads', '--json']);
    expect(r2.code).toBe(0);
    expect(r2.calls).toEqual([[
      'chat', '+messages-mget', '--msg-ids', 'msg_demo', '--no-reactions', '--format', 'json',
    ]]);

    const f3 = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO]))] });
    const r3 = await runCli(runReadMessage, f3, [
      '--message-id', 'msg_demo', '--with-reactions', '--with-threads', '--json',
    ]);
    expect(r3.code).toBe(0);
    expect(r3.calls).toEqual([[
      'chat', '+messages-mget', '--msg-ids', 'msg_demo', '--format', 'json',
    ]]);
    expect(r3.calls[0].includes('--no-reactions')).toBe(false);
    expect(r3.calls[0].includes('--no-threads')).toBe(false);
  });

  test('0 条 id 参数错误 exit2 零 spawn（缺参 / 空值）', async () => {
    const f = makeFake();
    const r1 = await runCli(runReadMessage, f, ['--json']);
    expect(r1.code).toBe(2);
    expect(r1.envelope).toMatchObject({ ok: false, command: 'read.message', code: 'E_MISSING_ARG' });
    expect(r1.envelope.hint).toContain('--message-id');
    expect(r1.calls).toEqual([]);

    const r2 = await runCli(runReadMessage, f, ['--message-id', '', '--json']);
    expect(r2.code).toBe(2);
    expect(r2.envelope.code).toBe('E_BAD_VALUE');
    expect(r2.calls).toEqual([]);
  });

  test('>50 条 → E_TOO_MANY_IDS exit2 不截断零 spawn；50 条边界可读', async () => {
    const many = Array.from({ length: 51 }, (_, i) => `msg_demo_${i}`);
    const f = makeFake();
    const r = await runCli(runReadMessage, f, ['--message-id', many.join(','), '--json']);
    expect(r.code).toBe(2);
    expect(r.envelope).toMatchObject({ ok: false, command: 'read.message', code: 'E_TOO_MANY_IDS' });
    expect(r.envelope.message).toContain('51');
    expect(r.envelope.hint).toContain('50');
    expect(r.calls).toEqual([]);

    const fifty = Array.from({ length: 50 }, (_, i) => `msg_demo_${i}`);
    const payload = mgetPayload(fifty.map((id) => ({ messageId: id })));
    const f2 = makeFake({ mget: [qOk(payload)] });
    const r2 = await runCli(runReadMessage, f2, ['--message-id', fifty.join(','), '--json']);
    expect(r2.code).toBe(0);
    expect(r2.envelope.requested).toBe(50);
    expect(r2.envelope.foundCount).toBe(50);
    expect(r2.calls).toEqual([MGET_ARGV(fifty.join(','))]);
  });

  test('--conversation-id / --dry-run / 未知 flag / 位置参数 → exit2 零 spawn', async () => {
    const cases = [
      ['--message-id', 'msg_demo', '--conversation-id', 'cid_demo_a', '--json'],
      ['--message-id', 'msg_demo', '--dry-run', '--json'],
      ['--message-id', 'msg_demo', '--bogus', '--json'],
      ['msg_demo', '--json'],
    ];
    for (const argv of cases) {
      const f = makeFake();
      const r = await runCli(runReadMessage, f, argv);
      expect(r.code).toBe(2);
      expect(r.envelope.ok).toBe(false);
      expect(r.calls).toEqual([]);
    }

    const f2 = makeFake();
    const rConv = await runCli(runReadMessage, f2, [
      '--message-id', 'msg_demo', '--conversation-id', 'cid_demo_a', '--json',
    ]);
    expect(rConv.envelope.code).toBe('E_CONVERSATION_ARG');
    expect(rConv.envelope.message).toContain('不需要');
    expect(rConv.envelope.hint).toContain('--conversation-id');
    expect(rConv.calls).toEqual([]);

    const rDry = await runCli(runReadMessage, f2, ['--message-id', 'msg_demo', '--dry-run', '--json']);
    expect(rDry.envelope.code).toBe('E_UNKNOWN_ARG');
    expect(rDry.envelope.message).toContain('只读');
    expect(rDry.envelope.hint).toContain('无需 --dry-run');
    expect(rDry.calls).toEqual([]);
  });

  test('0 命中 → E_MESSAGE_NOT_FOUND exit1（带 missingMessageIds / hint）', async () => {
    const f = makeFake({ mget: [qOk(mgetPayload([], { notFoundMessageIds: ['msg_demo'] }))] });
    const r = await runCli(runReadMessage, f, ['--message-id', 'msg_demo', '--json']);
    expect(r.code).toBe(1);
    expect(r.envelope).toMatchObject({
      ok: false,
      command: 'read.message',
      code: 'E_MESSAGE_NOT_FOUND',
      requested: 1,
      foundCount: 0,
      count: 0,
      partial: true,
      missingMessageIds: ['msg_demo'],
      messages: [],
    });
    expect(r.envelope.hint).toContain('核对 --message-id');
    expect(r.stderr).toContain('E_MESSAGE_NOT_FOUND');
    expect(r.stderr).toContain('提示：');
    expect(r.calls.length).toBe(1);
  });

  test('部分命中 → ok:true exit0 partial:true，消息字段原样透传', async () => {
    const payload = mgetPayload([MSG_DEMO], { notFoundMessageIds: ['msg_gone'] });
    const f = makeFake({ mget: [qOk(payload)] });
    const r = await runCli(runReadMessage, f, ['--message-id', 'msg_demo,msg_gone', '--json']);
    expect(r.code).toBe(0);
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'read.message',
      requested: 2,
      requestedIds: ['msg_demo', 'msg_gone'],
      count: 1,
      foundCount: 1,
      partial: true,
      missingMessageIds: ['msg_gone'],
      complete: true,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
      notFoundMessageIds: ['msg_gone'],
    });
    expect(r.envelope.messages).toEqual([MSG_DEMO]);
    expect(r.envelope.messages[0].resourceRefs).toEqual(MSG_DEMO.resourceRefs);
    expect(r.envelope.messages[0].quotedMessage).toEqual(MSG_DEMO.quotedMessage);
    expect(r.envelope.messages[0].reactions).toEqual(MSG_DEMO.reactions);
    expect(r.envelope.messages[0].threads).toEqual(MSG_DEMO.threads);
    expect(r.stderr).toContain('未找到');
    expect(r.stderr).toContain('msg_gone');
  });

  test('incomplete（complete:false / failedCount>0）→ E_READ_INCOMPLETE exit1 带 messages，不误报 not_found', async () => {
    const p1 = {
      messages: [MSG_DEMO], complete: false, messagesComplete: false, failedCount: 0, failures: [],
    };
    const f1 = makeFake({ mget: [qOk(p1)] });
    const r1 = await runCli(runReadMessage, f1, ['--message-id', 'msg_demo,msg_gone', '--json']);
    expect(r1.code).toBe(1);
    expect(r1.envelope).toMatchObject({
      ok: false,
      command: 'read.message',
      code: 'E_READ_INCOMPLETE',
      complete: false,
      messagesComplete: false,
      failedCount: 0,
      count: 1,
      foundCount: 1,
      partial: true,
      missingMessageIds: ['msg_gone'],
    });
    expect(r1.envelope.messages).toEqual([MSG_DEMO]);
    expect(r1.envelope.message).toContain('不完整');
    expect(r1.envelope.hint).toContain('不要');
    expect(r1.stderr).toContain('E_READ_INCOMPLETE');

    const p2 = {
      messages: [MSG_DEMO], complete: true, messagesComplete: true,
      failedCount: 1, failures: [{ id: 'msg_gone' }],
    };
    const f2 = makeFake({ mget: [qOk(p2)] });
    const r2 = await runCli(runReadMessage, f2, ['--message-id', 'msg_demo,msg_gone', '--json']);
    expect(r2.code).toBe(1);
    expect(r2.envelope.code).toBe('E_READ_INCOMPLETE');
    expect(r2.envelope.failedCount).toBe(1);
    expect(r2.envelope.failures).toEqual([{ id: 'msg_gone' }]);

    const p3 = {
      messages: [], complete: false, messagesComplete: false, failedCount: 0, failures: [],
    };
    const f3 = makeFake({ mget: [qOk(p3)] });
    const r3 = await runCli(runReadMessage, f3, ['--message-id', 'msg_demo', '--json']);
    expect(r3.code).toBe(1);
    expect(r3.envelope.code).toBe('E_READ_INCOMPLETE');
    expect(r3.envelope.code).not.toBe('E_MESSAGE_NOT_FOUND');
    expect(r3.envelope.messages).toEqual([]);
  });

  test('真实显式缺失形状：混合命中 ok:true partial；单显式缺失 E_MESSAGE_NOT_FOUND；缺完整性字段空响应 E_READ_INCOMPLETE', async () => {
    // 真实混合响应：1 命中 + 1 显式缺失（complete:false + failedCount + failures + notFound）
    const mixed = {
      messages: [MSG_DEMO],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{ messageId: 'msg_gone', reason: 'invalid_message_id' }],
      notFoundMessageIds: ['msg_gone'],
    };
    const f1 = makeFake({ mget: [qOk(mixed)] });
    const r1 = await runCli(runReadMessage, f1, ['--message-id', 'msg_demo,msg_gone', '--json']);
    expect(r1.code).toBe(0);
    expect(r1.envelope).toMatchObject({
      ok: true,
      command: 'read.message',
      requested: 2,
      requestedIds: ['msg_demo', 'msg_gone'],
      count: 1,
      foundCount: 1,
      partial: true,
      missingMessageIds: ['msg_gone'],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{ messageId: 'msg_gone', reason: 'invalid_message_id' }],
      notFoundMessageIds: ['msg_gone'],
    });
    expect(r1.envelope.code).toBeUndefined();
    expect(r1.envelope.messages).toEqual([MSG_DEMO]);
    expect(r1.stderr).toContain('未找到');
    expect(r1.stderr).not.toContain('E_READ_INCOMPLETE');

    // 单显式缺失：E_MESSAGE_NOT_FOUND（不是 E_READ_INCOMPLETE）
    const singleMissing = {
      messages: [],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{ messageId: 'msg_gone', reason: 'invalid_message_id' }],
      notFoundMessageIds: ['msg_gone'],
    };
    const f2 = makeFake({ mget: [qOk(singleMissing)] });
    const r2 = await runCli(runReadMessage, f2, ['--message-id', 'msg_gone', '--json']);
    expect(r2.code).toBe(1);
    expect(r2.envelope).toMatchObject({
      ok: false,
      command: 'read.message',
      code: 'E_MESSAGE_NOT_FOUND',
      missingMessageIds: ['msg_gone'],
      notFoundMessageIds: ['msg_gone'],
      foundCount: 0,
    });
    expect(r2.envelope.code).not.toBe('E_READ_INCOMPLETE');

    // 缺失 complete/messagesComplete 字段的空响应 → E_READ_INCOMPLETE（不能当 notFound）
    const noFields = { ok: true, messages: [] };
    const f3 = makeFake({ mget: [qOk(noFields)] });
    const r3 = await runCli(runReadMessage, f3, ['--message-id', 'msg_demo', '--json']);
    expect(r3.code).toBe(1);
    expect(r3.envelope.code).toBe('E_READ_INCOMPLETE');
    expect(r3.envelope.code).not.toBe('E_MESSAGE_NOT_FOUND');
    expect(r3.envelope.messages).toEqual([]);
    expect(r3.stderr).toContain('E_READ_INCOMPLETE');
  });

  test('decrypt 失败 / query_aborted 未知 reason → E_READ_INCOMPLETE；not_returned 显式缺失 mixed → partial exit0', async () => {
    // 真实 decrypt 失败形状：messages 里有该消息但解密失败（partial:true + decryptFailedCount>0）
    const decryptFailed = {
      messages: [{ messageId: 'msg_demo', conversationId: 'cid_demo', text: 'cipher' }],
      complete: false,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
      partial: true,
      decryptFailedCount: 1,
      decryptFailures: [{ stage: 'message-decrypt', messageId: 'msg_demo', reason: 'policy_disabled' }],
    };
    const f1 = makeFake({ mget: [qOk(decryptFailed)] });
    const r1 = await runCli(runReadMessage, f1, ['--message-id', 'msg_demo', '--json']);
    expect(r1.code).toBe(1);
    expect(r1.envelope).toMatchObject({
      ok: false,
      command: 'read.message',
      code: 'E_READ_INCOMPLETE',
      complete: false,
      messagesComplete: true,
      count: 1,
      foundCount: 1,
    });
    expect(r1.envelope.ok).toBe(false);
    expect(r1.envelope.messages).toEqual([decryptFailed.messages[0]]);
    expect(r1.envelope.code).not.toBe('E_MESSAGE_NOT_FOUND');
    expect(r1.stderr).toContain('E_READ_INCOMPLETE');

    // query_aborted 混合形状：即使 notFound 列了该 id，reason=query_aborted 也是「结果未知」→ incomplete
    const queryAbortedMixed = {
      messages: [{ messageId: 'msg_demo_ok' }],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{
        stage: 'mget',
        messageId: 'msg_demo_x',
        reason: 'query_aborted',
        error: '查询因非 ID 错误停止；此项读取结果未知',
      }],
      notFoundMessageIds: ['msg_demo_x'],
    };
    const f2 = makeFake({ mget: [qOk(queryAbortedMixed)] });
    const r2 = await runCli(runReadMessage, f2, ['--message-id', 'msg_demo_ok,msg_demo_x', '--json']);
    expect(r2.code).toBe(1);
    expect(r2.envelope).toMatchObject({
      ok: false,
      command: 'read.message',
      code: 'E_READ_INCOMPLETE',
      count: 1,
      foundCount: 1,
    });
    expect(r2.envelope.ok).toBe(false);
    expect(r2.envelope.messages).toEqual([{ messageId: 'msg_demo_ok' }]);
    expect(r2.stderr).toContain('E_READ_INCOMPLETE');

    // 单 query_aborted → E_READ_INCOMPLETE（不能 E_MESSAGE_NOT_FOUND）
    const queryAbortedSingle = {
      messages: [],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{
        stage: 'mget',
        messageId: 'msg_demo_x',
        reason: 'query_aborted',
        error: '查询因非 ID 错误停止；此项读取结果未知',
      }],
      notFoundMessageIds: ['msg_demo_x'],
    };
    const f3 = makeFake({ mget: [qOk(queryAbortedSingle)] });
    const r3 = await runCli(runReadMessage, f3, ['--message-id', 'msg_demo_x', '--json']);
    expect(r3.code).toBe(1);
    expect(r3.envelope.code).toBe('E_READ_INCOMPLETE');
    expect(r3.envelope.code).not.toBe('E_MESSAGE_NOT_FOUND');
    expect(r3.stderr).toContain('E_READ_INCOMPLETE');

    // not_returned 显式缺失 mixed 回归 → partial exit0
    const notReturnedMixed = {
      messages: [{ messageId: 'msg_demo' }],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{ messageId: 'msg_demo_gone', reason: 'not_returned' }],
      notFoundMessageIds: ['msg_demo_gone'],
    };
    const f4 = makeFake({ mget: [qOk(notReturnedMixed)] });
    const r4 = await runCli(runReadMessage, f4, ['--message-id', 'msg_demo,msg_demo_gone', '--json']);
    expect(r4.code).toBe(0);
    expect(r4.envelope).toMatchObject({
      ok: true,
      command: 'read.message',
      partial: true,
      foundCount: 1,
      count: 1,
      missingMessageIds: ['msg_demo_gone'],
      notFoundMessageIds: ['msg_demo_gone'],
    });
    expect(r4.envelope.messages).toEqual([{ messageId: 'msg_demo' }]);
  });

  test('mget 失败：auth→4 / fail→3 / 非 JSON→5 / spawn→5', async () => {
    const fa = makeFake({ mget: [qAuth()] });
    const ra = await runCli(runReadMessage, fa, ['--message-id', 'msg_demo', '--json']);
    expect(ra.code).toBe(4);
    expect(ra.envelope).toMatchObject({ ok: false, command: 'read.message', code: 'E_AUTH' });
    expect(ra.envelope.hint).toContain('dws auth status');
    expect(ra.stderr).toContain('E_AUTH');
    expect(ra.envelope.data).toBeTruthy();
    expect(typeof ra.envelope.raw).toBe('string');

    const ff = makeFake({ mget: [qFail('读取业务拒绝示例')] });
    const rf = await runCli(runReadMessage, ff, ['--message-id', 'msg_demo', '--json']);
    expect(rf.code).toBe(3);
    expect(rf.envelope.code).toBe('E_DWS_FAILED');
    expect(rf.envelope.message).toContain('读取业务拒绝示例');

    const fn = makeFake({ mget: [qNonjson()] });
    const rn = await runCli(runReadMessage, fn, ['--message-id', 'msg_demo', '--json']);
    expect(rn.code).toBe(5);
    expect(rn.envelope.code).toBe('E_INTERNAL');
    expect(rn.envelope.message).toContain('不是合法 JSON');

    const fs = makeFake();
    const rs = await runCli(runReadMessage, fs, ['--message-id', 'msg_demo', '--json'], {
      envExtra: { DWS_BIN: join(fs.dir, 'no-such-dws') },
    });
    expect(rs.code).toBe(5);
    expect(rs.envelope.code).toBe('E_INTERNAL');
    expect(rs.envelope.message).toContain('无法启动 dws');
    expect(rs.envelope.hint).toContain('--bin');
    expect(rs.calls).toEqual([]);
  });

  test('输出格式与 io：缺省缩进 2、流对象 io、--bin 优先于 env.DWS_BIN', async () => {
    const f = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO]))] });
    const rPretty = await runCli(runReadMessage, f, ['--message-id', 'msg_demo']);
    expect(rPretty.code).toBe(0);
    expect(rPretty.stdout).toContain('\n  "ok": true');
    expect(JSON.parse(rPretty.stdout).ok).toBe(true);

    // 流对象（非函数）io
    const f3 = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO]))] });
    const out = [];
    const err = [];
    const streamIo = {
      stdout: { write: (s) => out.push(String(s)) },
      stderr: { write: (s) => err.push(String(s)) },
      env: { DWS_BIN: f3.bin },
    };
    const code3 = await runReadMessage(['--message-id', 'msg_demo', '--json'], streamIo);
    expect(code3).toBe(0);
    expect(JSON.parse(out.join('')).ok).toBe(true);
    expect(err.join('')).toContain('命中 1/1');

    // --bin 优先于 env.DWS_BIN（env 指向不存在但 --bin 正确）
    const f4 = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO]))] });
    const rFlag = await runCli(runReadMessage, f4, [
      '--message-id', 'msg_demo', '--bin', f4.bin, '--json',
    ], { envExtra: { DWS_BIN: join(f4.dir, 'no-such-dws') } });
    expect(rFlag.code).toBe(0);
    expect(rFlag.calls.length).toBe(1);

    // --bin 优先于 env.DWS_BIN（--bin 错误即使 env 正确也失败）
    const f5 = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO]))] });
    const rFlagBad = await runCli(runReadMessage, f5, [
      '--message-id', 'msg_demo', '--bin', join(f5.dir, 'no-such-dws'), '--json',
    ]);
    expect(rFlagBad.code).toBe(5);
    expect(rFlagBad.envelope.code).toBe('E_INTERNAL');
    expect(rFlagBad.calls).toEqual([]);
  });

  test('零 DB / 零落盘：设置 DWS_HUB_DB / DWS_HUB_HOME 也不创建', async () => {
    const f = makeFake({ mget: [qOk(mgetPayload([MSG_DEMO]))] });
    const dbPath = join(f.dir, 'data', 'db', 'dws-hub.db');
    const homePath = join(f.dir, 'home');
    const r = await runCli(runReadMessage, f, ['--message-id', 'msg_demo', '--json'], {
      envExtra: { DWS_HUB_DB: dbPath, DWS_HUB_HOME: homePath },
    });
    expect(r.code).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(homePath)).toBe(false);
  });
});

/* ══ 2. recall ═════════════════════════════════════════════════════════════ */

describe('runRecall', () => {
  const RECALL_LONG_TEXT = '示例长文本'.repeat(60);
  const RECALL_MSG = {
    messageId: 'msg_demo',
    conversationId: 'cid_demo_a',
    sender: '示例发送人',
    text: RECALL_LONG_TEXT,
    createTime: '2026-01-01 10:00:00',
  };
  const foundResp = () => qOk(mgetPayload([RECALL_MSG]));
  const absentResp = () => qOk(mgetPayload([], { notFoundMessageIds: ['msg_demo'] }));
  const presentResp = () => qOk(mgetPayload([RECALL_MSG]));
  const unknownResp = () => qOk({
    messages: [],
    complete: false,
    messagesComplete: false,
    failedCount: 1,
    failures: [{ id: 'msg_demo' }],
  });
  const RECALL_OK_PAYLOAD = { ok: true, result: { recalled: true, messageId: 'msg_demo' } };
  const recallArgvWithCid = [
    'chat', '+messages-recall', '--msg-id', 'msg_demo',
    '--conversation-id', 'cid_demo_a', '--yes', '--format', 'json',
  ];
  const recallArgvNoCid = [
    'chat', '+messages-recall', '--msg-id', 'msg_demo', '--yes', '--format', 'json',
  ];

  test('无 --yes：预览 exit0 仅 mget 不 spawn recall；preview 截断/hint 含 edit', async () => {
    const f = makeFake({ mget: [foundResp()] });
    const r = await runCli(runRecall, f, ['--message-id', 'msg_demo', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(1);
    expect(r.calls[0]).toEqual(MGET_ARGV('msg_demo'));
    expect(r.calls.some((c) => c.includes('+messages-recall'))).toBe(false);
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'recall',
      messageId: 'msg_demo',
      conversationId: 'cid_demo_a',
      dryRun: true,
      executed: false,
      preview: {
        messageId: 'msg_demo',
        conversationId: 'cid_demo_a',
        sender: '示例发送人',
        createTime: '2026-01-01 10:00:00',
      },
      argv: recallArgvNoCid,
    });
    expect(r.envelope.preview.text.length).toBe(200);
    expect(r.envelope.preview.text.endsWith('…')).toBe(true);
    expect(r.envelope.hint).toContain('未执行撤回');
    expect(r.envelope.hint).toContain('--yes');
    expect(r.envelope.hint).toContain('dws-hub edit');
    expect(r.stderr).toContain('未执行撤回');
    expect(r.stderr).toContain('dws-hub edit');
  });

  test('预览带 --conversation-id：argv 含 --conversation-id，仍不 spawn recall', async () => {
    const f = makeFake({ mget: [foundResp()] });
    const r = await runCli(runRecall, f, [
      '--message-id', 'msg_demo', '--conversation-id', 'cid_demo_a', '--json',
    ]);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(1);
    expect(r.envelope.conversationId).toBe('cid_demo_a');
    expect(r.envelope.argv).toEqual(recallArgvWithCid);
  });

  test('--yes 真执行：recall argv 精确 + 读回 absent → verified:true exit0', async () => {
    const f = makeFake({
      mget: [foundResp(), absentResp()],
      recall: [qOk(RECALL_OK_PAYLOAD)],
    });
    const r = await runCli(runRecall, f, [
      '--message-id', 'msg_demo', '--conversation-id', 'cid_demo_a', '--yes', '--json',
    ]);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(3);
    expect(r.calls[0]).toEqual(MGET_ARGV('msg_demo'));
    expect(r.calls[1]).toEqual(recallArgvWithCid);
    expect(r.calls[2]).toEqual(MGET_ARGV('msg_demo'));
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'recall',
      messageId: 'msg_demo',
      conversationId: 'cid_demo_a',
      dryRun: false,
      executed: true,
      verify: { verified: true, state: 'absent', complete: true },
      data: RECALL_OK_PAYLOAD,
      argv: recallArgvWithCid,
    });
    expect(r.envelope.raw).toContain('recalled');
    expect(r.envelope.preview.sender).toBe('示例发送人');
    expect(r.stderr).toContain('已撤回');
    expect(r.stderr).toContain('读回确认已不可见');
  });

  test('--yes 省略 --conversation-id：argv 无 --conversation-id；信封 conversationId 仍解析消息归属', async () => {
    const f = makeFake({
      mget: [foundResp(), absentResp()],
      recall: [qOk(RECALL_OK_PAYLOAD)],
    });
    const r = await runCli(runRecall, f, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls[1]).toEqual(recallArgvNoCid);
    expect(r.envelope.conversationId).toBe('cid_demo_a');
    expect(r.envelope.argv).toEqual(recallArgvNoCid);
  });

  test('--conversation-id 形态非法/空/缺值 → exit2 零 spawn', async () => {
    const cases = [
      ['--message-id', 'msg_demo', '--conversation-id', 'group_demo', '--json'],
      ['--message-id', 'msg_demo', '--conversation-id', '', '--json'],
      ['--message-id', 'msg_demo', '--conversation-id', '--json'],
      ['--message-id', 'msg_demo', '--conversation-id', '--yes', '--json'],
      ['--message-id', 'msg_demo', '--conversation-id=example', '--json'],
    ];
    for (const argv of cases) {
      const f = makeFake();
      const r = await runCli(runRecall, f, argv);
      expect(r.code).toBe(2);
      expect(r.envelope.ok).toBe(false);
      expect(r.envelope.code).toBe('E_BAD_VALUE');
      expect(r.envelope.hint).toContain('openConversationId');
      expect(r.calls).toEqual([]);
    }
  });

  test('cid 与消息 conversationId 不符 → E_CONVERSATION_MISMATCH exit1 零 recall', async () => {
    const f = makeFake({ mget: [foundResp()] });
    const r = await runCli(runRecall, f, [
      '--message-id', 'msg_demo', '--conversation-id', 'cid_demo_b', '--yes', '--json',
    ]);
    expect(r.code).toBe(1);
    expect(r.calls.length).toBe(1);
    expect(r.calls[0]).toEqual(MGET_ARGV('msg_demo'));
    expect(r.envelope).toMatchObject({
      ok: false,
      command: 'recall',
      code: 'E_CONVERSATION_MISMATCH',
      messageId: 'msg_demo',
      conversationId: 'cid_demo_b',
      messageConversationId: 'cid_demo_a',
    });
    expect(r.envelope.message).toContain('未执行撤回');
    expect(r.envelope.hint).toContain('省略');
    expect(r.envelope.preview.conversationId).toBe('cid_demo_a');
    expect(r.stderr).toContain('E_CONVERSATION_MISMATCH');

    // 预览同样拒绝且零 recall
    const f2 = makeFake({ mget: [foundResp()] });
    const r2 = await runCli(runRecall, f2, [
      '--message-id', 'msg_demo', '--conversation-id', 'cid_demo_b', '--json',
    ]);
    expect(r2.code).toBe(1);
    expect(r2.envelope.code).toBe('E_CONVERSATION_MISMATCH');
    expect(r2.calls.length).toBe(1);
  });

  test('预检未找到 → E_MESSAGE_NOT_FOUND exit1 零 recall；incomplete → E_READ_INCOMPLETE exit1', async () => {
    const fNotFound = makeFake({ mget: [absentResp()] });
    const r1 = await runCli(runRecall, fNotFound, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r1.code).toBe(1);
    expect(r1.calls.length).toBe(1);
    expect(r1.envelope).toMatchObject({
      ok: false,
      command: 'recall',
      code: 'E_MESSAGE_NOT_FOUND',
      messageId: 'msg_demo',
    });
    expect(r1.envelope.message).toContain('未找到');
    expect(r1.envelope.message).not.toContain('已撤回成功');
    expect(r1.envelope.hint).toContain('已撤回');
    expect(r1.stderr).toContain('E_MESSAGE_NOT_FOUND');

    const fIncomplete = makeFake({ mget: [unknownResp()] });
    const r2 = await runCli(runRecall, fIncomplete, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r2.code).toBe(1);
    expect(r2.calls.length).toBe(1);
    expect(r2.envelope).toMatchObject({
      ok: false,
      command: 'recall',
      code: 'E_READ_INCOMPLETE',
    });
    expect(r2.envelope.failedCount).toBe(1);
    expect(r2.stderr).toContain('E_READ_INCOMPLETE');
  });

  test('预检对齐真实显式缺失形状：单显式缺失→E_MESSAGE_NOT_FOUND；缺完整性空响应→E_READ_INCOMPLETE（均零 recall）', async () => {
    const explicitMissing = {
      messages: [],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{ messageId: 'msg_demo', reason: 'invalid_message_id' }],
      notFoundMessageIds: ['msg_demo'],
    };
    const f1 = makeFake({ mget: [qOk(explicitMissing)] });
    const r1 = await runCli(runRecall, f1, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r1.code).toBe(1);
    expect(r1.calls.length).toBe(1);
    expect(r1.envelope).toMatchObject({
      ok: false,
      command: 'recall',
      code: 'E_MESSAGE_NOT_FOUND',
      messageId: 'msg_demo',
    });
    expect(r1.envelope.code).not.toBe('E_READ_INCOMPLETE');
    expect(r1.calls.some((c) => c.includes('+messages-recall'))).toBe(false);
    expect(r1.stderr).toContain('E_MESSAGE_NOT_FOUND');

    const noFields = { ok: true, messages: [] };
    const f2 = makeFake({ mget: [qOk(noFields)] });
    const r2 = await runCli(runRecall, f2, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r2.code).toBe(1);
    expect(r2.calls.length).toBe(1);
    expect(r2.envelope).toMatchObject({
      ok: false,
      command: 'recall',
      code: 'E_READ_INCOMPLETE',
    });
    expect(r2.calls.some((c) => c.includes('+messages-recall'))).toBe(false);
    expect(r2.stderr).toContain('E_READ_INCOMPLETE');
  });

  test('--yes 读回 absent 真实显式缺失形状 → verified:true exit0', async () => {
    const absentReal = {
      messages: [],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{ messageId: 'msg_demo', reason: 'invalid_message_id' }],
      notFoundMessageIds: ['msg_demo'],
    };
    const f = makeFake({
      mget: [foundResp(), qOk(absentReal)],
      recall: [qOk(RECALL_OK_PAYLOAD)],
    });
    const r = await runCli(runRecall, f, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(3);
    expect(r.envelope.ok).toBe(true);
    expect(r.envelope.executed).toBe(true);
    expect(r.envelope.verify).toEqual({ verified: true, state: 'absent', complete: false });
    expect(r.stderr).toContain('已撤回');
  });

  test('预检 query_aborted / decrypt 空 messages → E_READ_INCOMPLETE exit1 零 recall', async () => {
    const queryAbortedSingle = {
      messages: [],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{
        stage: 'mget',
        messageId: 'msg_demo',
        reason: 'query_aborted',
        error: '查询因非 ID 错误停止；此项读取结果未知',
      }],
      notFoundMessageIds: ['msg_demo'],
    };
    const f1 = makeFake({ mget: [qOk(queryAbortedSingle)] });
    const r1 = await runCli(runRecall, f1, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r1.code).toBe(1);
    expect(r1.calls.length).toBe(1);
    expect(r1.envelope).toMatchObject({
      ok: false,
      command: 'recall',
      code: 'E_READ_INCOMPLETE',
      messageId: 'msg_demo',
    });
    expect(r1.envelope.code).not.toBe('E_MESSAGE_NOT_FOUND');
    expect(r1.calls.some((c) => c.includes('+messages-recall'))).toBe(false);
    expect(r1.stderr).toContain('E_READ_INCOMPLETE');

    const decryptEmpty = {
      messages: [],
      complete: false,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
      partial: true,
      decryptFailedCount: 1,
      decryptFailures: [{ stage: 'message-decrypt', messageId: 'msg_demo', reason: 'policy_disabled' }],
    };
    const f2 = makeFake({ mget: [qOk(decryptEmpty)] });
    const r2 = await runCli(runRecall, f2, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r2.code).toBe(1);
    expect(r2.calls.length).toBe(1);
    expect(r2.envelope).toMatchObject({
      ok: false,
      command: 'recall',
      code: 'E_READ_INCOMPLETE',
      messageId: 'msg_demo',
    });
    expect(r2.envelope.code).not.toBe('E_MESSAGE_NOT_FOUND');
    expect(r2.calls.some((c) => c.includes('+messages-recall'))).toBe(false);
    expect(r2.stderr).toContain('E_READ_INCOMPLETE');
  });

  test('--yes 读回 decrypt 空 messages（complete:false/messagesComplete:true/partial:true）→ verify unknown/verified:false exit0 警告', async () => {
    const decryptReadback = {
      messages: [],
      complete: false,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
      partial: true,
      decryptFailedCount: 1,
      decryptFailures: [{ stage: 'message-decrypt', messageId: 'msg_demo', reason: 'policy_disabled' }],
    };
    const f = makeFake({
      mget: [foundResp(), qOk(decryptReadback)],
      recall: [qOk(RECALL_OK_PAYLOAD)],
    });
    const r = await runCli(runRecall, f, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(3);
    expect(r.envelope.ok).toBe(true);
    expect(r.envelope.executed).toBe(true);
    expect(r.envelope.verify).toEqual({ verified: false, state: 'unknown', complete: false });
    expect(r.envelope.verify.verified).toBe(false);
    expect(r.envelope.verify.state).toBe('unknown');
    expect(r.stderr).toContain('未能确认');
    expect(r.stderr).toContain('read message');
  });

  test('--dry-run + --yes → dry-run 优先预览零 recall', async () => {
    const f = makeFake({ mget: [foundResp()] });
    const r = await runCli(runRecall, f, [
      '--message-id', 'msg_demo', '--conversation-id', 'cid_demo_a',
      '--yes', '--dry-run', '--json',
    ]);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(1);
    expect(r.calls[0]).toEqual(MGET_ARGV('msg_demo'));
    expect(r.envelope).toMatchObject({ ok: true, command: 'recall', dryRun: true, executed: false });
    expect(r.envelope.argv).toContain('--yes');
    expect(r.stderr).toContain('未执行撤回');
    expect(r.stderr).toContain('dry-run 优先');
  });

  test('读回 present → verified:false exit0 + stderr 警告', async () => {
    const f = makeFake({
      mget: [foundResp(), presentResp()],
      recall: [qOk(RECALL_OK_PAYLOAD)],
    });
    const r = await runCli(runRecall, f, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(3);
    expect(r.envelope.ok).toBe(true);
    expect(r.envelope.executed).toBe(true);
    expect(r.envelope.verify).toEqual({ verified: false, state: 'present', complete: true });
    expect(r.stderr).toContain('读回仍可见');
    expect(r.stderr).toContain('勿重复撤回');
    expect(r.stderr).toContain('read message');
  });

  test('读回 unknown → verified:false exit0（不谎称已验证也不假失败）', async () => {
    const f = makeFake({
      mget: [foundResp(), unknownResp()],
      recall: [qOk(RECALL_OK_PAYLOAD)],
    });
    const r = await runCli(runRecall, f, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(3);
    expect(r.envelope.ok).toBe(true);
    expect(r.envelope.verify).toEqual({ verified: false, state: 'unknown', complete: false });
    expect(r.stderr).toContain('未能确认');
    expect(r.stderr).toContain('read message');
  });

  test('recall dws 失败：业务拒绝→3 E_DWS_FAILED 保留 message；auth→4；非 JSON→5', async () => {
    const fBiz = makeFake({
      mget: [foundResp()],
      recall: [qFail('非本人消息或超出撤回窗口（示例拒绝）')],
    });
    const rBiz = await runCli(runRecall, fBiz, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(rBiz.code).toBe(3);
    expect(rBiz.calls.length).toBe(2);
    expect(rBiz.envelope).toMatchObject({
      ok: false,
      command: 'recall',
      code: 'E_DWS_FAILED',
      messageId: 'msg_demo',
    });
    expect(rBiz.envelope.message).toContain('非本人消息或超出撤回窗口');
    expect(rBiz.envelope.data).toBeTruthy();
    expect(typeof rBiz.envelope.raw).toBe('string');
    expect(rBiz.stderr).toContain('E_DWS_FAILED');

    const fAuth = makeFake({ mget: [foundResp()], recall: [qAuth()] });
    const rAuth = await runCli(runRecall, fAuth, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(rAuth.code).toBe(4);
    expect(rAuth.calls.length).toBe(2);
    expect(rAuth.envelope.code).toBe('E_AUTH');
    expect(rAuth.envelope.hint).toContain('dws auth status');

    const fNonjson = makeFake({ mget: [foundResp()], recall: [qNonjson()] });
    const rNonjson = await runCli(runRecall, fNonjson, ['--message-id', 'msg_demo', '--yes', '--json']);
    expect(rNonjson.code).toBe(5);
    expect(rNonjson.calls.length).toBe(2);
    expect(rNonjson.envelope.code).toBe('E_INTERNAL');
    expect(rNonjson.envelope.message).toContain('不是合法 JSON');
  });

  test('预检 mget 失败：按 res.code/exit 输出（3/4/5）零 recall', async () => {
    const fa = makeFake({ mget: [qAuth()] });
    const ra = await runCli(runRecall, fa, ['--message-id', 'msg_demo', '--json']);
    expect(ra.code).toBe(4);
    expect(ra.calls.length).toBe(1);
    expect(ra.envelope).toMatchObject({ ok: false, command: 'recall', code: 'E_AUTH' });

    const ff = makeFake({ mget: [qFail('预检失败示例')] });
    const rf = await runCli(runRecall, ff, ['--message-id', 'msg_demo', '--json']);
    expect(rf.code).toBe(3);
    expect(rf.envelope.code).toBe('E_DWS_FAILED');

    const fn = makeFake({ mget: [qNonjson()] });
    const rn = await runCli(runRecall, fn, ['--message-id', 'msg_demo', '--json']);
    expect(rn.code).toBe(5);
    expect(rn.envelope.code).toBe('E_INTERNAL');
  });

  test('多 id / --message-ids / --force / 未知 / 缺参/空 → exit2 零 spawn', async () => {
    const f = makeFake();
    const cases = [
      {
        argv: ['--message-id', 'msg_demo', '--message-id', 'msg_demo2', '--yes', '--json'],
        code: 'E_CONFLICT', hint: '一次只撤回一条',
      },
      {
        argv: ['--msg-id', 'msg_demo', '--message-id', 'msg_demo2', '--yes', '--json'],
        code: 'E_CONFLICT', hint: '一次只撤回一条',
      },
      {
        argv: ['--message-id', 'msg_demo,msg_demo2', '--yes', '--json'],
        code: 'E_CONFLICT', hint: '一次只撤回一条',
      },
      {
        argv: ['--message-ids', 'msg_demo', '--yes', '--json'],
        code: 'E_UNKNOWN_ARG', hint: '一次只撤回一条',
      },
      { argv: ['--message-id', 'msg_demo', '--force', '--json'], code: 'E_UNKNOWN_ARG', hint: null },
      { argv: ['--message-id', 'msg_demo', '--bogus', '--json'], code: 'E_UNKNOWN_ARG', hint: null },
      { argv: ['--yes', '--json'], code: 'E_MISSING_ARG', hint: '--message-id' },
      { argv: ['--message-id', '', '--yes', '--json'], code: 'E_BAD_VALUE', hint: null },
      { argv: ['--message-id', 'msg_demo', '--yes=1', '--json'], code: 'E_BAD_VALUE', hint: null },
      { argv: ['msg_demo', '--yes', '--json'], code: 'E_UNKNOWN_ARG', hint: null },
    ];
    for (const c of cases) {
      const r = await runCli(runRecall, f, c.argv);
      expect(r.code).toBe(2);
      expect(r.envelope.ok).toBe(false);
      expect(r.envelope.code).toBe(c.code);
      if (c.hint) expect(r.envelope.hint).toContain(c.hint);
    }
    expect(f.calls()).toEqual([]);
  });

  test('同值重复 --message-id / --msg-id 去重后正常预览', async () => {
    const f = makeFake({ mget: [foundResp()] });
    const r = await runCli(runRecall, f, [
      '--message-id', 'msg_demo', '--msg-id', 'msg_demo', '--json',
    ]);
    expect(r.code).toBe(0);
    expect(r.envelope.messageId).toBe('msg_demo');
    expect(r.calls.length).toBe(1);
  });
});

/* ══ 3. forward ════════════════════════════════════════════════════════════ */

describe('runForward', () => {
  const FWD_SRC = 'cid_demo_a';
  const FWD_DEST = 'cid_demo_b';
  const baseArgs = [
    '--message-id', 'msg_demo',
    '--from-conversation-id', FWD_SRC,
    '--to-conversation-id', FWD_DEST,
  ];
  const forwardArgv = (uuid) => [
    'chat', '+messages-forward',
    '--src-conversation-id', FWD_SRC,
    '--msg-id', 'msg_demo',
    '--dest-conversation-id', FWD_DEST,
    '--uuid', uuid,
    '--yes', '--format', 'json',
  ];
  const fwdOkPayload = (messageId = 'msg_fwd_1', cid = FWD_DEST) => ({
    ok: true,
    data: {
      result: { messageRef: { openMessageId: messageId, openConversationId: cid } },
      sourceEcho: '敏感示例正文',
    },
  });
  const fwdVerifyMget = (messageId = 'msg_fwd_1', cid = FWD_DEST, text = '源消息正文示例XYZ') =>
    qOk(mgetPayload([{
      messageId, openMessageId: messageId, conversationId: cid, text,
    }]));

  test('--dry-run 零 spawn exit0，argv 含 --yes 与默认 uuid 前缀；bin 不存在也零调用', async () => {
    const f = makeFake();
    const r = await runCli(runForward, f, [...baseArgs, '--dry-run', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.envelope.ok).toBe(true);
    expect(r.envelope.command).toBe('forward');
    expect(r.envelope.dryRun).toBe(true);
    expect(r.envelope.messageId).toBe('msg_demo');
    expect(r.envelope.srcConversationId).toBe(FWD_SRC);
    expect(r.envelope.destConversationId).toBe(FWD_DEST);
    expect(typeof r.envelope.uuid).toBe('string');
    expect(r.envelope.uuid.startsWith('dws-hub-forward-')).toBe(true);
    expect(r.envelope.argv).toEqual(forwardArgv(r.envelope.uuid));
    expect(r.envelope.argv).toContain('--yes');
    expect(r.stderr).toContain('预览');
    expect(r.stderr).toContain('默认真转发');
    expect(r.stderr).toContain('--from-conversation-id');

    const f2 = makeFake();
    const r2 = await runCli(runForward, f2, [...baseArgs, '--uuid', 'uuid_demo_1', '--dry-run', '--json'], {
      envExtra: { DWS_BIN: join(f2.dir, 'no-such-dws') },
    });
    expect(r2.code).toBe(0);
    expect(r2.calls).toEqual([]);
    expect(r2.envelope.argv).toEqual(forwardArgv('uuid_demo_1'));
  });

  test('真执行：argv 精确（显式 uuid）、读回 present 会话匹配 → verified:true exit0，不抄源正文', async () => {
    const f = makeFake({
      forward: [qOk(fwdOkPayload())],
      mget: [fwdVerifyMget()],
    });
    const r = await runCli(runForward, f, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(2);
    expect(r.calls[0]).toEqual(forwardArgv('uuid_demo_1'));
    expect(r.calls[1]).toEqual(MGET_ARGV('msg_fwd_1'));
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'forward',
      dryRun: false,
      messageId: 'msg_fwd_1',
      srcConversationId: FWD_SRC,
      destConversationId: FWD_DEST,
      requestedDestConversationId: FWD_DEST,
      uuid: 'uuid_demo_1',
      idempotentHit: false,
      verify: { verified: true, found: true, conversationId: FWD_DEST },
      argv: forwardArgv('uuid_demo_1'),
    });
    expect(r.envelope.data).toBeUndefined();
    expect(r.envelope.raw).toBeUndefined();
    expect(JSON.stringify(r.envelope)).not.toContain('源消息正文示例XYZ');
    expect(JSON.stringify(r.envelope)).not.toContain('敏感示例正文');
    expect(r.stdout).not.toContain('敏感示例正文');
    expect(r.stderr).not.toContain('敏感示例正文');
    expect(r.stderr).toContain('读回已定位');
  });

  test('默认 uuid（dws-hub-forward- 前缀）与 --no-verify 跳过读回', async () => {
    const f = makeFake({
      forward: [qOk(fwdOkPayload())],
      mget: [fwdVerifyMget()],
    });
    const r = await runCli(runForward, f, [...baseArgs, '--no-verify', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(1);
    const uuidIdx = r.calls[0].indexOf('--uuid');
    expect(uuidIdx).toBeGreaterThan(0);
    const uuid = r.calls[0][uuidIdx + 1];
    expect(uuid.startsWith('dws-hub-forward-')).toBe(true);
    expect(r.calls[0]).toEqual(forwardArgv(uuid));
    expect(r.envelope.uuid).toBe(uuid);
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'forward',
      messageId: 'msg_fwd_1',
      idempotentHit: false,
      verify: { skipped: 'no-verify' },
    });
    expect(r.calls.some((c) => c.includes('+messages-mget'))).toBe(false);
    expect(r.stderr).toContain('--no-verify');
    expect(r.envelope.data).toBeUndefined();
    expect(r.envelope.raw).toBeUndefined();
    expect(r.stdout).not.toContain('敏感示例正文');
  });

  test('别名 --msg-id / --src-conversation-id / --dest-conversation-id；同值重复 OK，异值 E_CONFLICT', async () => {
    const f = makeFake();
    const r = await runCli(runForward, f, [
      '--msg-id', 'msg_demo',
      '--src-conversation-id', FWD_SRC,
      '--dest-conversation-id', FWD_DEST,
      '--dry-run', '--json',
    ]);
    expect(r.code).toBe(0);
    expect(r.envelope.messageId).toBe('msg_demo');
    expect(r.envelope.srcConversationId).toBe(FWD_SRC);
    expect(r.envelope.destConversationId).toBe(FWD_DEST);
    expect(r.calls).toEqual([]);

    const f2 = makeFake();
    const r2 = await runCli(runForward, f2, [
      ...baseArgs,
      '--msg-id', 'msg_demo',
      '--src-conversation-id', FWD_SRC,
      '--dest-conversation-id', FWD_DEST,
      '--dry-run', '--json',
    ]);
    expect(r2.code).toBe(0);
    expect(f2.calls()).toEqual([]);

    const conflicts = [
      [
        '--message-id', 'msg_demo', '--msg-id', 'msg_demo2',
        '--from-conversation-id', FWD_SRC, '--to-conversation-id', FWD_DEST,
        '--dry-run', '--json',
      ],
      [
        '--message-id', 'msg_demo',
        '--from-conversation-id', FWD_SRC, '--src-conversation-id', 'cid_demo_c',
        '--to-conversation-id', FWD_DEST,
        '--dry-run', '--json',
      ],
      [
        '--message-id', 'msg_demo',
        '--from-conversation-id', FWD_SRC,
        '--to-conversation-id', FWD_DEST, '--dest-conversation-id', 'cid_demo_c',
        '--dry-run', '--json',
      ],
    ];
    for (const argv of conflicts) {
      const fc = makeFake();
      const rc = await runCli(runForward, fc, argv);
      expect(rc.code).toBe(2);
      expect(rc.envelope.code).toBe('E_CONFLICT');
      expect(rc.envelope.hint).toContain('同义参数');
      expect(rc.calls).toEqual([]);
    }
  });

  test('响应 conversationId != dest → E_FORWARD_DEST_MISMATCH exit1 零读回', async () => {
    const f = makeFake({ forward: [qOk(fwdOkPayload('msg_fwd_1', 'cid_demo_c'))] });
    const r = await runCli(runForward, f, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(r.code).toBe(1);
    expect(r.calls.length).toBe(1);
    expect(r.envelope).toMatchObject({
      ok: false,
      command: 'forward',
      code: 'E_FORWARD_DEST_MISMATCH',
      messageId: 'msg_fwd_1',
      destConversationId: 'cid_demo_c',
      requestedDestConversationId: FWD_DEST,
      uuid: 'uuid_demo_1',
    });
    expect(r.envelope.data).toBeUndefined();
    expect(r.envelope.raw).toBeUndefined();
    expect(r.envelope.message).toContain('cid_demo_c');
    expect(r.envelope.message).toContain(FWD_DEST);
    expect(r.envelope.hint).toContain('--to-conversation-id');
    expect(r.stdout).not.toContain('敏感示例正文');
    expect(r.stderr).toContain('E_FORWARD_DEST_MISMATCH');
    expect(r.stderr).not.toContain('敏感示例正文');
  });

  test('读回会话不符 → E_FORWARD_DEST_MISMATCH exit1', async () => {
    const f = makeFake({
      forward: [qOk(fwdOkPayload())],
      mget: [fwdVerifyMget('msg_fwd_1', 'cid_demo_c')],
    });
    const r = await runCli(runForward, f, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(r.code).toBe(1);
    expect(r.calls.length).toBe(2);
    expect(r.envelope).toMatchObject({
      ok: false,
      command: 'forward',
      code: 'E_FORWARD_DEST_MISMATCH',
      messageId: 'msg_fwd_1',
      destConversationId: 'cid_demo_c',
      requestedDestConversationId: FWD_DEST,
      verify: { verified: false, found: true, conversationId: 'cid_demo_c' },
    });
    expect(r.envelope.hint).toContain('--to-conversation-id');
    expect(r.envelope.message).toContain('cid_demo_c');
    expect(r.envelope.data).toBeUndefined();
    expect(r.envelope.raw).toBeUndefined();
    expect(r.stderr).toContain('E_FORWARD_DEST_MISMATCH');
    expect(r.stdout).not.toContain('敏感示例正文');
  });

  test('读回 present 但缺 conversationId → verified:false found:true conversation_unknown exit0 + 警告', async () => {
    const f = makeFake({
      forward: [qOk(fwdOkPayload())],
      mget: [qOk(mgetPayload([{
        messageId: 'msg_fwd_1', openMessageId: 'msg_fwd_1', text: '源消息正文示例XYZ',
      }]))],
    });
    const r = await runCli(runForward, f, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(2);
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'forward',
      dryRun: false,
      messageId: 'msg_fwd_1',
      srcConversationId: FWD_SRC,
      destConversationId: FWD_DEST,
      requestedDestConversationId: FWD_DEST,
      uuid: 'uuid_demo_1',
      idempotentHit: false,
      verify: {
        verified: false,
        found: true,
        conversationId: null,
        reason: 'conversation_unknown',
      },
    });
    expect(r.envelope.verify.verified).toBe(false);
    expect(r.stderr).toContain('读回未确认所属会话');
    expect(r.stderr).toContain('read message');
    expect(r.envelope.data).toBeUndefined();
    expect(r.envelope.raw).toBeUndefined();
    expect(r.stdout).not.toContain('敏感示例正文');
    expect(r.stdout).not.toContain('源消息正文示例XYZ');
  });

  test('响应无 messageId → verified:false reason:no_message_id exit0 + 警告', async () => {
    const f = makeFake({
      forward: [qOk({
        ok: true,
        result: { status: 'done' },
        sourceEcho: '敏感示例正文',
      })],
    });
    const r = await runCli(runForward, f, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(1);
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'forward',
      dryRun: false,
      messageId: null,
      destConversationId: FWD_DEST,
      requestedDestConversationId: FWD_DEST,
      idempotentHit: false,
      verify: { verified: false, reason: 'no_message_id' },
    });
    expect(r.envelope.data).toBeUndefined();
    expect(r.envelope.raw).toBeUndefined();
    expect(r.stdout).not.toContain('敏感示例正文');
    expect(r.stderr).toContain('未返回 messageId');
    expect(r.stderr).toContain('read message');
  });

  test('读回未定位（absent / unknown / 读回异常）→ verified:false exit0 + 警告', async () => {
    const fAbsent = makeFake({
      forward: [qOk(fwdOkPayload())],
      mget: [qOk(mgetPayload([], { notFoundMessageIds: ['msg_fwd_1'] }))],
    });
    const rAbsent = await runCli(runForward, fAbsent, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(rAbsent.code).toBe(0);
    expect(rAbsent.calls.length).toBe(2);
    expect(rAbsent.envelope).toMatchObject({
      ok: true,
      messageId: 'msg_fwd_1',
      verify: { verified: false, found: false, state: 'absent' },
    });
    expect(rAbsent.stderr).toContain('读回未定位');
    expect(rAbsent.stderr).toContain('read message');
    expect(rAbsent.envelope.data).toBeUndefined();
    expect(rAbsent.envelope.raw).toBeUndefined();
    expect(rAbsent.stdout).not.toContain('敏感示例正文');

    const fUnknown = makeFake({
      forward: [qOk(fwdOkPayload())],
      mget: [qOk({
        messages: [], complete: false, messagesComplete: false,
        failedCount: 1, failures: [{ id: 'msg_fwd_1' }],
      })],
    });
    const rUnknown = await runCli(runForward, fUnknown, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(rUnknown.code).toBe(0);
    expect(rUnknown.calls.length).toBe(2);
    expect(rUnknown.envelope.verify).toEqual({ verified: false, found: false, state: 'unknown' });
    expect(rUnknown.stderr).toContain('读回未定位');
    expect(rUnknown.envelope.data).toBeUndefined();
    expect(rUnknown.envelope.raw).toBeUndefined();
    expect(rUnknown.stdout).not.toContain('敏感示例正文');

    const fErr = makeFake({
      forward: [qOk(fwdOkPayload())],
      mget: [qAuth()],
    });
    const rErr = await runCli(runForward, fErr, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(rErr.code).toBe(0);
    expect(rErr.calls.length).toBe(2);
    expect(rErr.envelope.ok).toBe(true);
    expect(rErr.envelope.verify).toEqual({ verified: false, found: false, state: 'unknown' });
    expect(rErr.stderr).toContain('读回未定位');
    expect(rErr.envelope.data).toBeUndefined();
    expect(rErr.envelope.raw).toBeUndefined();
    expect(rErr.stdout).not.toContain('敏感示例正文');
  });

  test('幂等 repeated（send 同款文案）→ idempotentHit:true 跳读回 exit0', async () => {
    const f = makeFake({
      forward: [qRepeated('uuid_demo_1')],
      mget: [fwdVerifyMget()],
    });
    const r = await runCli(runForward, f, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(r.code).toBe(0);
    expect(r.calls.length).toBe(1);
    expect(r.calls[0]).toEqual(forwardArgv('uuid_demo_1'));
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'forward',
      dryRun: false,
      messageId: null,
      uuid: 'uuid_demo_1',
      idempotentHit: true,
      verify: { skipped: 'idempotent' },
    });
    expect(r.envelope.data).toBeUndefined();
    expect(r.envelope.raw).toBeUndefined();
    expect(r.envelope.duplicated).toBeUndefined();
    expect(r.stdout).not.toContain('敏感示例正文');
    expect(r.stderr).not.toContain('敏感示例正文');
    expect(r.stderr).toContain('幂等命中');
    expect(r.calls.some((c) => c.includes('+messages-mget'))).toBe(false);
  });

  test('参数错误（缺参 / 非 cid 形态 / --yes / --conversation-id / 空 uuid / 未知 / 位置参数）→ exit2 零 spawn', async () => {
    const f = makeFake();
    const cases = [
      {
        argv: ['--from-conversation-id', FWD_SRC, '--to-conversation-id', FWD_DEST, '--json'],
        code: 'E_MISSING_ARG', msg: '--message-id',
      },
      {
        argv: ['--message-id', 'msg_demo', '--to-conversation-id', FWD_DEST, '--json'],
        code: 'E_MISSING_ARG', msg: '--from-conversation-id',
      },
      {
        argv: ['--message-id', 'msg_demo', '--from-conversation-id', FWD_SRC, '--json'],
        code: 'E_MISSING_ARG', msg: '--to-conversation-id',
      },
      {
        argv: ['--message-id', '', '--from-conversation-id', FWD_SRC, '--to-conversation-id', FWD_DEST, '--json'],
        code: 'E_BAD_VALUE', msg: '--message-id',
      },
      {
        argv: ['--message-id', 'msg_demo', '--from-conversation-id', '', '--to-conversation-id', FWD_DEST, '--json'],
        code: 'E_BAD_VALUE', msg: '--from-conversation-id',
      },
      {
        argv: ['--message-id', 'msg_demo', '--from-conversation-id', '示例群甲', '--to-conversation-id', FWD_DEST, '--json'],
        code: 'E_BAD_CONVERSATION_ID', hint: 'openConversationId',
      },
      {
        argv: ['--message-id', 'msg_demo', '--from-conversation-id', FWD_SRC, '--to-conversation-id', 'group_demo', '--json'],
        code: 'E_BAD_CONVERSATION_ID', hint: 'openConversationId',
      },
      {
        argv: [...baseArgs, '--yes', '--json'],
        code: 'E_UNKNOWN_ARG', msg: '--yes', hint: '--dry-run',
      },
      {
        argv: [...baseArgs, '--conversation-id', FWD_SRC, '--json'],
        code: 'E_UNKNOWN_ARG', hint: '--from-conversation-id',
      },
      {
        argv: [...baseArgs, '--uuid', '', '--json'],
        code: 'E_BAD_VALUE', msg: '--uuid',
      },
      {
        argv: [...baseArgs, '--bogus', '--json'],
        code: 'E_UNKNOWN_ARG', msg: '--bogus',
      },
      {
        argv: ['msg_demo', '--from-conversation-id', FWD_SRC, '--to-conversation-id', FWD_DEST, '--json'],
        code: 'E_UNKNOWN_ARG', msg: '位置参数',
      },
      {
        argv: [...baseArgs, '--yes', '--dry-run', '--json'],
        code: 'E_UNKNOWN_ARG', msg: '--yes',
      },
    ];
    for (const c of cases) {
      const r = await runCli(runForward, f, c.argv);
      expect(r.code).toBe(2);
      expect(r.envelope.ok).toBe(false);
      expect(r.envelope.code).toBe(c.code);
      if (c.msg) expect(r.envelope.message).toContain(c.msg);
      if (c.hint) expect(r.envelope.hint).toContain(c.hint);
    }
    expect(f.calls()).toEqual([]);
  });

  test('forward dws 失败：业务拒绝→3 / auth→4 / 非 JSON→5 / spawn→5；信封不透传 raw/data/敏感正文', async () => {
    // 真实失败响应可能回显源内容：raw 含「敏感示例正文」，失败信封不得泄漏
    const sensitiveFailure = {
      mode: 'fail',
      payload: {
        ok: false,
        error: { category: 'api', message: '转发业务拒绝示例' },
        sourceEcho: '敏感示例正文',
      },
    };
    const fFail = makeFake({ forward: [sensitiveFailure] });
    const rFail = await runCli(runForward, fFail, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(rFail.code).toBe(3);
    expect(rFail.calls.length).toBe(1);
    expect(rFail.envelope).toMatchObject({
      ok: false,
      command: 'forward',
      code: 'E_DWS_FAILED',
      requestedMessageId: 'msg_demo',
      srcConversationId: FWD_SRC,
      destConversationId: FWD_DEST,
      uuid: 'uuid_demo_1',
    });
    expect(rFail.envelope.message).toContain('转发业务拒绝示例');
    expect(rFail.envelope.data).toBeUndefined();
    expect(rFail.envelope.raw).toBeUndefined();
    expect(rFail.envelope.detail).toBeUndefined();
    expect(rFail.stdout).not.toContain('敏感示例正文');
    expect(JSON.stringify(rFail.envelope)).not.toContain('敏感示例正文');
    expect(rFail.stderr).not.toContain('敏感示例正文');
    expect(rFail.stderr).toContain('E_DWS_FAILED');

    const fAuth = makeFake({ forward: [qAuth()] });
    const rAuth = await runCli(runForward, fAuth, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(rAuth.code).toBe(4);
    expect(rAuth.calls.length).toBe(1);
    expect(rAuth.envelope.code).toBe('E_AUTH');
    expect(rAuth.envelope.hint).toContain('dws auth status');
    expect(rAuth.envelope.data).toBeUndefined();
    expect(rAuth.envelope.raw).toBeUndefined();

    const fNonjson = makeFake({ forward: [qNonjson('敏感示例正文 paging 1/1 ...')] });
    const rNonjson = await runCli(runForward, fNonjson, [...baseArgs, '--uuid', 'uuid_demo_1', '--json']);
    expect(rNonjson.code).toBe(5);
    expect(rNonjson.calls.length).toBe(1);
    expect(rNonjson.envelope.code).toBe('E_INTERNAL');
    expect(rNonjson.envelope.message).toContain('不是合法 JSON');
    expect(rNonjson.envelope.data).toBeUndefined();
    expect(rNonjson.envelope.raw).toBeUndefined();
    expect(rNonjson.stdout).not.toContain('敏感示例正文');
    expect(JSON.stringify(rNonjson.envelope)).not.toContain('敏感示例正文');
    expect(rNonjson.stderr).not.toContain('敏感示例正文');

    const fSpawn = makeFake();
    const rSpawn = await runCli(runForward, fSpawn, [...baseArgs, '--uuid', 'uuid_demo_1', '--json'], {
      envExtra: { DWS_BIN: join(fSpawn.dir, 'no-such-dws') },
    });
    expect(rSpawn.code).toBe(5);
    expect(rSpawn.calls).toEqual([]);
    expect(rSpawn.envelope.code).toBe('E_INTERNAL');
    expect(rSpawn.envelope.message).toContain('无法启动 dws');
    expect(rSpawn.envelope.hint).toContain('--bin');
    expect(rSpawn.envelope.data).toBeUndefined();
    expect(rSpawn.envelope.raw).toBeUndefined();
  });
});

/* ══ 4. send status ════════════════════════════════════════════════════════ */

describe('runSendStatus', () => {
  const SEND_STATUS_ARGV = [
    'chat', '+messages-query-send-status', '--open-task-id', 'ot_demo_1', '--format', 'json',
  ];

  test('成功：argv 精确无 --yes，投影 messageRef/messageId/conversationId/sendStatus/result/nextActions；不建 DB', async () => {
    const payload = {
      ok: true,
      messageRef: { openMessageId: 'msg_demo', openConversationId: 'cid_demo_a' },
      result: { sendStatus: 'sent', detail: '示例结果' },
      nextActions: ['wait'],
      extraField: '示例附加字段',
    };
    const f = makeFake({ sendStatus: [qOk(payload)] });
    const dbPath = join(f.dir, 'data', 'db', 'dws-hub.db');
    const homePath = join(f.dir, 'home');
    const r = await runCli(runSendStatus, f, ['--open-task-id', 'ot_demo_1', '--json'], {
      envExtra: { DWS_HUB_DB: dbPath, DWS_HUB_HOME: homePath },
    });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([SEND_STATUS_ARGV]);
    expect(r.calls[0].includes('--yes')).toBe(false);
    expect(r.envelope).toMatchObject({
      ok: true,
      command: 'send.status',
      openTaskId: 'ot_demo_1',
      messageId: 'msg_demo',
      conversationId: 'cid_demo_a',
      messageRef: payload.messageRef,
      sendStatus: 'sent',
      result: payload.result,
      nextActions: ['wait'],
      data: payload,
    });
    expect(r.envelope.raw).toContain('msg_demo');
    expect(typeof r.envelope.raw).toBe('string');
    expect(r.stdout.trim().split('\n').length).toBe(1);
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(homePath)).toBe(false);
    expect(r.stderr).toContain('sendStatus=sent');
  });

  test('嵌套投影：data / result 嵌套；messageRef null 仍 ok:true exit0（sendStatus 失败值不造假布尔）', async () => {
    // data 嵌套 + sendStatus failed
    const p1 = {
      ok: true,
      data: {
        messageRef: { messageId: 'msg_demo2', conversationId: 'cid_demo_b' },
        result: { sendStatus: 'failed', reason: '示例失败' },
        nextActions: ['retry'],
      },
    };
    const f1 = makeFake({ sendStatus: [qOk(p1)] });
    const r1 = await runCli(runSendStatus, f1, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(r1.code).toBe(0);
    expect(r1.envelope).toMatchObject({
      ok: true,
      command: 'send.status',
      openTaskId: 'ot_demo_1',
      messageId: 'msg_demo2',
      conversationId: 'cid_demo_b',
      messageRef: p1.data.messageRef,
      sendStatus: 'failed',
      result: p1.data.result,
      nextActions: ['retry'],
      data: p1,
    });

    // result 嵌套
    const p2 = {
      ok: true,
      result: {
        messageRef: { openMessageId: 'msg_demo3' },
        sendStatus: 'queued',
        nextActions: ['next_a'],
      },
    };
    const f2 = makeFake({ sendStatus: [qOk(p2)] });
    const r2 = await runCli(runSendStatus, f2, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(r2.code).toBe(0);
    expect(r2.envelope).toMatchObject({
      messageId: 'msg_demo3',
      conversationId: null,
      messageRef: p2.result.messageRef,
      sendStatus: 'queued',
      result: p2.result,
      nextActions: ['next_a'],
      data: p2,
    });

    // messageRef null 但 sendStatus 有值 → ok:true exit0
    const p3 = { ok: true, messageRef: null, sendStatus: 'failed', result: null };
    const f3 = makeFake({ sendStatus: [qOk(p3)] });
    const r3 = await runCli(runSendStatus, f3, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(r3.code).toBe(0);
    expect(r3.envelope).toMatchObject({
      ok: true,
      command: 'send.status',
      openTaskId: 'ot_demo_1',
      messageId: null,
      conversationId: null,
      messageRef: null,
      sendStatus: 'failed',
      result: null,
      nextActions: null,
      data: p3,
    });

    // data.result 嵌套：messageRef 不跨到 data.result.messageRef；sendStatus 取 data.result.sendStatus
    const p4 = {
      ok: true,
      data: { result: { messageRef: { openConversationId: 'cid_demo_c' }, sendStatus: 'ok' } },
    };
    const f4 = makeFake({ sendStatus: [qOk(p4)] });
    const r4 = await runCli(runSendStatus, f4, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(r4.code).toBe(0);
    expect(r4.envelope).toMatchObject({
      ok: true,
      messageId: null,
      conversationId: null,
      messageRef: null,
      sendStatus: 'ok',
      result: p4.data.result,
      nextActions: null,
      data: p4,
    });
  });

  test('真实下层形状：result.status SUCCESS + openMessageId/openConversationId 投影（含/不含 messageRef，raw/data 保留）', async () => {
    const realPayload = {
      contractVersion: 'im.message-send-status.v1',
      result: {
        status: 'SUCCESS',
        openTaskId: 'task_demo',
        openMessageId: 'msg_demo',
        openConversationId: 'cid_demo_a',
      },
      messageRef: { openMessageId: 'msg_demo', openConversationId: 'cid_demo_a' },
      nextActions: [],
      success: true,
    };
    const f1 = makeFake({ sendStatus: [qOk(realPayload)] });
    const r1 = await runCli(runSendStatus, f1, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(r1.code).toBe(0);
    expect(r1.envelope).toMatchObject({
      ok: true,
      command: 'send.status',
      openTaskId: 'ot_demo_1',
      messageId: 'msg_demo',
      conversationId: 'cid_demo_a',
      messageRef: realPayload.messageRef,
      sendStatus: 'SUCCESS',
      result: realPayload.result,
      nextActions: [],
      data: realPayload,
    });
    expect(typeof r1.envelope.raw).toBe('string');
    expect(r1.envelope.raw).toContain('im.message-send-status.v1');
    expect(r1.stdout.trim().split('\n').length).toBe(1);

    // messageRef 缺失：回退 result.openMessageId / result.openConversationId
    const noRefPayload = {
      contractVersion: 'im.message-send-status.v1',
      result: {
        status: 'SUCCESS',
        openTaskId: 'task_demo',
        openMessageId: 'msg_demo2',
        openConversationId: 'cid_demo_b',
      },
      nextActions: ['noop'],
      success: true,
    };
    const f2 = makeFake({ sendStatus: [qOk(noRefPayload)] });
    const r2 = await runCli(runSendStatus, f2, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(r2.code).toBe(0);
    expect(r2.envelope).toMatchObject({
      ok: true,
      command: 'send.status',
      openTaskId: 'ot_demo_1',
      messageId: 'msg_demo2',
      conversationId: 'cid_demo_b',
      messageRef: null,
      sendStatus: 'SUCCESS',
      result: noRefPayload.result,
      nextActions: ['noop'],
      data: noRefPayload,
    });
    expect(typeof r2.envelope.raw).toBe('string');
    expect(r2.envelope.raw).toContain('msg_demo2');

    // messageRef 优先于 result.open*
    const bothPayload = {
      ok: true,
      messageRef: { openMessageId: 'msg_ref', openConversationId: 'cid_ref' },
      result: {
        status: 'SUCCESS',
        openMessageId: 'msg_result',
        openConversationId: 'cid_result',
      },
    };
    const f3 = makeFake({ sendStatus: [qOk(bothPayload)] });
    const r3 = await runCli(runSendStatus, f3, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(r3.code).toBe(0);
    expect(r3.envelope.messageId).toBe('msg_ref');
    expect(r3.envelope.conversationId).toBe('cid_ref');
    expect(r3.envelope.sendStatus).toBe('SUCCESS');

    // payload.status 回退
    const statusPayload = { ok: true, status: 'RUNNING' };
    const f4 = makeFake({ sendStatus: [qOk(statusPayload)] });
    const r4 = await runCli(runSendStatus, f4, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(r4.code).toBe(0);
    expect(r4.envelope.sendStatus).toBe('RUNNING');
    expect(r4.envelope.messageId).toBe(null);
    expect(r4.envelope.conversationId).toBe(null);
  });

  test('参数错误（缺参/空/--dry-run/--task-id/未知/位置参数）→ exit2 零 spawn', async () => {
    const f = makeFake();
    const cases = [
      { argv: ['--json'], code: 'E_MISSING_ARG', msg: '--open-task-id' },
      { argv: ['--open-task-id', '', '--json'], code: 'E_BAD_VALUE', msg: '--open-task-id' },
      {
        argv: ['--open-task-id', 'ot_demo_1', '--dry-run', '--json'],
        code: 'E_UNKNOWN_ARG', msg: '只读', hint: '无需 --dry-run',
      },
      {
        argv: ['--task-id', 'ot_demo_1', '--json'],
        code: 'E_UNKNOWN_ARG', msg: '--task-id', hint: '--open-task-id',
      },
      { argv: ['--open-task-id', 'ot_demo_1', '--bogus', '--json'], code: 'E_UNKNOWN_ARG', msg: '--bogus' },
      { argv: ['ot_demo_1', '--json'], code: 'E_UNKNOWN_ARG', msg: '位置参数' },
    ];
    for (const c of cases) {
      const r = await runCli(runSendStatus, f, c.argv);
      expect(r.code).toBe(2);
      expect(r.envelope.ok).toBe(false);
      expect(r.envelope.code).toBe(c.code);
      if (c.msg) expect(r.envelope.message).toContain(c.msg);
      if (c.hint) expect(r.envelope.hint).toContain(c.hint);
    }
    expect(f.calls()).toEqual([]);
  });

  test('失败：dws 业务拒绝→3 / auth→4 / 非 JSON→5 / spawn→5', async () => {
    const fFail = makeFake({ sendStatus: [qFail('查询业务拒绝示例')] });
    const rFail = await runCli(runSendStatus, fFail, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(rFail.code).toBe(3);
    expect(rFail.calls).toEqual([SEND_STATUS_ARGV]);
    expect(rFail.envelope).toMatchObject({
      ok: false,
      command: 'send.status',
      openTaskId: 'ot_demo_1',
      code: 'E_DWS_FAILED',
    });
    expect(rFail.envelope.message).toContain('查询业务拒绝示例');
    expect(rFail.envelope.data).toBeTruthy();
    expect(typeof rFail.envelope.raw).toBe('string');
    expect(rFail.stderr).toContain('E_DWS_FAILED');

    const fAuth = makeFake({ sendStatus: [qAuth()] });
    const rAuth = await runCli(runSendStatus, fAuth, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(rAuth.code).toBe(4);
    expect(rAuth.envelope.code).toBe('E_AUTH');
    expect(rAuth.envelope.hint).toContain('dws auth status');

    const fNonjson = makeFake({ sendStatus: [qNonjson()] });
    const rNonjson = await runCli(runSendStatus, fNonjson, ['--open-task-id', 'ot_demo_1', '--json']);
    expect(rNonjson.code).toBe(5);
    expect(rNonjson.envelope.code).toBe('E_INTERNAL');
    expect(rNonjson.envelope.message).toContain('不是合法 JSON');

    const fSpawn = makeFake();
    const rSpawn = await runCli(runSendStatus, fSpawn, ['--open-task-id', 'ot_demo_1', '--json'], {
      envExtra: { DWS_BIN: join(fSpawn.dir, 'no-such-dws') },
    });
    expect(rSpawn.code).toBe(5);
    expect(rSpawn.calls).toEqual([]);
    expect(rSpawn.envelope.code).toBe('E_INTERNAL');
    expect(rSpawn.envelope.message).toContain('无法启动 dws');
  });
});
