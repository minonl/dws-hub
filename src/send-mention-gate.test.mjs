/**
 * 群消息 @ 人数硬闸（2026-12-04 事故：一条消息 @ 15 人）。
 *
 * 只跑 dry-run（不调用 dws），验证 CLI 在「拼 argv 之前」就拦住：
 *   · ≤3 人：放行
 *   · 4~10 人：E_MENTION_BUDGET，需 --allow-many-at
 *   · >10 人：E_TOO_MANY_MENTIONS，永远拒绝
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'bin', 'dws-hub.mjs');

function run(args) {
  const r = spawnSync('bun', [CLI, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function ids(n) {
  // 合成 openId（短、非 base62 长串），只用于占位符配对与人数统计
  return Array.from({ length: n }, (_, i) => `oidA${String(i).padStart(4, '0')}`);
}

function mentionArgs(n) {
  const list = ids(n);
  const text = `${list.map((id) => `<@${id}>`).join(' ')} 正文`;
  return ['--text', text, '--at', list.join(',')];
}

describe('send group / chat 的 @ 人数硬闸', () => {
  test('3 人以内放行（dry-run）', () => {
    const r = run(['send', 'group', '--group', 'cidTEST', ...mentionArgs(3), '--dry-run', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).manyAtOverride).toBeUndefined();
  });

  test('4 人被拒：E_MENTION_BUDGET', () => {
    const r = run(['send', 'group', '--group', 'cidTEST', ...mentionArgs(4), '--dry-run', '--json']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_MENTION_BUDGET');
  });

  test('4 人 + --allow-many-at：放行并回显 manyAtOverride', () => {
    const r = run(['send', 'group', '--group', 'cidTEST', ...mentionArgs(4), '--allow-many-at', '--dry-run', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).manyAtOverride).toBe(4);
  });

  test('11 人即使带 --allow-many-at 也拒绝：E_TOO_MANY_MENTIONS', () => {
    const r = run(['send', 'group', '--group', 'cidTEST', ...mentionArgs(11), '--allow-many-at', '--dry-run', '--json']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_TOO_MANY_MENTIONS');
  });

  test('send chat 同样生效（5 人 → 预算闸）', () => {
    const r = run(['send', 'chat', '--chat-id', 'cidTEST', ...mentionArgs(5), '--dry-run', '--json']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_MENTION_BUDGET');
  });

  test('--allow-many-at 只对群/会话发送有效，dm 传了报未知参数', () => {
    const r = run(['send', 'dm', '--to', 'u1', '--text', 'x', '--allow-many-at', '--dry-run', '--json']);
    expect(r.code).toBe(2);
    // planDm 会先报互斥/未知参数，二者都算「明确拒绝」
    expect(r.err).toMatch(/E_UNKNOWN_ARG|不支持参数|E_CONFLICT/);
  });
});
