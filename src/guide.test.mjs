import assert from 'node:assert/strict';
import test from 'node:test';

import { GUIDE_TOPICS, renderGuide } from './guide.mjs';

test('总览包含 DING vs @ 的判据与决策表', () => {
  const text = renderGuide();
  assert.match(text, /DING/);
  assert.match(text, /公开可见/);
  assert.match(text, /必须确保本人收到/);
  assert.match(text, /dws-hub guide ding \| at \| send \| notify/);
});

test('ding 专题明确「ding ≠ @」', () => {
  const text = renderGuide('ding');
  assert.match(text, /DING（强提醒）/);
  assert.match(text, /不是 @ 人/);
});

test('at 专题限定 ≤3 人并给出占位符要求', () => {
  const text = renderGuide('at');
  assert.match(text, /≤3 人/);
  assert.match(text, /<@openId>/);
});

test('0.6.0：at/send 指引覆盖 reply --at、resolve/read members、资源下载', () => {
  const at = renderGuide('at');
  assert.match(at, /send reply .*--at/);
  assert.match(at, /resolve group --query/);
  assert.match(at, /read members --group/);
  const send = renderGuide('send');
  assert.match(send, /--at <openId>/);
  assert.match(send, /read resource/);
});

test('0.6.0 P1：send 专题覆盖 read message / recall / forward / send status 口径', () => {
  const send = renderGuide('send');
  assert.match(send, /read message/);
  assert.match(send, /recall --message-id/);
  assert.match(send, /--yes 才真撤回/);
  assert.match(send, /forward --message-id/);
  assert.match(send, /send status --open-task-id/);
});

test('未知主题抛 E_UNKNOWN_GUIDE_TOPIC', () => {
  assert.throws(() => renderGuide('nope'), (e) => e.code === 'E_UNKNOWN_GUIDE_TOPIC');
});

test('主题清单稳定', () => {
  assert.deepEqual([...GUIDE_TOPICS], ['ding', 'at', 'send', 'notify', 'style']);
});

// 2026-12-04 grill：guide 文案漂移守卫（此前只断言了一句总览）
test('所有主题都不出现嵌套占位符 <@<', () => {
  for (const topic of [...GUIDE_TOPICS, undefined]) {
    assert.ok(!renderGuide(topic).includes('<@<'), `主题 ${topic ?? 'all'} 出现嵌套占位符 <@<`);
  }
});

test('人数边界不再自相矛盾：不再写「1~3 人」/「≥3 人」', () => {
  const all = [...GUIDE_TOPICS.map((t) => renderGuide(t)), renderGuide()].join('\n');
  assert.ok(!all.includes('1~3 人'), '仍存在「1~3 人」的旧边界表述');
  assert.ok(!all.includes('≥3 人'), '仍存在「≥3 人」的旧边界表述');
});

test('总览给出三种意图的判据，并写明 @ 人数硬闸', () => {
  const text = renderGuide();
  assert.match(text, /必须确保本人收到/);
  assert.match(text, /公开可见/);
  assert.match(text, /可稍后/);
  assert.match(text, /--allow-many-at/);
  assert.match(text, /E_MENTION_BUDGET/);
});
