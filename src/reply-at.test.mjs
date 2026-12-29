/**
 * CLI `dws-hub send reply` 引用回复 + 额外 @（--at）与发送后读回校验。
 *
 * 全部用假 dws（--bin）+ 短合成 id，不触网、不出现真实人名/群名/长 ID。
 * 覆盖：
 *   a) 无 --at 回归（argv 无 --at-open-dingtalk-ids）
 *   b) 有 --at（单/多/逗号/重复）→ 去重透传 `--at-open-dingtalk-ids a,b`，正文保持原样
 *   c) 正文 `<@id>` 仍拒（E_MENTION_FORBIDDEN）；手写 @姓名 仍拒
 *   d) 预算：≤3 放行；4 需 --allow-many-at；>10 硬拒
 *   e) direct+--at / as bot+--at → E_CONFLICT；as bot 无 at 旧行为不变
 *   f) 读回：字面量 → exit 1 E_LITERAL_MENTION（保留 messageId）；干净 → verified true；
 *      未定位 → verified false exit 0；幂等命中跳过验证
 *   g) dry-run 不 spawn、信封 ok true 且 argv 正确
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const CLI = join(import.meta.dir, '..', 'bin', 'dws-hub.mjs');

/**
 * 假 dws：记录 argv（JSON 行）；按命令返回固定信封。
 *   · `+messages-reply` → `send`（默认 `{ok:true,messageId:'m-new'}`）
 *   · `list-by-ids`     → `list`（默认空 messages）
 *   · `repeated` 非空   → 以「同幂等键重复」失败信封退出（测试幂等命中）
 */
function fakeBin({ list = null, send = { ok: true, messageId: 'm-new' }, repeated = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dws-hub-reply-at-'));
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const script = join(dir, 'fake.mjs');
  writeFileSync(script, `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
const log = ${JSON.stringify(log)};
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
const repeated = ${JSON.stringify(repeated)};
const list = ${JSON.stringify(list)};
const send = ${JSON.stringify(send)};
if (repeated) {
  const envelope = { ok: false, error: { category: 'api', reason: 'business_error', code: 1, message: "Request is repeated with uuid 'k1'" } };
  process.stderr.write(JSON.stringify(envelope) + '\\n');
  process.exit(1);
}
if (args.includes('+messages-reply')) {
  process.stdout.write(JSON.stringify(send) + '\\n');
} else if (args.includes('list-by-ids')) {
  process.stdout.write(JSON.stringify(list ?? { result: { messages: [] } }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
}
`);
  const bin = join(dir, 'dws');
  writeFileSync(bin, `#!/bin/sh\nexec bun ${script} "$@"\n`, { mode: 0o755 });
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { bin, calls };
}

function run(args, { bin, env = {} } = {}) {
  const full = bin ? [...args, '--bin', bin] : args;
  const r = spawnSync('bun', [CLI, ...full], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

const ids = (n) => Array.from({ length: n }, (_, i) => `oidA${String(i).padStart(4, '0')}`);

describe('send reply 额外 @（--at）', () => {
  test('a) 无 --at 回归：argv 不含 --at-open-dingtalk-ids，真发照常读回', () => {
    const f = fakeBin({ list: { result: { messages: [{ messageId: 'm-new', content: '@原消息作者 已处理' }] } } });
    const r = run(['send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST', '--text', '已处理', '--json'], { bin: f.bin });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(true);
    expect(out.ats).toEqual([]);
    expect(out.verify).toEqual({ verified: true, found: true, hasLiteralMention: false });
    const calls = f.calls();
    const reply = calls.find((c) => c.includes('+messages-reply'));
    expect(reply).toBeTruthy();
    expect(reply.join(' ')).not.toContain('--at-open-dingtalk-ids');
  });

  test('b) 单/多/逗号/重复 --at → 去重透传，正文保持原样（不插 <@id>）', () => {
    const f = fakeBin();
    const text = '请看这个';
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', text, '--at', 'oidA1', '--at', 'oidA2,oidA1', '--dry-run', '--json',
    ], { bin: f.bin });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(true);
    expect(out.ats).toEqual(['oidA1', 'oidA2']);
    const argv = out.raw.argv;
    const j = argv.indexOf('--at-open-dingtalk-ids');
    expect(j).toBeGreaterThan(-1);
    expect(argv[j + 1]).toBe('oidA1,oidA2');
    const i = argv.indexOf('--content');
    expect(argv[i + 1]).toBe(text);
    expect(argv.join(' ')).not.toContain('<@');
    expect(f.calls().length).toBe(0);   // dry-run 不 spawn
  });

  test('b2) 真发：--at-open-dingtalk-ids 出现在 dws argv，正文无占位符', () => {
    const f = fakeBin({ list: { result: { messages: [{ messageId: 'm-new', content: '@原消息作者 @oidA1 请看这个' }] } } });
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '请看这个', '--at', 'oidA1', '--json',
    ], { bin: f.bin });
    expect(r.code).toBe(0);
    const reply = f.calls().find((c) => c.includes('+messages-reply'));
    const j = reply.indexOf('--at-open-dingtalk-ids');
    expect(reply[j + 1]).toBe('oidA1');
    const i = reply.indexOf('--content');
    expect(reply[i + 1]).toBe('请看这个');
  });

  test('c) 正文含 <@id> → E_MENTION_FORBIDDEN；手写 @姓名 → 拒绝', () => {
    const f = fakeBin();
    const r1 = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '<@oidA1> 请看', '--at', 'oidA1', '--dry-run', '--json',
    ], { bin: f.bin });
    expect(r1.code).toBe(2);
    expect(r1.err).toContain('E_MENTION_FORBIDDEN');
    const r2 = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '@示例某人 请看', '--dry-run', '--json',
    ], { bin: f.bin });
    expect(r2.code).toBe(2);
    expect(r2.err).toContain('手写 @姓名');
    expect(f.calls().length).toBe(0);
  });
});

describe('send reply --at 人数预算（只计显式 --at）', () => {
  test('d1) 3 人放行（无 manyAtOverride）', () => {
    const list = ids(3);
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--at', list.join(','), '--dry-run', '--json',
    ], { bin: '/bin/true' });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).manyAtOverride).toBeUndefined();
    expect(JSON.parse(r.out).ats).toEqual(list);
  });

  test('d2) 4 人无 --allow-many-at → exit 2 E_MENTION_BUDGET', () => {
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--at', ids(4).join(','), '--dry-run', '--json',
    ], { bin: '/bin/true' });
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_MENTION_BUDGET');
  });

  test('d3) 4 人 + --allow-many-at → exit 0 且 manyAtOverride:4', () => {
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--at', ids(4).join(','), '--allow-many-at', '--dry-run', '--json',
    ], { bin: '/bin/true' });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).manyAtOverride).toBe(4);
  });

  test('d4) 11 人即使带 --allow-many-at → exit 2 E_TOO_MANY_MENTIONS', () => {
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--at', ids(11).join(','), '--allow-many-at', '--dry-run', '--json',
    ], { bin: '/bin/true' });
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_TOO_MANY_MENTIONS');
  });
});

describe('send reply --at 冲突组合', () => {
  test('e1) --direct + --at → exit 2 E_CONFLICT', () => {
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--direct', '--to', 'oidA1',
      '--text', '正文', '--at', 'oidA2', '--dry-run', '--json',
    ], { bin: '/bin/true' });
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_CONFLICT');
  });

  test('e2) --as bot + --at → exit 2 E_CONFLICT', () => {
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--as', 'bot', '--at', 'oidA1', '--dry-run', '--json',
    ], { bin: '/bin/true' });
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_CONFLICT');
  });

  test('e3) --as bot 无 --at 旧行为不变（dry-run 放行，argv 含 --as bot）', () => {
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--as', 'bot', '--dry-run', '--json',
    ], { bin: '/bin/true' });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.raw.argv.join(' ')).toContain('--as bot');
    expect(out.raw.argv.join(' ')).not.toContain('--at-open-dingtalk-ids');
  });
});

describe('send reply 发送后读回校验（本次 messageId）', () => {
  test('f1) 本次消息含字面量 → exit 1 E_LITERAL_MENTION（保留 messageId）+ 提示用 edit 纠正', () => {
    const f = fakeBin({ list: { result: { messages: [{ messageId: 'm-new', content: '<@oidA1> 正文' }] } } });
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--at', 'oidA1', '--json',
    ], { bin: f.bin });
    expect(r.code).toBe(1);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(false);
    expect(out.code).toBe('E_LITERAL_MENTION');
    expect(out.messageId).toBe('m-new');
    expect(out.verify.found).toBe(true);
    expect(out.verify.hasLiteralMention).toBe(true);
    expect(out.verify.verified).toBe(false);
    expect(out.verify.text).toBe('<@oidA1> 正文');
    expect(r.err).toContain('edit');
    const calls = f.calls();
    const read = calls.find((c) => c.includes('list-by-ids'));
    expect(read).toBeTruthy();
    expect(read[read.indexOf('--msg-ids') + 1]).toBe('m-new');
    expect(calls.some((c) => c.includes('+chat-messages'))).toBe(false);   // 不扫群历史
  });

  test('f2) 本次干净 → exit 0 verified true', () => {
    const f = fakeBin({ list: { result: { messages: [{ messageId: 'm-new', content: '@原消息作者 @oidA1 正文' }] } } });
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--at', 'oidA1', '--json',
    ], { bin: f.bin });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(true);
    expect(out.messageId).toBe('m-new');
    expect(out.verify).toEqual({ verified: true, found: true, hasLiteralMention: false });
  });

  test('f3) 读回未定位 → exit 0 verified false + stderr 警告稍后复核', () => {
    const f = fakeBin({ list: { result: { messages: [] } } });
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--json',
    ], { bin: f.bin });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(true);
    expect(out.verify).toEqual({ verified: false, found: false });
    expect(r.err).toContain('读回未定位到本次消息');
  });

  test('f4) 幂等命中 → 跳过读回验证（verify.skipped=idempotent），exit 0', () => {
    const f = fakeBin({ repeated: true });
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--uuid', 'k1', '--json',
    ], { bin: f.bin });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(true);
    expect(out.idempotentHit).toBe(true);
    expect(out.verify).toEqual({ skipped: 'idempotent' });
    const calls = f.calls();
    expect(calls.length).toBe(1);
    expect(calls[0].includes('+messages-reply')).toBe(true);
  });

  test('f5) 回执无 messageId → verify verified false，exit 0，不谎称已验证', () => {
    const f = fakeBin({ send: { ok: true } });
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--json',
    ], { bin: f.bin });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(true);
    expect(out.messageId).toBeNull();
    expect(out.verify).toEqual({ verified: false, found: false });
    expect(r.err).toContain('无法读回校验');
  });

  test('g) dry-run 不 spawn；信封 ok true、dryRun true、无 verify、argv 带 --at-open-dingtalk-ids', () => {
    const f = fakeBin();
    const r = run([
      'send', 'reply', '--ref-msg-id', 'ref1', '--conversation-id', 'cidTEST',
      '--text', '正文', '--at', 'oidA1', '--dry-run', '--json',
    ], { bin: f.bin });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(true);
    expect(out.dryRun).toBe(true);
    expect(out.verify).toBeUndefined();
    expect(out.raw.argv.join(' ')).toContain('--at-open-dingtalk-ids oidA1');
    expect(f.calls().length).toBe(0);
  });
});
