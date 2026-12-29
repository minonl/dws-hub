/**
 * P1 CLI 接线冒烟：验证 `cli.mjs` 把 read message / recall / forward / send status 分发到独立模块，
 * 不落到 createHub（零 DB），以及关键 dry-run/预览语义。全部假 ID + 临时 fake dws。
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const CLI = join(import.meta.dir, '..', 'bin', 'dws-hub.mjs');

function run(args, { env = {}, cwd = process.cwd() } = {}) {
  const r = spawnSync('bun', [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, cwd });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function fakeDws({ mget = null, forward = null, recall = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-dws-p1-wiring-'));
  const log = join(dir, 'argv.log');
  const bin = join(dir, 'dws.sh');
  const resp = (x) => JSON.stringify(x ?? { ok: true });
  const script = `#!/bin/bash
echo "$@" >> ${JSON.stringify(log)}
args="$*"
case "$args" in
  *"+messages-mget"*)
    echo '${resp(mget).replaceAll("'", "'\\''")}'
    ;;
  *"+messages-forward"*)
    echo '${resp(forward).replaceAll("'", "'\\''")}'
    ;;
  *"+messages-recall"*)
    echo '${resp(recall).replaceAll("'", "'\\''")}'
    ;;
  *)
    echo '{"ok":true}'
    ;;
esac
exit 0
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { bin, dir, calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
}

describe('P1 CLI wiring', () => {
  test('--help 列出 P1 四个命令', () => {
    const r = run(['--help']);
    expect(r.code).toBe(0);
    for (const k of ['read message', 'dws-hub recall', 'dws-hub forward', 'send status']) {
      expect(r.out).toContain(k);
    }
  });

  test('read message 缺参 → exit2 且 command=read.message（未建 DB）', () => {
    const db = join(mkdtempSync(join(tmpdir(), 'p1-wiring-db-')), 'never.db');
    const r = run(['read', 'message', '--json'], { env: { DWS_HUB_DB: db } });
    expect(r.code).toBe(2);
    const env = JSON.parse(r.out);
    expect(env.ok).toBe(false);
    expect(env.command).toBe('read.message');
    expect(env.code).toBe('E_MISSING_ARG');
    expect(existsSync(db)).toBe(false);
  });

  test('forward --dry-run 零 spawn（--bin 不存在也 exit0，argv 含 --yes）', () => {
    const r = run([
      'forward', '--message-id', 'msg_demo',
      '--from-conversation-id', 'cid_demo_a',
      '--to-conversation-id', 'cid_demo_b',
      '--dry-run', '--json', '--bin', '/nonexistent-dws-p1-wiring',
    ]);
    expect(r.code).toBe(0);
    const env = JSON.parse(r.out);
    expect(env.ok).toBe(true);
    expect(env.command).toBe('forward');
    expect(env.dryRun).toBe(true);
    expect(env.argv).toContain('--yes');
    expect(env.argv).toContain('cid_demo_a');
    expect(env.argv).toContain('cid_demo_b');
  });

  test('send status 缺参 → exit2 且 command=send.status', () => {
    const r = run(['send', 'status', '--json']);
    expect(r.code).toBe(2);
    const env = JSON.parse(r.out);
    expect(env.command).toBe('send.status');
    expect(env.code).toBe('E_MISSING_ARG');
  });

  test('recall 预览：只读 mget、不 spawn recall，dryRun/executed 明确', () => {
    const f = fakeDws({
      mget: { messages: [{ messageId: 'msg_demo', conversationId: 'cid_demo_a', sender: '示例甲', text: '示例正文', createTime: '2026-12-29 10:00:00' }], complete: true, messagesComplete: true },
    });
    const r = run(['recall', '--message-id', 'msg_demo', '--json', '--bin', f.bin]);
    expect(r.code).toBe(0);
    const env = JSON.parse(r.out);
    expect(env.ok).toBe(true);
    expect(env.command).toBe('recall');
    expect(env.dryRun).toBe(true);
    expect(env.executed).toBe(false);
    expect(env.preview.sender).toBe('示例甲');
    const calls = f.calls();
    expect(calls.some((c) => c.includes('+messages-mget'))).toBe(true);
    expect(calls.some((c) => c.includes('+messages-recall'))).toBe(false);
  });

  test('recall --yes 真执行：调用 recall 且成功后读回校验', () => {
    // 第二次 mget（读回验证）返回空 + notFoundMessageIds，模拟已撤回
    const dir2 = mkdtempSync(join(tmpdir(), 'fake-dws-p1-recall-'));
    const log = join(dir2, 'argv.log');
    const bin = join(dir2, 'dws.sh');
    let mgetCount = 0;
    const marker = join(dir2, 'mget.count');
    writeFileSync(marker, '0');
    writeFileSync(bin, `#!/bin/bash
echo "$@" >> ${JSON.stringify(log)}
case "$*" in
  *"+messages-mget"*)
    n=$(cat ${JSON.stringify(marker)})
    n=$((n+1))
    echo "$n" > ${JSON.stringify(marker)}
    if [ "$n" -eq 1 ]; then
      echo '{"messages":[{"messageId":"msg_demo","conversationId":"cid_demo_a","sender":"示例甲","text":"示例正文"}],"complete":true,"messagesComplete":true}'
    else
      echo '{"messages":[],"complete":true,"messagesComplete":true,"notFoundMessageIds":["msg_demo"]}'
    fi
    ;;
  *"+messages-recall"*)
    echo '{"ok":true,"success":true}'
    ;;
  *)
    echo '{"ok":true}'
    ;;
esac
exit 0
`);
    chmodSync(bin, 0o755);
    const r = run(['recall', '--message-id', 'msg_demo', '--conversation-id', 'cid_demo_a', '--yes', '--json', '--bin', bin]);
    expect(r.code).toBe(0);
    const env = JSON.parse(r.out);
    expect(env.ok).toBe(true);
    expect(env.command).toBe('recall');
    expect(env.dryRun).toBe(false);
    expect(env.executed).toBe(true);
    expect(env.verify).toMatchObject({ verified: true, state: 'absent' });
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.some((c) => c.includes('+messages-recall'))).toBe(true);
    expect(calls.filter((c) => c.includes('+messages-mget')).length).toBe(2);
  });
});
