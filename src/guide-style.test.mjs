import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BUILTIN_STYLE,
  personalStylePath,
  readPersonalStyle,
  renderStyleGuide,
} from './guide-style.mjs';

const envWith = (dir, extra = {}) => ({ DWS_HUB_HOME: dir, ...extra });

test('通用案例覆盖常见场景，且带反例', () => {
  for (const must of ['状态回执', '发布完成', '请人 review', '对外回执', '技术回答', '拆单 / 分工']) {
    assert.ok(BUILTIN_STYLE.includes(must), `缺少场景：${must}`);
  }
  assert.match(BUILTIN_STYLE, /两个反例/);
  assert.match(BUILTIN_STYLE, /git\.example\.com/);
});

test('通用案例只使用示例域名与合成单号', () => {
  const hosts = [...BUILTIN_STYLE.matchAll(/https?:\/\/([^\s/]+)/g)].map((m) => m[1]);
  assert.ok(hosts.length > 0, '案例里应至少有一个链接');
  assert.deepEqual([...new Set(hosts)], ['git.example.com']);
  assert.ok(!/\bcid[A-Za-z0-9+/=_-]{20,}/.test(BUILTIN_STYLE));
});

test('个人风格文件缺失时只输出通用案例，不报错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dws-hub-style-'));
  const { text, personal } = renderStyleGuide(envWith(dir));
  assert.equal(personal.loaded, false);
  assert.ok(text.includes('案例 1'));
  assert.ok(!text.includes('你的风格'));
});

test('个人层追加在通用案例之后，并声明个人层优先', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dws-hub-style-'));
  writeFileSync(join(dir, 'style.md'), '称呼同事用「你」，不用「您」。\n');
  const { text, personal } = renderStyleGuide(envWith(dir));
  assert.equal(personal.loaded, true);
  assert.ok(text.indexOf('案例 1') < text.indexOf('你的风格'));
  assert.match(text, /个人层优先/);
  assert.ok(text.includes('称呼同事用「你」'));
});

test('DWS_HUB_STYLE 可指向任意文件（用于并入个人规则）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dws-hub-style-'));
  const file = join(dir, 'rules.md');
  writeFileSync(file, '只写结论。\n');
  assert.equal(personalStylePath({ DWS_HUB_STYLE: file }), file);
  assert.equal(readPersonalStyle({ DWS_HUB_STYLE: file }).text, '只写结论。');
});

test('空文件视同未配置', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dws-hub-style-'));
  writeFileSync(join(dir, 'style.md'), '   \n\n');
  assert.equal(renderStyleGuide(envWith(dir)).personal.loaded, false);
});
