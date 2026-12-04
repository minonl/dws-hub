import assert from 'node:assert/strict';
import test from 'node:test';

import { GUIDE_TOPICS, renderGuide } from './guide.mjs';

test('总览包含 DING vs @ 的判据与决策表', () => {
  const text = renderGuide();
  assert.match(text, /DING/);
  assert.match(text, /公开可见/);
  assert.match(text, /3 人以上/);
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
  assert.match(text, /<@openDingTalkId>/);
});

test('未知主题抛 E_UNKNOWN_GUIDE_TOPIC', () => {
  assert.throws(() => renderGuide('nope'), (e) => e.code === 'E_UNKNOWN_GUIDE_TOPIC');
});

test('主题清单稳定', () => {
  assert.deepEqual([...GUIDE_TOPICS], ['ding', 'at', 'send', 'notify']);
});
