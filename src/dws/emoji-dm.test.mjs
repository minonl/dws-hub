/**
 * emoji 单聊会话解析（2026-12-01 事故回归）
 *
 * 事故：灰度开通服务把**单聊对端 openDingTalkId** 当 `--conversation-id` 传给
 * `+messages-add-emoji` → dws 业务错误「会话标识解析结果为空」，表达式贴失败。
 * 修法：能力层自动把非 `cid…` 的会话标识解析成 `openConversationId`。
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { addEmoji, looksLikeConversationId, resolveConversation } from './emoji.mjs';

/** 假 dws：记录 argv 到 LOG；+conversation-info 返回单聊会话；否则返回空 result */
const dir = mkdtempSync(join(tmpdir(), 'dws-emoji-fake-'));
const LOG = join(dir, 'argv.log');
const FAKE = join(dir, 'dws');
writeFileSync(
  FAKE,
  `#!/bin/sh
echo "$*" >> "${LOG}"
case "$*" in
  *"+conversation-info"*) printf '%s' '{"success":true,"result":{"conversationInfo":{"openConversationId":"cidDM=","singleChat":true}}}' ;;
  *"+messages-add-emoji"*) printf '%s' '{"success":true,"result":{}}' ;;
  *) printf '%s' '{"success":true,"result":{}}' ;;
esac
`,
);
chmodSync(FAKE, 0o755);

const argvLog = () => readFileSync(LOG, 'utf-8').trim().split('\n').filter(Boolean);
const resetLog = () => writeFileSync(LOG, '');

test('looksLikeConversationId：cid 前缀才是会话 id', () => {
  assert.equal(looksLikeConversationId('cidABC=='), true);
  assert.equal(looksLikeConversationId('uid_demo_0001'), false);
  assert.equal(looksLikeConversationId('OPEN_ID_EXAMPLE'), false);
});

test('resolveConversation：cid 原样返回，不查会话', async () => {
  resetLog();
  const r = await resolveConversation({ conversationId: 'cidABC==', bin: FAKE });
  assert.deepEqual(r, { conversationId: 'cidABC==', resolved: false });
  assert.equal(argvLog().length, 0);
});

test('resolveConversation：单聊对端 id → openConversationId', async () => {
  resetLog();
  const r = await resolveConversation({ conversationId: 'uid_demo_0001', bin: FAKE });
  assert.equal(r.conversationId, 'cidDM=');
  assert.equal(r.resolved, true);
  assert.equal(r.peerOpenId, 'uid_demo_0001');
  assert.match(argvLog()[0], /\+conversation-info --open-dingtalk-id uid_demo_0001/);
});

test('addEmoji（真发）：用解析后的 cid 调 +messages-add-emoji', async () => {
  resetLog();
  const r = await addEmoji({ forceReal: true, conversationId: 'uid_demo_0001', msgId: 'msgX==', emoji: '收到', bin: FAKE });
  assert.equal(r.ok, true);
  assert.equal(r.conversation_id, 'cidDM=');
  const add = argvLog().find((l) => l.includes('+messages-add-emoji'));
  assert.ok(add, '应调用 +messages-add-emoji');
  assert.match(add, /--conversation-id cidDM=/);
  assert.match(add, /--msg-id msgX==/);
  assert.match(add, /--emoji 收到/);
});

test('addEmoji：默认真发（不再看 DWS_HUB_ENABLE），会解析并调用 dws', async () => {
  resetLog();
  const r = await addEmoji({ conversationId: 'OPEN_ID_EXAMPLE', msgId: 'msgX==', emoji: '收到', bin: FAKE });
  assert.equal(r.dry_run, undefined);
  assert.ok(argvLog().some((l) => l.includes('+messages-add-emoji')), '默认真发必须调用 dws');
});

test('addEmoji（dryRun：预览）：不解析、不出网，argv 里保持调用方原值', async () => {
  resetLog();
  const r = await addEmoji({ conversationId: 'uid_demo_0001', msgId: 'msgX==', emoji: '收到', bin: FAKE, dryRun: true });
  assert.equal(r.ok, true);
  assert.equal(r.dry_run, true);
  assert.equal(argvLog().length, 0);
});

test('缺参：返回 E_MISSING_ARG（不 spawn）', async () => {
  resetLog();
  const r = await addEmoji({ conversationId: 'cidX', emoji: '收到', bin: FAKE });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_MISSING_ARG');
  assert.equal(argvLog().length, 0);
});

test('resolveConversation：数字 userId 给出可执行提示（不冒充 openDingTalkId）', async () => {
  resetLog();
  await assert.rejects(
    () => resolveConversation({ conversationId: '100001', bin: FAKE }),
    /数字 userId/,
  );
  assert.equal(argvLog().length, 0, '不应把 userId 透传给 +conversation-info');
});
