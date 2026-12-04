/**
 * 批量 DING + contact search（2026-12-04 grill 后的 2/4 项）。
 *
 * 全程用假 dws（--bin）+ 临时 DWS_HUB_HOME：
 *   · 批量默认只预览，不 spawn；
 *   · --send 才逐人发送，逐人独立幂等键并写 ding-log；
 *   · contact search 只读，返回候选。
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const CLI = join(import.meta.dir, '..', 'bin', 'dws-hub.mjs');

function fakeDws(stdout) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-dws-batch-'));
  const calls = join(dir, 'calls.log');
  const bin = join(dir, 'dws.sh');
  writeFileSync(bin, `#!/bin/bash\necho "$@" >> ${JSON.stringify(calls)}\ncat <<'EOF'\n${stdout}\nEOF\n`);
  chmodSync(bin, 0o755);
  return { bin, calls };
}

function run(args, env = {}) {
  const r = spawnSync('bun', [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

const ids = ['testOpenIdA00001', 'testOpenIdA00002', 'testOpenIdA00003'];

describe('ding send --to-list', () => {
  test('默认只预览：不 spawn、逐人 argv 含 --yes 与独立 uuid', () => {
    const { bin, calls } = fakeDws('{"ok":true}');
    const r = run(['ding', 'send', '--to-list', ids.slice(0, 2).join(','), '--content', 'hi', '--json', '--bin', bin]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.dryRun).toBe(true);
    expect(out.count).toBe(2);
    expect(out.results[0].argv).toContain('--yes');
    expect(out.results[0].uuid).not.toBe(out.results[1].uuid);
    expect(() => readFileSync(calls, 'utf8')).toThrow(); // 未调用 dws
  });

  test('--send 才真发：逐人调用 + 写 ding-log', () => {
    const { bin, calls } = fakeDws('{"ok":true,"data":{"result":{"openDingId":"fake-id"}}}');
    const home = mkdtempSync(join(tmpdir(), 'dws-hub-batch-'));
    const r = run(
      ['ding', 'send', '--to-list', ids.slice(0, 2).join(','), '--content', 'hi', '--send', '--json', '--bin', bin],
      { DWS_HUB_HOME: home },
    );
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.dryRun).toBe(false);
    expect(out.sent).toBe(2);
    expect(out.results.every((x) => x.ok)).toBe(true);
    const callLog = readFileSync(calls, 'utf8').trim().split('\n');
    expect(callLog.length).toBe(2);
    // 每人的幂等键不同
    expect(callLog[0]).not.toBe(callLog[1]);

    const log = run(['ding-log', '--limit', '10', '--json'], { DWS_HUB_HOME: home });
    expect(log.code).toBe(0);
    expect(JSON.parse(log.out).length).toBe(2);
  });

  test('超过 --max 拒绝', () => {
    const r = run(['ding', 'send', '--to-list', ids.join(','), '--content', 'hi', '--max', '2', '--json', '--bin', '/bin/true']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_DING_BATCH_TOO_MANY');
  });

  test('--to 与 --to-list 互斥', () => {
    const r = run(['ding', 'send', '--to', ids[0], '--to-list', ids[1], '--content', 'hi', '--json', '--bin', '/bin/true']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_CONFLICT');
  });

  test('--send 不能用于单条 --to', () => {
    const r = run(['ding', 'send', '--to', ids[0], '--content', 'hi', '--send', '--json', '--bin', '/bin/true']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_CONFLICT');
  });
});

describe('contact search', () => {
  test('返回候选姓名 / userId / openDingTalkId', () => {
    const { bin } = fakeDws(JSON.stringify({
      ok: true,
      result: [{ name: '张三', userId: 'u1', openDingTalkId: ids[0], title: '工程师', department: '智能客服' }],
    }));
    const r = run(['contact', 'search', '--query', '张三', '--json', '--bin', bin]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.count).toBe(1);
    expect(out.users[0].openDingTalkId).toBe(ids[0]);
    expect(out.users[0].name).toBe('张三');
  });

  test('缺 --query 报参数错误', () => {
    const r = run(['contact', 'search', '--json', '--bin', '/bin/true']);
    expect(r.code).toBe(2);
  });
});
