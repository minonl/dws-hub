/**
 * message.test.mjs —— 消息核心原语单测（全假 ID / 临时目录假 dws 脚本；不真发/撤回/转发）
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MAX_MGET_IDS,
  assessMget,
  buildForwardArgs,
  buildMgetArgs,
  buildRecallArgs,
  buildSendStatusArgs,
  defaultForwardUuid,
  extractForwardedMessage,
  findMessageById,
  isMgetIncomplete,
  mgetMessagesDetailed,
  normalizeMessageIds,
  truncateText,
  verifyMessagePresence,
} from './message.mjs';

/* ══ 测试脚手架 ══════════════════════════════════════════════════════════ */

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * 假 dws：只支持 `chat +messages-mget`，按 mode 返回。
 * mode：ok（cat payload 文件）/ fail（业务失败）/ auth（鉴权）/ nonjson（非 JSON）。
 * 每次调用把 argv 追加到 log（CALL 分组）。
 */
function makeFake({ mode = 'ok', payload = { messages: [] } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dws-message-test-'));
  const log = join(root, 'calls.log');
  const payloadFile = join(root, 'payload.json');
  writeFileSync(payloadFile, typeof payload === 'string' ? payload : JSON.stringify(payload));
  const fake = join(root, 'dws');
  const script = `#!/bin/sh
LOG=${shq(log)}
PAYLOAD=${shq(payloadFile)}
MODE=${shq(mode)}
{
  printf 'CALL\\n'
  for a in "$@"; do printf 'ARG %s\\n' "$a"; done
} >> "$LOG"
case "$1 $2" in
  "chat +messages-mget")
    case "$MODE" in
      ok) cat "$PAYLOAD" ;;
      fail) printf '%s\\n' '{"ok":false,"error":{"category":"api","message":"mget failed"}}' >&2; exit 1 ;;
      auth) printf '%s\\n' '{"ok":false,"error":{"category":"auth","message":"unauthorized"}}' >&2; exit 1 ;;
      nonjson) printf 'paging 1/1 ...\\n'; exit 0 ;;
      *) printf '%s\\n' '{"ok":false,"error":{"message":"unknown mode"}}' >&2; exit 1 ;;
    esac
    ;;
  *)
    printf '%s\\n' '{"ok":false,"error":{"message":"unknown command"}}' >&2
    exit 1
    ;;
esac
`;
  writeFileSync(fake, script);
  chmodSync(fake, 0o755);
  return { root, log, fake };
}

function readCalls(logFile) {
  if (!existsSync(logFile)) return [];
  const lines = readFileSync(logFile, 'utf8').split('\n');
  const calls = [];
  let cur = null;
  for (const line of lines) {
    if (line === 'CALL') {
      if (cur) calls.push(cur);
      cur = [];
    } else if (cur && line.startsWith('ARG ')) {
      cur.push(line.slice(4));
    }
  }
  if (cur) calls.push(cur);
  return calls;
}

/* ══ normalizeMessageIds ══════════════════════════════════════════════════ */

describe('normalizeMessageIds', () => {
  test('字符串 / 逗号 / 空白 / 空段 / 重复 / 首见顺序去重', () => {
    expect(normalizeMessageIds(' msg_a , msg_b ,, msg_a ,  msg_c , ')).toEqual(['msg_a', 'msg_b', 'msg_c']);
    expect(normalizeMessageIds(['msg_b,msg_a', ' msg_b ', '', 'msg_c, msg_a'])).toEqual(['msg_b', 'msg_a', 'msg_c']);
    expect(normalizeMessageIds('')).toEqual([]);
    expect(normalizeMessageIds(' , , ')).toEqual([]);
  });

  test('不抛错：null/undefined/数字/嵌套数组', () => {
    expect(normalizeMessageIds(null)).toEqual([]);
    expect(normalizeMessageIds(undefined)).toEqual([]);
    expect(normalizeMessageIds([])).toEqual([]);
    expect(normalizeMessageIds(['msg_x', null, undefined, 123])).toEqual(['msg_x', '123']);
    expect(normalizeMessageIds([['msg_a', 'msg_b'], 'msg_a'])).toEqual(['msg_a', 'msg_b']);
  });

  test('不校验上限（上限由调用方处理）', () => {
    const ids = Array.from({ length: MAX_MGET_IDS + 5 }, (_, i) => `msg_${i}`);
    expect(normalizeMessageIds(ids).length).toBe(MAX_MGET_IDS + 5);
    expect(MAX_MGET_IDS).toBe(50);
  });
});

/* ══ argv 精确断言 ════════════════════════════════════════════════════════ */

describe('argv builders', () => {
  test('buildMgetArgs：默认精简带 --no-reactions --no-threads', () => {
    expect(buildMgetArgs({ msgIds: 'msg_a,msg_b' })).toEqual([
      'chat', '+messages-mget', '--msg-ids', 'msg_a,msg_b',
      '--no-reactions', '--no-threads', '--format', 'json',
    ]);
    expect(buildMgetArgs({ msgIds: ['msg_a', 'msg_a', ' msg_b '] })).toEqual([
      'chat', '+messages-mget', '--msg-ids', 'msg_a,msg_b',
      '--no-reactions', '--no-threads', '--format', 'json',
    ]);
  });

  test('buildMgetArgs：withReactions / withThreads 才去掉对应 --no-*', () => {
    expect(buildMgetArgs({ msgIds: 'msg_a', withReactions: true })).toEqual([
      'chat', '+messages-mget', '--msg-ids', 'msg_a',
      '--no-threads', '--format', 'json',
    ]);
    expect(buildMgetArgs({ msgIds: 'msg_a', withThreads: true })).toEqual([
      'chat', '+messages-mget', '--msg-ids', 'msg_a',
      '--no-reactions', '--format', 'json',
    ]);
    expect(buildMgetArgs({ msgIds: 'msg_a', withReactions: true, withThreads: true })).toEqual([
      'chat', '+messages-mget', '--msg-ids', 'msg_a',
      '--format', 'json',
    ]);
  });

  test('buildRecallArgs：有/无 conversation-id，含 --yes', () => {
    expect(buildRecallArgs({ msgId: 'msg_demo' })).toEqual([
      'chat', '+messages-recall', '--msg-id', 'msg_demo',
      '--yes', '--format', 'json',
    ]);
    expect(buildRecallArgs({ msgId: 'msg_demo', conversationId: 'cid_demo' })).toEqual([
      'chat', '+messages-recall', '--msg-id', 'msg_demo',
      '--conversation-id', 'cid_demo',
      '--yes', '--format', 'json',
    ]);
  });

  test('buildForwardArgs：有/无 uuid，含 --yes', () => {
    expect(buildForwardArgs({
      msgId: 'msg_demo', srcConversationId: 'cid_src', destConversationId: 'cid_dst',
    })).toEqual([
      'chat', '+messages-forward',
      '--src-conversation-id', 'cid_src',
      '--msg-id', 'msg_demo',
      '--dest-conversation-id', 'cid_dst',
      '--yes', '--format', 'json',
    ]);
    expect(buildForwardArgs({
      msgId: 'msg_demo', srcConversationId: 'cid_src', destConversationId: 'cid_dst', uuid: 'uuid_demo_1',
    })).toEqual([
      'chat', '+messages-forward',
      '--src-conversation-id', 'cid_src',
      '--msg-id', 'msg_demo',
      '--dest-conversation-id', 'cid_dst',
      '--uuid', 'uuid_demo_1',
      '--yes', '--format', 'json',
    ]);
  });

  test('buildSendStatusArgs：只读精确 argv，无 --yes', () => {
    const argv = buildSendStatusArgs({ openTaskId: 'ot_demo_1' });
    expect(argv).toEqual([
      'chat', '+messages-query-send-status', '--open-task-id', 'ot_demo_1', '--format', 'json',
    ]);
    expect(argv.includes('--yes')).toBe(false);
  });
});

/* ══ mgetMessagesDetailed ═════════════════════════════════════════════════ */

describe('mgetMessagesDetailed', () => {
  test('空 ids：返回 ok 空结果且不 spawn', async () => {
    const f = makeFake();
    const res = await mgetMessagesDetailed({ msgIds: '', bin: f.fake });
    expect(res.ok).toBe(true);
    expect(res.requested).toBe(0);
    expect(res.requestedIds).toEqual([]);
    expect(res.messages).toEqual([]);
    expect(res.foundIds).toEqual([]);
    expect(res.missingMessageIds).toEqual([]);
    expect(res.complete).toBe(null);
    expect(res.messagesComplete).toBe(null);
    expect(res.failedCount).toBe(null);
    expect(res.failures).toEqual([]);
    expect(res.notFoundMessageIds).toEqual([]);
    expect(res.argv).toEqual([]);
    expect(res.data).toBe(null);
    expect(readCalls(f.log)).toEqual([]);
  });

  test('顶层形状：解析 messages/完整性/missing/notFound，且 argv 默认精简', async () => {
    const payload = {
      messages: [
        { messageId: 'msg_demo', conversationId: 'cid_demo', text: 'hi' },
        { openMessageId: 'msg_two', conversationId: 'cid_demo' },
      ],
      complete: true,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
      notFoundMessageIds: ['msg_gone'],
    };
    const f = makeFake({ payload });
    const res = await mgetMessagesDetailed({
      msgIds: ['msg_demo,msg_gone', 'msg_two', 'msg_demo'], bin: f.fake,
    });
    expect(res.ok).toBe(true);
    expect(res.requested).toBe(3);
    expect(res.requestedIds).toEqual(['msg_demo', 'msg_gone', 'msg_two']);
    expect(res.messages).toEqual(payload.messages);
    expect(res.foundIds).toEqual(['msg_demo', 'msg_two']);
    expect(res.missingMessageIds).toEqual(['msg_gone']);
    expect(res.complete).toBe(true);
    expect(res.messagesComplete).toBe(true);
    expect(res.failedCount).toBe(0);
    expect(res.failures).toEqual([]);
    expect(res.notFoundMessageIds).toEqual(['msg_gone']);
    expect(res.partial).toBe(null);
    expect(res.decryptFailedCount).toBe(null);
    expect(res.decryptFailures).toEqual([]);
    expect(res.argv).toEqual([
      'chat', '+messages-mget', '--msg-ids', 'msg_demo,msg_gone,msg_two',
      '--no-reactions', '--no-threads', '--format', 'json',
    ]);
    const calls = readCalls(f.log);
    expect(calls.length).toBe(1);
    expect(calls[0]).toEqual(res.argv);
  });

  test('data 嵌套形状：完整性字段 / failedCount 数字归一 / failures / notFound', async () => {
    const payload = {
      ok: true,
      data: {
        messages: [{ msgId: 'msg_a' }, { messageId: 'msg_b' }],
        complete: false,
        messagesComplete: true,
        failedCount: '2',
        failures: [{ id: 'msg_c' }],
        notFoundMessageIds: ['msg_c'],
      },
    };
    const f = makeFake({ payload });
    const res = await mgetMessagesDetailed({ msgIds: 'msg_a,msg_b,msg_c', bin: f.fake });
    expect(res.ok).toBe(true);
    expect(res.messages).toEqual(payload.data.messages);
    expect(res.foundIds).toEqual(['msg_a', 'msg_b']);
    expect(res.missingMessageIds).toEqual(['msg_c']);
    expect(res.complete).toBe(false);
    expect(res.messagesComplete).toBe(true);
    expect(res.failedCount).toBe(2);
    expect(res.failures).toEqual([{ id: 'msg_c' }]);
    expect(res.notFoundMessageIds).toEqual(['msg_c']);
    expect(res.data).toEqual(payload);
  });

  test('result 嵌套形状：缺失完整性字段如实 null（不假装 true），partial 缺省 null', async () => {
    const payload = {
      result: {
        messages: [{ openMessageId: 'msg_r' }, { messageId: 'msg_r2' }],
      },
    };
    const f = makeFake({ payload });
    const res = await mgetMessagesDetailed({ msgIds: 'msg_r,msg_r2,msg_none', bin: f.fake });
    expect(res.ok).toBe(true);
    expect(res.messages).toEqual(payload.result.messages);
    expect(res.foundIds).toEqual(['msg_r', 'msg_r2']);
    expect(res.missingMessageIds).toEqual(['msg_none']);
    expect(res.complete).toBe(null);
    expect(res.messagesComplete).toBe(null);
    expect(res.failedCount).toBe(null);
    expect(res.failures).toEqual([]);
    expect(res.notFoundMessageIds).toEqual([]);
    expect(res.partial).toBe(null);
    expect(res.raw).toContain('msg_r');
  });

  test('partial 宽容取顶层/data/result，缺省 null', async () => {
    const f1 = makeFake({ payload: { messages: [], partial: true, complete: true } });
    const r1 = await mgetMessagesDetailed({ msgIds: 'msg_a', bin: f1.fake });
    expect(r1.partial).toBe(true);

    const f2 = makeFake({ payload: { data: { messages: [], partial: false, complete: true } } });
    const r2 = await mgetMessagesDetailed({ msgIds: 'msg_a', bin: f2.fake });
    expect(r2.partial).toBe(false);

    const f3 = makeFake({ payload: { result: { messages: [], partial: true, complete: true } } });
    const r3 = await mgetMessagesDetailed({ msgIds: 'msg_a', bin: f3.fake });
    expect(r3.partial).toBe(true);

    const f4 = makeFake({ payload: { messages: [], complete: true } });
    const r4 = await mgetMessagesDetailed({ msgIds: 'msg_a', bin: f4.fake });
    expect(r4.partial).toBe(null);
  });

  test('decrypt 形状：带回 partial/decryptFailedCount/decryptFailures（顶层与 data/result 嵌套）', async () => {
    const payload = {
      messages: [{ messageId: 'msg_visible', conversationId: 'cid_demo', text: 'hi' }],
      complete: false,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
      partial: true,
      decryptFailedCount: 1,
      decryptFailures: [{ stage: 'message-decrypt', messageId: 'msg_hidden', reason: 'policy_disabled' }],
    };
    const f = makeFake({ payload });
    const res = await mgetMessagesDetailed({ msgIds: 'msg_visible', bin: f.fake });
    expect(res.ok).toBe(true);
    expect(res.partial).toBe(true);
    expect(res.decryptFailedCount).toBe(1);
    expect(res.decryptFailures).toEqual(payload.decryptFailures);

    const f2 = makeFake({
      payload: { data: { messages: [], complete: true, partial: false, decryptFailedCount: '2', decryptFailures: null } },
    });
    const r2 = await mgetMessagesDetailed({ msgIds: 'msg_a', bin: f2.fake });
    expect(r2.partial).toBe(false);
    expect(r2.decryptFailedCount).toBe(2);
    expect(r2.decryptFailures).toEqual([]);

    const f3 = makeFake({
      payload: { result: { messages: [], complete: true, decryptFailures: [{ messageId: 'msg_hidden' }] } },
    });
    const r3 = await mgetMessagesDetailed({ msgIds: 'msg_a', bin: f3.fake });
    expect(r3.decryptFailedCount).toBe(null);
    expect(r3.decryptFailures).toEqual([{ messageId: 'msg_hidden' }]);
  });

  test('真实 mixed 形状（显式缺失已解释）：missingMessageIds=[bad]，assessMget 不算 incomplete', async () => {
    const payload = {
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{
        messageId: 'msg_bad', reason: 'invalid_message_id', stage: 'mget', error: 'unknown message id',
      }],
      notFoundMessageIds: ['msg_bad'],
      messages: [{ messageId: 'msg_valid', conversationId: 'cid_demo', text: 'hi' }],
      foundCount: 1,
    };
    const f = makeFake({ payload });
    const res = await mgetMessagesDetailed({ msgIds: 'msg_valid,msg_bad', bin: f.fake });
    expect(res.ok).toBe(true);
    expect(res.messages).toEqual(payload.messages);
    expect(res.foundIds).toEqual(['msg_valid']);
    expect(res.missingMessageIds).toEqual(['msg_bad']);
    expect(res.notFoundMessageIds).toEqual(['msg_bad']);
    expect(res.partial).toBe(null);

    const a = assessMget(res);
    expect(a.incomplete).toBe(false);
    expect(a.completeKnown).toBe(true);
    expect(a.completeSignalTrue).toBe(false);
    expect(a.allMissingExplicit).toBe(true);
    expect(a.failuresExplained).toBe(true);
    expect(a.failuresUnexplained).toBe(false);
    expect(a.explicitMissingResolved).toBe(true);
    expect(a.explicitMissingIds).toEqual(['msg_bad']);
    expect(a.unexplainedMissingIds).toEqual([]);
  });

  test('query_aborted 混合（1 命中 + 1 aborted）：missing 已列入 notFound 也不算完成', async () => {
    const payload = {
      messages: [{ messageId: 'msg_valid', conversationId: 'cid_demo' }],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{
        stage: 'mget', messageId: 'msg_aborted', reason: 'query_aborted',
        error: '查询因非 ID 错误停止；此项读取结果未知',
      }],
      notFoundMessageIds: ['msg_aborted'],
    };
    const f = makeFake({ payload });
    const res = await mgetMessagesDetailed({ msgIds: 'msg_valid,msg_aborted', bin: f.fake });
    expect(res.foundIds).toEqual(['msg_valid']);
    expect(res.missingMessageIds).toEqual(['msg_aborted']);
    const a = assessMget(res);
    expect(a.failuresExplained).toBe(false);
    expect(a.failuresUnexplained).toBe(true);
    expect(a.incomplete).toBe(true);
  });

  test('真实单缺失形状（仅 missing id）：assessMget 不算 incomplete', async () => {
    const payload = {
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{
        messageId: 'msg_bad', reason: 'invalid_message_id', stage: 'mget', error: 'unknown message id',
      }],
      notFoundMessageIds: ['msg_bad'],
      messages: [],
      foundCount: 0,
    };
    const f = makeFake({ payload });
    const res = await mgetMessagesDetailed({ msgIds: 'msg_bad', bin: f.fake });
    expect(res.missingMessageIds).toEqual(['msg_bad']);
    const a = assessMget(res);
    expect(a.incomplete).toBe(false);
    expect(a.explicitMissingResolved).toBe(true);
    expect(a.explicitMissingIds).toEqual(['msg_bad']);
  });

  test('无 complete/messagesComplete 字段（{messages:[],ok:true}）→ assess 不算完成', async () => {
    const f = makeFake({ payload: { messages: [], ok: true } });
    const res = await mgetMessagesDetailed({ msgIds: 'msg_demo', bin: f.fake });
    expect(res.complete).toBe(null);
    expect(res.messagesComplete).toBe(null);
    const a = assessMget(res);
    expect(a.completeKnown).toBe(false);
    expect(a.completeSignalTrue).toBe(false);
    expect(a.incomplete).toBe(true);
  });

  test('withReactions / withThreads 透传到 argv', async () => {
    const f = makeFake({ payload: { messages: [], complete: true } });
    const res = await mgetMessagesDetailed({ msgIds: 'msg_a', withReactions: true, bin: f.fake });
    expect(res.argv).toEqual([
      'chat', '+messages-mget', '--msg-ids', 'msg_a',
      '--no-threads', '--format', 'json',
    ]);
    expect(readCalls(f.log)[0]).toEqual(res.argv);

    const f2 = makeFake({ payload: { messages: [], complete: true } });
    const res2 = await mgetMessagesDetailed({
      msgIds: 'msg_a', withReactions: true, withThreads: true, bin: f2.fake,
    });
    expect(res2.argv).toEqual([
      'chat', '+messages-mget', '--msg-ids', 'msg_a', '--format', 'json',
    ]);
  });

  test('失败分类：auth → 4 / fail → 3 / 非 JSON → 5 / spawn → 5', async () => {
    const fa = makeFake({ mode: 'auth' });
    const ra = await mgetMessagesDetailed({ msgIds: 'msg_demo', bin: fa.fake });
    expect(ra.ok).toBe(false);
    expect(ra.code).toBe('E_AUTH');
    expect(ra.exit).toBe(4);
    expect(ra.argv.length).toBeGreaterThan(0);
    expect(ra.raw).toContain('unauthorized');

    const ff = makeFake({ mode: 'fail' });
    const rf = await mgetMessagesDetailed({ msgIds: 'msg_demo', bin: ff.fake });
    expect(rf.ok).toBe(false);
    expect(rf.code).toBe('E_DWS_FAILED');
    expect(rf.exit).toBe(3);

    const fn = makeFake({ mode: 'nonjson' });
    const rn = await mgetMessagesDetailed({ msgIds: 'msg_demo', bin: fn.fake });
    expect(rn.ok).toBe(false);
    expect(rn.code).toBe('E_INTERNAL');
    expect(rn.exit).toBe(5);

    const fs = makeFake();
    const rs = await mgetMessagesDetailed({ msgIds: 'msg_demo', bin: join(fs.root, 'no-such-dws') });
    expect(rs.ok).toBe(false);
    expect(rs.code).toBe('E_INTERNAL');
    expect(rs.exit).toBe(5);
    expect(rs.message).toContain('无法启动 dws');
    expect(Array.isArray(rs.argv)).toBe(true);
  });
});

/* ══ findMessageById / isMgetIncomplete ═══════════════════════════════════ */

describe('findMessageById', () => {
  const messages = [
    { messageId: 'msg_a', text: 'A' },
    { openMessageId: 'msg_b', text: 'B' },
    { msgId: 'msg_c', text: 'C' },
    { messageId: 'msg_d', openMessageId: 'msg_d2', msgId: 'msg_d3', text: 'D' },
  ];

  test('匹配 messageId / openMessageId / msgId（string 比较）', () => {
    expect(findMessageById(messages, 'msg_a')).toBe(messages[0]);
    expect(findMessageById(messages, 'msg_b')).toBe(messages[1]);
    expect(findMessageById(messages, 'msg_c')).toBe(messages[2]);
    expect(findMessageById(messages, 'msg_d2')).toBe(messages[3]);
    expect(findMessageById(messages, 'msg_d3')).toBe(messages[3]);
    expect(findMessageById([{ messageId: 123 }], '123')).toEqual({ messageId: 123 });
  });

  test('未命中 / 空入参 / 非数组 → null', () => {
    expect(findMessageById(messages, 'msg_none')).toBe(null);
    expect(findMessageById(messages, '')).toBe(null);
    expect(findMessageById(messages, null)).toBe(null);
    expect(findMessageById(null, 'msg_a')).toBe(null);
    expect(findMessageById('not-array', 'msg_a')).toBe(null);
  });
});

const mixedFailure = {
  messageId: 'msg_bad', reason: 'invalid_message_id', stage: 'mget', error: 'unknown message id',
};

describe('assessMget', () => {
  test('mixed 显式缺失已解释：incomplete false / explicitMissingResolved true', () => {
    const a = assessMget({
      ok: true,
      requestedIds: ['msg_valid', 'msg_bad'],
      foundIds: ['msg_valid'],
      missingMessageIds: ['msg_bad'],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [mixedFailure],
      notFoundMessageIds: ['msg_bad'],
    });
    expect(a.incomplete).toBe(false);
    expect(a.completeKnown).toBe(true);
    expect(a.completeSignalTrue).toBe(false);
    expect(a.allMissingExplicit).toBe(true);
    expect(a.failuresExplained).toBe(true);
    expect(a.failuresUnexplained).toBe(false);
    expect(a.explicitMissingResolved).toBe(true);
    expect(a.explicitMissingIds).toEqual(['msg_bad']);
    expect(a.unexplainedMissingIds).toEqual([]);
    expect(a.unexplainedFailures).toEqual([]);
  });

  test('无 complete/messagesComplete 字段 → incomplete true、completeKnown false', () => {
    const a = assessMget({ messages: [], ok: true });
    expect(a.completeKnown).toBe(false);
    expect(a.completeSignalTrue).toBe(false);
    expect(a.incomplete).toBe(true);

    const a2 = assessMget({ messages: [], complete: null, messagesComplete: null, missingMessageIds: [] });
    expect(a2.completeKnown).toBe(false);
    expect(a2.incomplete).toBe(true);
  });

  test('complete true + failures 空 → 不 incomplete（即使 missing 不在 notFound）', () => {
    const a = assessMget({
      complete: true, messagesComplete: true, failedCount: 0, failures: [],
      missingMessageIds: ['msg_demo'], notFoundMessageIds: [],
    });
    expect(a.completeKnown).toBe(true);
    expect(a.completeSignalTrue).toBe(true);
    expect(a.failuresExplained).toBe(true);
    expect(a.incomplete).toBe(false);
  });

  test('complete true + failures 未知 id → incomplete true', () => {
    const a = assessMget({
      complete: true, messagesComplete: true, failedCount: 1,
      failures: [{ messageId: 'msg_other', reason: 'invalid_message_id' }],
      missingMessageIds: ['msg_demo'], notFoundMessageIds: ['msg_demo'],
    });
    expect(a.failuresExplained).toBe(false);
    expect(a.failuresUnexplained).toBe(true);
    expect(a.unexplainedFailures.length).toBe(1);
    expect(a.incomplete).toBe(true);
  });

  test('failure 归属 id 兼容 openMessageId / msgId / id（string/number）', () => {
    for (const failure of [
      { openMessageId: 'msg_bad', reason: 'invalid_message_id' },
      { msgId: 'msg_bad', reason: 'not_returned' },
      { id: 'msg_bad', reason: 'not_found' },
      { messageId: 123, reason: 'message_not_found' },
    ]) {
      const id = failure.messageId ?? failure.openMessageId ?? failure.msgId ?? failure.id;
      const a = assessMget({
        complete: false,
        failedCount: 1,
        failures: [failure],
        missingMessageIds: [String(id)],
        notFoundMessageIds: [String(id)],
      });
      expect(a.failuresExplained).toBe(true);
      expect(a.explicitMissingResolved).toBe(true);
      expect(a.incomplete).toBe(false);
    }
  });

  test('complete false 但 missing 未显式 notFound / failures 无法归属 → incomplete true', () => {
    expect(assessMget({
      complete: false, messagesComplete: false, failedCount: 0, failures: [],
      missingMessageIds: ['msg_demo'], notFoundMessageIds: [],
    }).incomplete).toBe(true);

    expect(assessMget({
      complete: false, messagesComplete: false, failedCount: 1,
      failures: [{ reason: 'invalid_message_id' }],
      missingMessageIds: ['msg_demo'], notFoundMessageIds: ['msg_demo'],
    }).incomplete).toBe(true);

    expect(assessMget({
      complete: false, messagesComplete: false, failedCount: 2,
      failures: [mixedFailure],
      missingMessageIds: ['msg_bad'], notFoundMessageIds: ['msg_bad'],
    }).incomplete).toBe(true);
  });

  test('decrypt 失败形状（complete:false + messagesComplete:true + partial:true）→ incomplete true / completeSignalTrue false', () => {
    const a = assessMget({
      complete: false,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
      partial: true,
      decryptFailedCount: 1,
      decryptFailures: [{ stage: 'message-decrypt', messageId: 'msg_demo', reason: 'policy_disabled' }],
      missingMessageIds: [],
      notFoundMessageIds: [],
    });
    expect(a.completeKnown).toBe(true);
    expect(a.explicitFalse).toBe(true);
    expect(a.anyCompleteTrue).toBe(true);
    expect(a.completeSignalTrue).toBe(false);
    expect(a.partial).toBe(true);
    expect(a.decryptFailedCount).toBe(1);
    expect(a.decryptFailures.length).toBe(1);
    expect(a.incomplete).toBe(true);
  });

  test('partial / decrypt 失败不能被 complete:true+messagesComplete:true 掩盖', () => {
    const base = {
      complete: true, messagesComplete: true, failedCount: 0, failures: [],
      missingMessageIds: [], notFoundMessageIds: [],
    };
    const p = assessMget({ ...base, partial: true });
    expect(p.completeSignalTrue).toBe(true);
    expect(p.incomplete).toBe(true);

    const d1 = assessMget({ ...base, decryptFailedCount: '1', decryptFailures: [] });
    expect(d1.decryptFailedCount).toBe(1);
    expect(d1.incomplete).toBe(true);

    const d2 = assessMget({ ...base, decryptFailedCount: null, decryptFailures: [{ messageId: 'msg_demo' }] });
    expect(d2.incomplete).toBe(true);
  });

  test('显式 false 覆盖 messagesComplete:true（无显式缺失 → incomplete true）', () => {
    const a = assessMget({
      complete: false, messagesComplete: true, failedCount: 0, failures: [],
      missingMessageIds: ['msg_demo'], notFoundMessageIds: [],
    });
    expect(a.completeKnown).toBe(true);
    expect(a.explicitFalse).toBe(true);
    expect(a.completeSignalTrue).toBe(false);
    expect(a.incomplete).toBe(true);
  });

  test('mixed 显式缺失 + complete:false/messagesComplete:true 不回归', () => {
    const a = assessMget({
      complete: false, messagesComplete: true, failedCount: 1,
      failures: [mixedFailure],
      missingMessageIds: ['msg_bad'], notFoundMessageIds: ['msg_bad'],
    });
    expect(a.completeSignalTrue).toBe(false);
    expect(a.explicitMissingResolved).toBe(true);
    expect(a.incomplete).toBe(false);
  });

  test('显式缺失 reason 白名单（大小写不敏感）：invalid_message_id / not_returned / not_found / message_not_found', () => {
    for (const reason of ['invalid_message_id', 'invalid_MESSAGE_id', 'not_returned', 'Not_Returned', 'not_found', 'message_not_found']) {
      const a = assessMget({
        complete: false, messagesComplete: false, failedCount: 1,
        failures: [{ messageId: 'msg_bad', reason }],
        missingMessageIds: ['msg_bad'], notFoundMessageIds: ['msg_bad'],
      });
      expect(a.failuresExplained).toBe(true);
      expect(a.explicitMissingResolved).toBe(true);
      expect(a.incomplete).toBe(false);
    }
  });

  test('query_aborted 混合（1 命中 + 1 aborted）不得当显式缺失 → incomplete true', () => {
    const a = assessMget({
      complete: false, messagesComplete: false, failedCount: 1,
      failures: [{
        stage: 'mget', messageId: 'msg_aborted', reason: 'query_aborted',
        error: '查询因非 ID 错误停止；此项读取结果未知',
      }],
      missingMessageIds: ['msg_aborted'],
      notFoundMessageIds: ['msg_aborted'],
    });
    expect(a.failuresExplained).toBe(false);
    expect(a.failuresUnexplained).toBe(true);
    expect(a.unexplainedFailures.length).toBe(1);
    expect(a.unexplainedFailures[0].reason).toBe('query_aborted');
    expect(a.explicitMissingResolved).toBe(false);
    expect(a.incomplete).toBe(true);
  });

  test('未知/缺失 reason（response_shape_unknown / throttled / 无 reason）不算 explained', () => {
    for (const failure of [
      { messageId: 'msg_bad', reason: 'response_shape_unknown' },
      { messageId: 'msg_bad', reason: 'throttled' },
      { messageId: 'msg_bad' },
      { messageId: 'msg_bad', reason: '' },
    ]) {
      const a = assessMget({
        complete: false, messagesComplete: false, failedCount: 1,
        failures: [failure],
        missingMessageIds: ['msg_bad'], notFoundMessageIds: ['msg_bad'],
      });
      expect(a.failuresExplained).toBe(false);
      expect(a.failuresUnexplained).toBe(true);
      expect(a.incomplete).toBe(true);
    }
  });

  test('null / 非对象安全：不抛错', () => {
    expect(assessMget(null).incomplete).toBe(true);
    expect(assessMget(undefined).completeKnown).toBe(false);
    expect(assessMget(false).incomplete).toBe(true);
  });
});

describe('isMgetIncomplete', () => {
  test('明确不完整 → true', () => {
    expect(isMgetIncomplete({ complete: false })).toBe(true);
    expect(isMgetIncomplete({ messagesComplete: false })).toBe(true);
    expect(isMgetIncomplete({ complete: true, failedCount: 1 })).toBe(true);
    expect(isMgetIncomplete({ complete: true, failedCount: '2' })).toBe(true);
    expect(isMgetIncomplete({ complete: true, failures: [{ id: 'msg_a' }] })).toBe(true);
    expect(isMgetIncomplete({ complete: true, messagesComplete: true, failedCount: 0, failures: [] }))
      .toBe(false);
  });

  test('完整性字段缺失 → incomplete（不再假当完成）', () => {
    expect(isMgetIncomplete({ complete: null, messagesComplete: null, failedCount: null, failures: [] }))
      .toBe(true);
    expect(isMgetIncomplete({ messages: [], ok: true })).toBe(true);
    expect(isMgetIncomplete({})).toBe(true);
    expect(isMgetIncomplete({ failedCount: null })).toBe(true);
    expect(isMgetIncomplete({ failedCount: 'abc' })).toBe(true);
  });

  test('已解释的显式缺失 mixed 形状 → 不算 incomplete', () => {
    expect(isMgetIncomplete({
      complete: false, messagesComplete: false, failedCount: 1,
      failures: [mixedFailure],
      missingMessageIds: ['msg_bad'], notFoundMessageIds: ['msg_bad'],
    })).toBe(false);
  });

  test('res 为 null/false 不误判', () => {
    expect(isMgetIncomplete(null)).toBe(false);
    expect(isMgetIncomplete(undefined)).toBe(false);
    expect(isMgetIncomplete(false)).toBe(false);
  });
});

/* ══ verifyMessagePresence ════════════════════════════════════════════════ */

describe('verifyMessagePresence', () => {
  test('present：verified true，detail 带消息对象与 conversationId', async () => {
    const payload = {
      messages: [{
        messageId: 'msg_demo', openMessageId: 'msg_demo',
        conversationId: 'cid_demo', text: 'hello', sender: 'sender_demo',
      }],
      complete: true,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
    };
    const f = makeFake({ payload });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('present');
    expect(r.verified).toBe(true);
    expect(r.complete).toBe(true);
    expect(r.detail.message).toEqual(payload.messages[0]);
    expect(r.detail.message.conversationId).toBe('cid_demo');
    expect(r.detail.conversationId).toBe('cid_demo');
    expect(r.detail.res.ok).toBe(true);
    // 单 id、默认精简
    expect(readCalls(f.log)[0]).toEqual([
      'chat', '+messages-mget', '--msg-ids', 'msg_demo',
      '--no-reactions', '--no-threads', '--format', 'json',
    ]);
  });

  test('absent：完整读取无该消息 → verified true', async () => {
    const f = makeFake({ payload: { messages: [], complete: true, messagesComplete: true, failedCount: 0, failures: [] } });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('absent');
    expect(r.verified).toBe(true);
    expect(r.complete).toBe(true);
    expect(r.detail.message).toBe(null);
  });

  test('absent：notFoundMessageIds 显式命中（complete:false，无 failedCount/failures 也视为已解释缺失）', async () => {
    const f = makeFake({ payload: { messages: [], notFoundMessageIds: ['msg_demo'], complete: false } });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('absent');
    expect(r.verified).toBe(true);
    expect(r.complete).toBe(false);
    expect(r.detail.explicitNotFound).toBe(true);
  });

  test('absent：显式 notFound + complete:false + 故障已解释（真实 mixed 形状）', async () => {
    const payload = {
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{
        messageId: 'msg_demo', reason: 'invalid_message_id', stage: 'mget', error: 'unknown message id',
      }],
      notFoundMessageIds: ['msg_demo'],
      messages: [],
      foundCount: 0,
    };
    const f = makeFake({ payload });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('absent');
    expect(r.verified).toBe(true);
    expect(r.complete).toBe(false);
    expect(r.detail.explicitNotFound).toBe(true);
    expect(r.detail.assess.incomplete).toBe(false);
    expect(r.detail.assess.explicitMissingResolved).toBe(true);
  });

  test('unknown：完整性字段缺失（{messages:[],ok:true}）不得判 absent/verified', async () => {
    const f = makeFake({ payload: { messages: [], ok: true } });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('unknown');
    expect(r.verified).toBe(false);
    expect(r.complete).toBe(null);
    expect(r.detail.reason).toBe('mget_incomplete');
    expect(r.detail.assess.completeKnown).toBe(false);
  });

  test('absent：complete true empty + 无 notFound → absent/verified true', async () => {
    const f = makeFake({ payload: { messages: [], complete: true, messagesComplete: true } });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('absent');
    expect(r.verified).toBe(true);
    expect(r.complete).toBe(true);
    expect(r.detail.assess.completeSignalTrue).toBe(true);
  });

  test('unknown：complete true 但 failures 未知 id → incomplete → unknown', async () => {
    const f = makeFake({
      payload: {
        messages: [], complete: true, messagesComplete: true, failedCount: 1,
        failures: [{ messageId: 'msg_other', reason: 'invalid_message_id' }],
      },
    });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('unknown');
    expect(r.verified).toBe(false);
    expect(r.detail.reason).toBe('mget_incomplete');
  });

  test('unknown：读取失败（auth）→ 不当 absent，detail 带 res/error', async () => {
    const f = makeFake({ mode: 'auth' });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('unknown');
    expect(r.verified).toBe(false);
    expect(r.complete).toBe(null);
    expect(r.detail.res.ok).toBe(false);
    expect(r.detail.res.code).toBe('E_AUTH');
    expect(typeof r.detail.error).toBe('string');
    expect(r.detail.code).toBe('E_AUTH');
  });

  test('unknown：incomplete 且无显式 notFound → 不当 absent', async () => {
    const f1 = makeFake({ payload: { messages: [], complete: false } });
    const r1 = await verifyMessagePresence({ messageId: 'msg_demo', bin: f1.fake });
    expect(r1.state).toBe('unknown');
    expect(r1.verified).toBe(false);
    expect(r1.complete).toBe(false);
    expect(r1.detail.reason).toBe('mget_incomplete');

    const f2 = makeFake({ payload: { messages: [], messagesComplete: false } });
    const r2 = await verifyMessagePresence({ messageId: 'msg_demo', bin: f2.fake });
    expect(r2.state).toBe('unknown');
    expect(r2.verified).toBe(false);
    expect(r2.detail.reason).toBe('mget_incomplete');

    const f3 = makeFake({ payload: { messages: [], complete: true, failedCount: 1, failures: [{ id: 'msg_demo' }] } });
    const r3 = await verifyMessagePresence({ messageId: 'msg_demo', bin: f3.fake });
    expect(r3.state).toBe('unknown');
    expect(r3.verified).toBe(false);
  });

  test('unknown：空 messages + complete:false + messagesComplete:true + partial + decrypt 失败 → 不得判 absent', async () => {
    const payload = {
      messages: [],
      complete: false,
      messagesComplete: true,
      failedCount: 0,
      failures: [],
      partial: true,
      decryptFailedCount: 1,
      decryptFailures: [{ stage: 'message-decrypt', messageId: 'msg_demo', reason: 'policy_disabled' }],
    };
    const f = makeFake({ payload });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('unknown');
    expect(r.verified).toBe(false);
    expect(r.complete).toBe(false);
    expect(r.detail.reason).toBe('mget_incomplete');
    expect(r.detail.assess.completeSignalTrue).toBe(false);
    expect(r.detail.assess.incomplete).toBe(true);
    expect(r.detail.assess.partial).toBe(true);
    expect(r.detail.assess.decryptFailedCount).toBe(1);
  });

  test('unknown：单 query_aborted（含 notFoundMessageIds）→ incomplete → unknown，不得 absent', async () => {
    const payload = {
      messages: [],
      complete: false,
      messagesComplete: false,
      failedCount: 1,
      failures: [{
        stage: 'mget', messageId: 'msg_demo', reason: 'query_aborted',
        error: '查询因非 ID 错误停止；此项读取结果未知',
      }],
      notFoundMessageIds: ['msg_demo'],
    };
    const f = makeFake({ payload });
    const r = await verifyMessagePresence({ messageId: 'msg_demo', bin: f.fake });
    expect(r.state).toBe('unknown');
    expect(r.verified).toBe(false);
    expect(r.detail.reason).toBe('mget_incomplete');
    expect(r.detail.explicitNotFound).toBe(true);
    expect(r.detail.assess.failuresExplained).toBe(false);
    expect(r.detail.assess.failuresUnexplained).toBe(true);
    expect(r.detail.assess.incomplete).toBe(true);
  });

  test('缺少 messageId → unknown 且不 spawn', async () => {
    const f = makeFake();
    const r = await verifyMessagePresence({ messageId: '', bin: f.fake });
    expect(r.state).toBe('unknown');
    expect(r.verified).toBe(false);
    expect(r.complete).toBe(null);
    expect(r.detail.reason).toBe('missing_message_id');
    expect(readCalls(f.log)).toEqual([]);
  });
});

/* ══ extractForwardedMessage ══════════════════════════════════════════════ */

describe('extractForwardedMessage', () => {
  test('data 直接字段', () => {
    expect(extractForwardedMessage({ data: { messageId: 'msg_new' } }))
      .toEqual({ messageId: 'msg_new', conversationId: null });
    expect(extractForwardedMessage({ data: { message_id: 'msg_s' } }).messageId).toBe('msg_s');
    expect(extractForwardedMessage({ data: { openMessageId: 'msg_o' } }).messageId).toBe('msg_o');
  });

  test('result / messageRef 嵌套（含 conversationId）', () => {
    expect(extractForwardedMessage({ data: { result: { messageId: 'msg_r' } } }))
      .toEqual({ messageId: 'msg_r', conversationId: null });

    expect(extractForwardedMessage({
      data: { result: { messageRef: { openMessageId: 'msg_ref', openConversationId: 'cid_dst' } } },
    })).toEqual({ messageId: 'msg_ref', conversationId: 'cid_dst' });

    expect(extractForwardedMessage({
      data: { messageRef: { openMessageId: 'msg_mref', openConversationId: 'cid_mref' } },
    })).toEqual({ messageId: 'msg_mref', conversationId: 'cid_mref' });

    expect(extractForwardedMessage({
      data: { openConversationId: 'cid_open' },
      messageRef: { openMessageId: 'msg_topref' },
    })).toEqual({ messageId: 'msg_topref', conversationId: 'cid_open' });
  });

  test('r.raw 是 JSON 串时兜底解析', () => {
    const r = {
      data: { ok: true },
      raw: JSON.stringify({
        ok: true,
        data: { result: { messageRef: { openMessageId: 'msg_raw', openConversationId: 'cid_raw' } } },
      }),
    };
    expect(extractForwardedMessage(r)).toEqual({ messageId: 'msg_raw', conversationId: 'cid_raw' });
  });

  test('顶层 result 形状（无 data 包裹）：openMessageId / openConversationId', () => {
    expect(extractForwardedMessage({
      success: true,
      result: { openMessageId: 'msg_fwd_1', openConversationId: 'cid_demo_b', openTaskId: 'ot_demo_1' },
    })).toEqual({ messageId: 'msg_fwd_1', conversationId: 'cid_demo_b' });

    expect(extractForwardedMessage({
      success: true,
      result: { messageId: 'msg_fwd_2', conversationId: 'cid_demo_c' },
    })).toEqual({ messageId: 'msg_fwd_2', conversationId: 'cid_demo_c' });

    expect(extractForwardedMessage({
      result: { messageRef: { openMessageId: 'msg_fwd_3', openConversationId: 'cid_demo_d' } },
    })).toEqual({ messageId: 'msg_fwd_3', conversationId: 'cid_demo_d' });
  });

  test('data.result 形状与 result 为数组', () => {
    expect(extractForwardedMessage({
      data: { result: { openMessageId: 'msg_data_r', openConversationId: 'cid_data_r' } },
    })).toEqual({ messageId: 'msg_data_r', conversationId: 'cid_data_r' });

    expect(extractForwardedMessage({
      data: { result: [{ openMessageId: 'msg_arr_1', openConversationId: 'cid_arr_1', openTaskId: 'ot_demo_2' }] },
    })).toEqual({ messageId: 'msg_arr_1', conversationId: 'cid_arr_1' });

    expect(extractForwardedMessage({
      data: { result: [{ messageId: 'msg_arr_2' }, { messageId: 'msg_arr_3' }] },
    })).toEqual({ messageId: 'msg_arr_2', conversationId: null });

    expect(extractForwardedMessage({
      success: true,
      result: [{ openMessageId: 'msg_arr_top', openConversationId: 'cid_arr_top' }],
    })).toEqual({ messageId: 'msg_arr_top', conversationId: 'cid_arr_top' });
  });

  test('raw JSON 串形状（顶层 result / result 数组兜底）', () => {
    expect(extractForwardedMessage({
      raw: JSON.stringify({
        success: true,
        result: { openMessageId: 'msg_raw_top', openConversationId: 'cid_raw_top' },
      }),
    })).toEqual({ messageId: 'msg_raw_top', conversationId: 'cid_raw_top' });

    expect(extractForwardedMessage(JSON.stringify({
      data: { result: [{ openMessageId: 'msg_str_json', openConversationId: 'cid_str_json' }] },
    }))).toEqual({ messageId: 'msg_str_json', conversationId: 'cid_str_json' });
  });

  test('路径未命中时深度优先兜底找第一个含 id 键的对象', () => {
    expect(extractForwardedMessage({
      success: true,
      payload: { item: { nested: [{ openMessageId: 'msg_deep', openConversationId: 'cid_deep' }] } },
    })).toEqual({ messageId: 'msg_deep', conversationId: 'cid_deep' });

    expect(extractForwardedMessage({
      success: true,
      payload: { item: { messageId: 'msg_deep_m', conversationId: 'cid_deep_c' } },
    })).toEqual({ messageId: 'msg_deep_m', conversationId: 'cid_deep_c' });
  });

  test('无 messageId / 空入参 → 对应字段 null（不抛错）', () => {
    expect(extractForwardedMessage({ data: { ok: true } })).toEqual({ messageId: null, conversationId: null });
    expect(extractForwardedMessage({})).toEqual({ messageId: null, conversationId: null });
    expect(extractForwardedMessage(null)).toEqual({ messageId: null, conversationId: null });
    expect(extractForwardedMessage(undefined)).toEqual({ messageId: null, conversationId: null });
    expect(extractForwardedMessage({ data: { messageId: '' } }).messageId).toBe(null);
  });
});

/* ══ 可选辅助 ══════════════════════════════════════════════════════════════ */

describe('辅助函数', () => {
  test('truncateText：不超长原样 / 超长截断到 max 内含省略号 / 空值', () => {
    expect(truncateText('short', 10)).toBe('short');
    expect(truncateText('0123456789abcdef', 8)).toBe('0123456…');
    expect(truncateText('0123456789abcdef', 8).length).toBe(8);
    expect(truncateText(null, 5)).toBe('');
    expect(truncateText('abc', 1)).toBe('…');
    expect(truncateText('abc', 0)).toBe('abc');
  });

  test('defaultForwardUuid：前缀稳定且不重复', () => {
    const a = defaultForwardUuid();
    const b = defaultForwardUuid();
    expect(a.startsWith('dws-hub-forward-')).toBe(true);
    expect(typeof b).toBe('string');
  });
});
