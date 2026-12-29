/**
 * P0：群/人/群成员只读解析测试（不联网）
 * 用假 dws 脚本按参数子串回预设 JSON，并记录 argv；
 * 所有 fixture 均为合成 ID / 名字（check:generic 通用性门禁）。
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getUsersByIds } from './lookup.mjs';
import {
  checkMembership, matchGroups, normalizeName, projectMember,
  resolveGroup, resolveUser,
} from './resolve.mjs';
import { runReadMembers, runResolve } from './resolve-cli.mjs';
import { conversationInfoByGroup, groupMembers, myGroups, searchGroups } from './query.mjs';

function shQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

/**
 * 假 dws：routes = [{ match: '<argv 子串>', body: object|string, code?: number }]
 * 记录每次调用的 argv 行。
 */
function fakeDwsRouter(routes = [], { defaultBody = null, defaultCode = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-dws-resolve-'));
  const log = join(dir, 'argv.log');
  const bin = join(dir, 'dws.sh');
  const lines = ['#!/bin/bash', `echo "$@" >> ${shQuote(log)}`, 'ARGS="$*"'];
  routes.forEach((route, idx) => {
    const pat = String(route.match);
    lines.push(`${idx === 0 ? 'if' : 'elif'} [[ "$ARGS" == *"${pat}"* ]]; then`);
    const body = typeof route.body === 'string' ? route.body : JSON.stringify(route.body);
    lines.push(`  printf '%s\\n' ${shQuote(body)}`);
    lines.push(`  exit ${route.code ?? 0}`);
  });
  if (routes.length) {
    lines.push('else');
    const db = typeof defaultBody === 'string'
      ? defaultBody
      : JSON.stringify(defaultBody ?? { success: false, error: { category: 'api', message: 'no fake route' } });
    lines.push(`  printf '%s\\n' ${shQuote(db)}`);
    lines.push(`  exit ${defaultCode}`);
    lines.push('fi');
  } else {
    const db = typeof defaultBody === 'string' ? defaultBody : JSON.stringify(defaultBody ?? {});
    lines.push(`printf '%s\\n' ${shQuote(db)}`);
    lines.push(`exit ${defaultCode}`);
  }
  writeFileSync(bin, `${lines.join('\n')}\n`);
  chmodSync(bin, 0o755);
  return {
    bin,
    dir,
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []),
  };
}

function capture(env = process.env) {
  let out = '';
  let err = '';
  const io = {
    stdout: (s) => { out += String(s); },
    stderr: (s) => { err += String(s); },
    env,
  };
  return {
    io,
    stdout: () => out,
    stderr: () => err,
    json: () => JSON.parse(out),
  };
}

const GROUP_ITEM = {
  conversationId: 'cid_demo_g1',
  name: '示例群甲',
  memberCount: 3,
  type: 'group',
};

describe('query P0 原语：myGroups / searchGroups / conversationInfoByGroup / groupMembers', () => {
  test('myGroups：argv + groups + complete/stopReason 保留', async () => {
    const f = fakeDwsRouter([
      {
        match: '+my-groups',
        body: {
          groups: [GROUP_ITEM, { conversationId: 'cid_demo_g2', name: '示例群乙', memberCount: 5, type: 'group' }],
          complete: true,
          hasMore: false,
          nextCursor: null,
          pagesFetched: 1,
          stopReason: 'complete',
        },
      },
    ]);
    const r = await myGroups({ bin: f.bin });
    expect(r.groups).toHaveLength(2);
    expect(r.groups[0].conversationId).toBe('cid_demo_g1');
    expect(r.complete).toBe(true);
    expect(r.stopReason).toBe('complete');
    const call = f.calls()[0];
    expect(call).toContain('+my-groups');
    expect(call).toContain('--page-all');
    expect(call).toContain('--page-limit 50');
    expect(call).toContain('--format json');
  });

  test('myGroups：stopReason=page_limit / hasMore=true → 保守 complete=false', async () => {
    const f1 = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [GROUP_ITEM], complete: true, stopReason: 'page_limit', hasMore: false } },
    ]);
    const r1 = await myGroups({ bin: f1.bin });
    expect(r1.complete).toBe(false);
    expect(r1.stopReason).toBe('page_limit');

    const f2 = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [GROUP_ITEM], complete: true, stopReason: 'complete', hasMore: true } },
    ]);
    const r2 = await myGroups({ bin: f2.bin });
    expect(r2.complete).toBe(false);
  });

  test('searchGroups：argv + chats + complete（partial/failedCount 保守判定）', async () => {
    const f = fakeDwsRouter([
      {
        match: '+chat-search',
        body: {
          chats: [{ openConversationId: 'cid_demo_new', name: '示例新群', title: '示例新群', memberCount: 2, groupType: 'group' }],
          complete: true,
          hasMore: false,
          stopReason: 'complete',
          truncatedByPageLimit: false,
          partial: false,
          failedCount: 0,
          failures: [],
        },
      },
    ]);
    const r = await searchGroups({ query: '示例新群', bin: f.bin });
    expect(r.chats[0].openConversationId).toBe('cid_demo_new');
    expect(r.complete).toBe(true);
    expect(r.stopReason).toBe('complete');
    const call = f.calls()[0];
    expect(call).toContain('+chat-search');
    expect(call).toContain('--query 示例新群');
    expect(call).toContain('--page-all');
    expect(call).toContain('--page-limit 50');

    const f2 = fakeDwsRouter([
      { match: '+chat-search', body: { chats: [], complete: true, partial: true, failedCount: 1, failures: [{ reason: 'x' }] } },
    ]);
    const r2 = await searchGroups({ query: '示例', bin: f2.bin });
    expect(r2.complete).toBe(false);
  });

  test('conversationInfoByGroup：投影 result.conversationInfo', async () => {
    const f = fakeDwsRouter([
      {
        match: '+conversation-info',
        body: {
          success: true,
          result: {
            conversationInfo: {
              openConversationId: 'cid_demo_g1',
              title: '示例群甲',
              name: '示例群甲',
              memberCount: 3,
              singleChat: false,
            },
          },
        },
      },
    ]);
    const info = await conversationInfoByGroup({ group: 'cid_demo_g1', bin: f.bin });
    expect(info).toMatchObject({
      openConversationId: 'cid_demo_g1',
      title: '示例群甲',
      name: '示例群甲',
      memberCount: 3,
      singleChat: false,
    });
    expect(f.calls()[0]).toContain('--group cid_demo_g1');
  });

  test('conversationInfoByGroup：空 conversationInfo → 常规错误（notFound=true）', async () => {
    const f = fakeDwsRouter([
      { match: '+conversation-info', body: { success: true, result: {} } },
    ]);
    await expect(conversationInfoByGroup({ group: 'cid_demo_g1', bin: f.bin }))
      .rejects.toMatchObject({ code: 3, notFound: true });
  });

  test('groupMembers：buckets/users/bots + openDingtalkId 小写键与 camel 兼容', async () => {
    const f = fakeDwsRouter([
      {
        match: '+chat-members-list',
        body: {
          users: [
            { openDingtalkId: 'oidA0001', name: '示例甲', nick: '小甲', memberNick: '甲哥', memberDingtalkId: 'oidA0001' },
            { openDingTalkId: 'oidA0002', name: '示例乙' },
          ],
          bots: [{ openDingtalkId: 'oidB0001', name: '示例机器人' }],
          buckets: { owner: ['oidA0001'], admin: [] },
          complete: true,
          hasMore: false,
          nextCursor: null,
          failures: [],
          failedCount: 0,
          partial: false,
          counts: { users: 2, bots: 1 },
          conversationId: 'cid_demo_g1',
        },
      },
    ]);
    const r = await groupMembers({ conversationId: 'cid_demo_g1', memberTypes: 'user', bin: f.bin });
    expect(r.users).toHaveLength(2);
    expect(r.users[0].openDingtalkId).toBe('oidA0001');
    expect(r.users[1].openDingtalkId).toBe('oidA0002');
    expect(r.bots[0].openDingtalkId).toBe('oidB0001');
    expect(r.buckets).toEqual({ owner: ['oidA0001'], admin: [] });
    expect(r.complete).toBe(true);
    expect(r.hasMore).toBe(false);
    expect(r.failedCount).toBe(0);
    const call = f.calls()[0];
    expect(call).toContain('+chat-members-list');
    expect(call).toContain('--conversation-id cid_demo_g1');
    expect(call).toContain('--member-types user');
    expect(call).toContain('--page-limit 50');
  });

  test('groupMembers：hasMore / partial / failedCount / complete=false 任一 → complete=false', async () => {
    const cases = [
      { complete: true, hasMore: true },
      { complete: true, partial: true },
      { complete: true, failedCount: 1, failures: [{ reason: 'x' }] },
      { complete: false, hasMore: false, partial: false, failedCount: 0, failures: [] },
      { hasMore: false, partial: false, failedCount: 0, failures: [] },
    ];
    for (const extra of cases) {
      const f = fakeDwsRouter([
        { match: '+chat-members-list', body: { users: [{ openDingtalkId: 'oidA0001', name: '示例甲' }], bots: [], ...extra } },
      ]);
      const r = await groupMembers({ conversationId: 'cid_demo_g1', bin: f.bin });
      expect(r.complete).toBe(false);
    }
  });
});

describe('lookup.getUsersByIds', () => {
  test('argv + 真实嵌套 orgEmployeeModel 解包；空 ids 返回 [] 且不调 dws', async () => {
    const f = fakeDwsRouter([
      {
        match: 'contact user get',
        body: {
          success: true,
          result: [
            {
              isAdmin: true,
              orgEmployeeModel: {
                orgUserId: 'u_demo_1',
                orgUserName: '示例甲',
                orgTitle: '示例职位',
                orgMasterDisplayName: '示例主管',
                jobNumber: 'J001',
                depts: [{ deptId: 'd_demo_1', deptName: '示例部门' }],
                labels: ['示例标签'],
                positions: ['示例岗位'],
                orgName: '示例组织',
                orgId: 'org_demo_1',
              },
            },
          ],
        },
      },
    ]);
    const list = await getUsersByIds({ ids: ['u_demo_1', 'u_demo_2'], bin: f.bin });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      isAdmin: true,
      orgUserId: 'u_demo_1',
      orgUserName: '示例甲',
      orgTitle: '示例职位',
      orgMasterDisplayName: '示例主管',
      jobNumber: 'J001',
      labels: ['示例标签'],
      positions: ['示例岗位'],
      orgName: '示例组织',
      orgId: 'org_demo_1',
    });
    expect(list[0].depts[0].deptName).toBe('示例部门');
    expect('orgEmployeeModel' in list[0]).toBe(false);
    const call = f.calls()[0];
    expect(call).toContain('contact user get');
    expect(call).toContain('--ids u_demo_1,u_demo_2');
    expect(call).toContain('--format json');

    const f0 = fakeDwsRouter([]);
    expect(await getUsersByIds({ ids: [], bin: f0.bin })).toEqual([]);
    expect(f0.calls()).toEqual([]);
  });

  test('容错解析：映射对象（嵌套模型）/ 单对象 / 超过 50 ids 拒绝', async () => {
    const fMap = fakeDwsRouter([
      {
        match: 'contact user get',
        body: {
          success: true,
          result: {
            u_demo_1: {
              isAdmin: false,
              orgEmployeeModel: { orgUserId: 'u_demo_1', orgUserName: '示例甲', jobNumber: 'J001' },
            },
          },
        },
      },
    ]);
    const mapList = await getUsersByIds({ ids: ['u_demo_1'], bin: fMap.bin });
    expect(mapList).toHaveLength(1);
    expect(mapList[0].orgUserId).toBe('u_demo_1');
    expect(mapList[0].isAdmin).toBe(false);
    expect(mapList[0].jobNumber).toBe('J001');

    const fOne = fakeDwsRouter([
      { match: 'contact user get', body: { success: true, result: { orgUserId: 'u_demo_2', orgUserName: '示例乙' } } },
    ]);
    const one = await getUsersByIds({ ids: 'u_demo_2', bin: fOne.bin });
    expect(one).toHaveLength(1);
    expect(one[0].orgUserName).toBe('示例乙');

    const tooMany = Array.from({ length: 51 }, (_, i) => `u_demo_${i}`);
    await expect(getUsersByIds({ ids: tooMany, bin: fOne.bin })).rejects.toMatchObject({ code: 2 });
  });
});

describe('resolveGroup', () => {
  test('cid 直查成功 → resolved（source=conversation-info）', async () => {
    const f = fakeDwsRouter([
      {
        match: '+conversation-info',
        body: {
          success: true,
          result: {
            conversationInfo: {
              openConversationId: 'cid_demo_g1',
              title: '示例群甲',
              name: '示例群甲',
              memberCount: 3,
              singleChat: false,
            },
          },
        },
      },
    ]);
    const r = await resolveGroup({ query: 'cid_demo_g1', bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.status).toBe('resolved');
    expect(r.source).toBe('conversation-info');
    expect(r.group).toMatchObject({
      openConversationId: 'cid_demo_g1',
      name: '示例群甲',
      title: '示例群甲',
      memberCount: 3,
    });
    expect(r.candidates).toEqual([]);
    expect(f.calls()[0]).toContain('+conversation-info');
    expect(f.calls()[0]).toContain('--group cid_demo_g1');
  });

  test('cid 明确 not found → not_found；鉴权错误必须抛出（不冒充 not_found）', async () => {
    const fNotFound = fakeDwsRouter([
      { match: '+conversation-info', body: { success: false, error: { category: 'api', message: 'conversation not found' } }, code: 1 },
    ]);
    const r = await resolveGroup({ query: 'cid_demo_g1', bin: fNotFound.bin });
    expect(r.ok).toBe(false);
    expect(r.status).toBe('not_found');
    expect(r.source).toBe('conversation-info');

    const fAuth = fakeDwsRouter([
      { match: '+conversation-info', body: { success: false, error: { category: 'auth', message: 'token expired' } }, code: 1 },
    ]);
    await expect(resolveGroup({ query: 'cid_demo_g1', bin: fAuth.bin })).rejects.toMatchObject({ code: 4 });
  });

  test('myGroups 精确同名唯一 → resolved（不调 chat-search）', async () => {
    const f = fakeDwsRouter([
      {
        match: '+my-groups',
        body: {
          groups: [GROUP_ITEM, { conversationId: 'cid_demo_g2', name: '示例群乙', memberCount: 5, type: 'group' }],
          complete: true,
          stopReason: 'complete',
        },
      },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete' } },
    ]);
    const r = await resolveGroup({ query: ' 示例群甲 ', bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.status).toBe('resolved');
    expect(r.source).toBe('my-groups');
    expect(r.group).toMatchObject({ openConversationId: 'cid_demo_g1', name: '示例群甲', memberCount: 3 });
    expect(f.calls().some((c) => c.includes('+chat-search'))).toBe(false);
  });

  test('myGroups 多个精确同名 → ambiguous（列候选、不自动选）', async () => {
    const f = fakeDwsRouter([
      {
        match: '+my-groups',
        body: {
          groups: [
            { conversationId: 'cid_demo_g1', name: '示例重名群', memberCount: 2 },
            { conversationId: 'cid_demo_g2', name: '示例重名群', memberCount: 4 },
          ],
          complete: true,
          stopReason: 'complete',
        },
      },
    ]);
    const r = await resolveGroup({ query: '示例重名群', bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.status).toBe('ambiguous');
    expect(r.source).toBe('my-groups');
    expect(r.group).toBe(null);
    expect(r.candidates).toHaveLength(2);
    expect(r.candidates[0]).toMatchObject({ openConversationId: 'cid_demo_g1', name: '示例重名群', source: 'my-groups' });
    expect(f.calls().some((c) => c.includes('+chat-search'))).toBe(false);
  });

  test('myGroups 单个子串命中 + chat-search 无精确 → needs_confirmation（不自动选，仍查兜底）', async () => {
    const f = fakeDwsRouter([
      {
        match: '+my-groups',
        body: { groups: [{ conversationId: 'cid_demo_g1', name: '示例周报群', memberCount: 2 }], complete: true, stopReason: 'complete' },
      },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete' } },
    ]);
    const r = await resolveGroup({ query: '周报', bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.status).toBe('needs_confirmation');
    expect(r.group).toBe(null);
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0].openConversationId).toBe('cid_demo_g1');
    expect(f.calls().some((c) => c.includes('+chat-search'))).toBe(true);
  });

  test('myGroups 多个子串命中 → ambiguous', async () => {
    const f = fakeDwsRouter([
      {
        match: '+my-groups',
        body: {
          groups: [
            { conversationId: 'cid_demo_g1', name: '示例周报群甲' },
            { conversationId: 'cid_demo_g2', name: '示例周报群乙' },
          ],
          complete: true,
          stopReason: 'complete',
        },
      },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete' } },
    ]);
    const r = await resolveGroup({ query: '周报', bin: f.bin });
    expect(r.status).toBe('ambiguous');
    expect(r.candidates).toHaveLength(2);
  });

  test('myGroups partial 不短路：合并 chat-search 精确群 → resolved（确实调 +chat-search）', async () => {
    const f = fakeDwsRouter([
      {
        match: '+my-groups',
        body: {
          groups: [{ conversationId: 'cid_demo_g1', name: '示例周报群', memberCount: 2 }],
          complete: true,
          stopReason: 'complete',
        },
      },
      {
        match: '+chat-search',
        body: {
          chats: [{ openConversationId: 'cid_demo_new', name: '周报', title: '周报', memberCount: 4, groupType: 'group' }],
          complete: true,
          stopReason: 'complete',
        },
      },
    ]);
    const r = await resolveGroup({ query: '周报', bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.status).toBe('resolved');
    expect(['chat-search', 'my-groups+chat-search']).toContain(r.source);
    expect(r.group).toMatchObject({ openConversationId: 'cid_demo_new', name: '周报', memberCount: 4 });
    expect(f.calls().some((c) => c.includes('+chat-search'))).toBe(true);

    const c = capture();
    const code = await runResolve(['group', '--query', '周报', '--json', '--bin', f.bin], c.io);
    expect(code).toBe(0);
    expect(c.json().status).toBe('resolved');
    expect(c.json().group.openConversationId).toBe('cid_demo_new');
  });

  test('myGroups 唯一精确命中但查询不完整 → unknown（不得 resolved）', async () => {
    const f1 = fakeDwsRouter([
      {
        match: '+my-groups',
        body: { groups: [GROUP_ITEM], complete: false, stopReason: 'page_limit', hasMore: false },
      },
    ]);
    const r1 = await resolveGroup({ query: '示例群甲', bin: f1.bin });
    expect(r1.ok).toBe(false);
    expect(r1.status).toBe('unknown');
    expect(r1.complete).toBe(false);
    expect(r1.stopReason).toBe('page_limit');
    expect(r1.candidates).toHaveLength(1);
    expect(r1.candidates[0].openConversationId).toBe('cid_demo_g1');
    expect(f1.calls().some((c) => c.includes('+chat-search'))).toBe(false);

    const f2 = fakeDwsRouter([
      {
        match: '+my-groups',
        body: { groups: [GROUP_ITEM], complete: true, stopReason: 'complete', hasMore: true },
      },
    ]);
    const r2 = await resolveGroup({ query: '示例群甲', bin: f2.bin });
    expect(r2.ok).toBe(false);
    expect(r2.status).toBe('unknown');
    expect(r2.complete).toBe(false);
    expect(r2.candidates).toHaveLength(1);
  });

  test('查询不完整且 exact=0 仅有 partial → unknown（不得 needs_confirmation/误导文案），保留候选', async () => {
    const f = fakeDwsRouter([
      {
        match: '+my-groups',
        body: {
          groups: [{ conversationId: 'cid_demo_g1', name: '示例周报群' }],
          complete: false,
          stopReason: 'page_limit',
          hasMore: true,
        },
      },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete' } },
    ]);
    const r = await resolveGroup({ query: '周报', bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.status).toBe('unknown');
    expect(r.complete).toBe(false);
    expect(r.stopReason).toBe('page_limit');
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0].openConversationId).toBe('cid_demo_g1');

    const c = capture();
    const code = await runResolve(['group', '--query', '周报', '--json', '--bin', f.bin], c.io);
    expect(code).toBe(1);
    const j = c.json();
    expect(j.ok).toBe(false);
    expect(j.status).toBe('unknown');
    expect(j.code).toBe('E_GROUP_LOOKUP_INCOMPLETE');
    expect(j.complete).toBe(false);
    expect(j.candidates).toHaveLength(1);
    expect(j.message).not.toContain('没有精确同名群');
    expect(c.stderr()).not.toContain('✓');

    const f2 = fakeDwsRouter([
      {
        match: '+my-groups',
        body: { groups: [{ conversationId: 'cid_demo_g1', name: '示例周报群' }], complete: true, stopReason: 'complete' },
      },
      { match: '+chat-search', body: { chats: [], complete: false, stopReason: 'page_limit' } },
    ]);
    const r2 = await resolveGroup({ query: '周报', bin: f2.bin });
    expect(r2.ok).toBe(false);
    expect(r2.status).toBe('unknown');
    expect(r2.complete).toBe(false);
    expect(r2.candidates).toHaveLength(1);
  });

  test('myGroups 0 命中 → chat-search 兜底 resolved（source=chat-search）', async () => {
    const f = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [GROUP_ITEM], complete: true, stopReason: 'complete' } },
      {
        match: '+chat-search',
        body: {
          chats: [{ openConversationId: 'cid_demo_new', name: '示例新群', title: '示例新群', memberCount: 2, groupType: 'group' }],
          complete: true,
          stopReason: 'complete',
        },
      },
    ]);
    const r = await resolveGroup({ query: '示例新群', bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.status).toBe('resolved');
    expect(r.source).toBe('chat-search');
    expect(r.group).toMatchObject({ openConversationId: 'cid_demo_new', name: '示例新群', memberCount: 2, source: 'chat-search' });
    const searchCall = f.calls().find((c) => c.includes('+chat-search'));
    expect(searchCall).toContain('--query 示例新群');
    expect(searchCall).toContain('--page-all');
  });

  test('chat-search 多个子串 → ambiguous；单个子串 → needs_confirmation', async () => {
    const fMulti = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [], complete: true, stopReason: 'complete' } },
      {
        match: '+chat-search',
        body: {
          chats: [
            { openConversationId: 'cid_demo_new1', name: '示例新周报群甲' },
            { openConversationId: 'cid_demo_new2', name: '示例新周报群乙' },
          ],
          complete: true,
          stopReason: 'complete',
        },
      },
    ]);
    const rm = await resolveGroup({ query: '新周报', bin: fMulti.bin });
    expect(rm.status).toBe('ambiguous');
    expect(rm.source).toBe('chat-search');
    expect(rm.candidates).toHaveLength(2);

    const fSingle = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [], complete: true, stopReason: 'complete' } },
      {
        match: '+chat-search',
        body: { chats: [{ openConversationId: 'cid_demo_new1', name: '示例新周报群甲' }], complete: true, stopReason: 'complete' },
      },
    ]);
    const rs = await resolveGroup({ query: '新周报', bin: fSingle.bin });
    expect(rs.status).toBe('needs_confirmation');
    expect(rs.source).toBe('chat-search');
    expect(rs.candidates).toHaveLength(1);
  });

  test('两处查询都完整且 0 命中 → not_found；任一不完整 → unknown（不得断言 not_found）', async () => {
    const fNone = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [GROUP_ITEM], complete: true, stopReason: 'complete' } },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete' } },
    ]);
    const rn = await resolveGroup({ query: '不存在的群示例', bin: fNone.bin });
    expect(rn.ok).toBe(false);
    expect(rn.status).toBe('not_found');
    expect(rn.complete).toBe(true);
    expect(rn.candidates).toEqual([]);

    const fMgIncomplete = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [GROUP_ITEM], complete: false, stopReason: 'page_limit' } },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete' } },
    ]);
    const r1 = await resolveGroup({ query: '不存在的群示例', bin: fMgIncomplete.bin });
    expect(r1.status).toBe('unknown');
    expect(r1.complete).toBe(false);
    expect(r1.stopReason).toBe('page_limit');

    const fSearchIncomplete = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [], complete: true, stopReason: 'complete' } },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete', partial: true, failedCount: 1, failures: [{ reason: 'x' }] } },
    ]);
    const r2 = await resolveGroup({ query: '不存在的群示例', bin: fSearchIncomplete.bin });
    expect(r2.status).toBe('unknown');
    expect(r2.complete).toBe(false);
  });

  test('任一关键查询不完整（myGroups 不完整 + chat-search 精确唯一）→ unknown，不判 resolved', async () => {
    const f = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [], complete: false, stopReason: 'page_limit' } },
      {
        match: '+chat-search',
        body: { chats: [{ openConversationId: 'cid_demo_new', name: '示例新群' }], complete: true, stopReason: 'complete' },
      },
    ]);
    const r = await resolveGroup({ query: '示例新群', bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.status).toBe('unknown');
    expect(r.complete).toBe(false);
    expect(r.stopReason).toBe('page_limit');
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0].openConversationId).toBe('cid_demo_new');
  });

  test('候选封顶 30 条 + truncated=true', async () => {
    const groups = Array.from({ length: 32 }, (_, i) => ({
      conversationId: `cid_demo_${String(i).padStart(2, '0')}`,
      name: '示例批量重名群',
    }));
    const f = fakeDwsRouter([
      { match: '+my-groups', body: { groups, complete: true, stopReason: 'complete' } },
    ]);
    const r = await resolveGroup({ query: '示例批量重名群', bin: f.bin });
    expect(r.status).toBe('ambiguous');
    expect(r.candidates).toHaveLength(30);
    expect(r.truncated).toBe(true);
  });

  test('matchGroups / normalizeName：精确与子串去重', () => {
    expect(normalizeName('  Demo Group  ')).toBe('demo group');
    expect(normalizeName(null)).toBe('');
    const groups = [
      { conversationId: 'cid_demo_g1', name: 'Demo Group' },
      { conversationId: 'cid_demo_g2', name: 'Demo Group 2' },
      { conversationId: 'cid_demo_g1', name: 'Demo Group' },
    ];
    const m = matchGroups(groups, ' demo group ');
    expect(m.exact).toHaveLength(1);
    expect(m.exact[0].conversationId).toBe('cid_demo_g1');
    expect(m.partial).toHaveLength(1);
    expect(m.partial[0].conversationId).toBe('cid_demo_g2');
  });
});

describe('resolveUser', () => {
  const SEARCH_EXACT = {
    success: true,
    result: [{ userId: 'u_demo_1', name: '示例甲', flowerName: '甲甲', nick: '小甲', openDingTalkId: 'oidA0001' }],
  };

  test('单名精确命中 → resolved', async () => {
    const f = fakeDwsRouter([{ match: 'contact user search', body: SEARCH_EXACT }]);
    const r = await resolveUser({ queries: ['示例甲'], bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.command).toBe('resolve.user');
    expect(r.resolved).toBe(1);
    expect(r.results[0]).toMatchObject({ query: '示例甲', status: 'resolved', inGroup: null });
    expect(r.results[0].user).toMatchObject({
      userId: 'u_demo_1',
      openDingTalkId: 'oidA0001',
      name: '示例甲',
      flowerName: '甲甲',
      nick: '小甲',
    });
    expect(f.calls()[0]).toContain('contact user search');
    expect(f.calls()[0]).toContain('--query 示例甲');
  });

  test('单命中也可按花名/昵称精确匹配 → resolved', async () => {
    const f = fakeDwsRouter([{ match: 'contact user search', body: SEARCH_EXACT }]);
    const r = await resolveUser({ queries: ['小甲'], bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.results[0].status).toBe('resolved');
  });

  test('同名多命中 → getUsersByIds（真实嵌套 orgEmployeeModel）enrich 后 ambiguous（字段带出、不自选）', async () => {
    const f = fakeDwsRouter([
      {
        match: 'contact user search',
        body: {
          success: true,
          result: [
            { userId: 'u_demo_1', name: '示例甲', openDingTalkId: 'oidA0001' },
            { userId: 'u_demo_2', name: '示例甲', openDingTalkId: 'oidA0002' },
          ],
        },
      },
      {
        match: 'contact user get',
        body: {
          success: true,
          result: [
            {
              isAdmin: true,
              orgEmployeeModel: {
                orgUserId: 'u_demo_1',
                orgUserName: '示例甲',
                orgTitle: '示例职位甲',
                orgMasterDisplayName: '示例主管甲',
                jobNumber: 'J001',
                depts: [{ deptId: 'd_demo_1', deptName: '示例部门甲' }],
                labels: ['示例标签甲'],
                positions: ['示例岗位甲'],
              },
            },
            {
              isAdmin: false,
              orgEmployeeModel: {
                orgUserId: 'u_demo_2',
                orgUserName: '示例甲',
                orgTitle: '示例职位乙',
                orgMasterDisplayName: '示例主管乙',
                jobNumber: 'J002',
                depts: [{ deptId: 'd_demo_2', deptName: '示例部门乙' }],
                labels: [],
                positions: [],
              },
            },
          ],
        },
      },
    ]);
    const r = await resolveUser({ queries: ['示例甲'], bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('E_USER_AMBIGUOUS');
    expect(r.results[0].status).toBe('ambiguous');
    expect(r.results[0].user).toBe(null);
    expect(r.results[0].candidates).toHaveLength(2);
    const c1 = r.results[0].candidates.find((c) => c.userId === 'u_demo_1');
    expect(c1.department).toContain('示例部门甲');
    expect(c1.orgTitle).toBe('示例职位甲');
    expect(c1.jobNumber).toBe('J001');
    expect(c1.isAdmin).toBe(true);
    expect(c1.labels).toEqual(['示例标签甲']);
    expect(c1.orgMasterDisplayName).toBe('示例主管甲');
    const c2 = r.results[0].candidates.find((c) => c.userId === 'u_demo_2');
    expect(c2.department).toContain('示例部门乙');
    expect(c2.jobNumber).toBe('J002');
    expect(c2.isAdmin).toBe(false);
    const getCall = f.calls().find((c) => c.includes('contact user get'));
    expect(getCall).toContain('--ids u_demo_1,u_demo_2');
  });

  test('唯一但非精确 → needs_confirmation（补详情后仍不匹配，不自动确认；提示不提 openDingTalkId）', async () => {
    const f = fakeDwsRouter([
      { match: 'contact user search', body: SEARCH_EXACT },
      {
        match: 'contact user get',
        body: {
          success: true,
          result: [
            {
              isAdmin: false,
              orgEmployeeModel: {
                orgUserId: 'u_demo_1',
                orgUserName: '示例甲',
                orgTitle: '示例职位',
                jobNumber: 'J001',
                depts: [{ deptId: 'd_demo_1', deptName: '示例部门' }],
              },
            },
          ],
        },
      },
    ]);
    const r = await resolveUser({ queries: ['示'], bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('E_USER_CONFIRM_REQUIRED');
    expect(r.results[0].status).toBe('needs_confirmation');
    expect(r.results[0].user).toBe(null);
    expect(r.results[0].candidates).toHaveLength(1);
    expect(r.results[0].candidates[0].department).toContain('示例部门');
    expect(r.results[0].hint).not.toContain('openDingTalkId');
    expect(f.calls().some((c) => c.includes('contact user get'))).toBe(true);
    expect(f.calls().some((c) => c.includes('--ids u_demo_1'))).toBe(true);
  });

  test('单候选 enrich 失败（contact user get 报错）→ 回退 needs_confirmation（exit1，不整体抛 E_DWS_FAILED exit3）', async () => {
    const f = fakeDwsRouter([
      { match: 'contact user search', body: SEARCH_EXACT },
      { match: 'contact user get', body: { success: false, error: { category: 'api', message: 'boom' } }, code: 1 },
    ]);
    const r = await resolveUser({ queries: ['示'], bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('E_USER_CONFIRM_REQUIRED');
    expect(r.results).toHaveLength(1);
    expect(r.results[0].status).toBe('needs_confirmation');
    expect(r.results[0].user).toBe(null);
    expect(r.results[0].candidates).toHaveLength(1);
    expect(r.results[0].candidates[0]).toMatchObject({ userId: 'u_demo_1', name: '示例甲' });
    expect(r.results[0].warning).toBeTruthy();
    expect(r.results[0].hint).toContain('详情补全失败');
    expect(f.calls().some((c) => c.includes('contact user get'))).toBe(true);

    const c = capture();
    const code = await runResolve(['user', '--query', '示', '--json', '--bin', f.bin], c.io);
    expect(code).toBe(1);
    const j = c.json();
    expect(j.ok).toBe(false);
    expect(j.code).toBe('E_USER_CONFIRM_REQUIRED');
    expect(j.code).not.toBe('E_DWS_FAILED');
    expect(j.results[0].status).toBe('needs_confirmation');
    expect(j.results[0].candidates).toHaveLength(1);
  });

  test('query=userId 或 openDingTalkId 精确命中 → resolved（不必补详情）', async () => {
    const f = fakeDwsRouter([
      { match: '--query u_demo_1', body: SEARCH_EXACT },
      { match: '--query OIDA0001', body: SEARCH_EXACT },
    ]);
    const r1 = await resolveUser({ queries: ['u_demo_1'], bin: f.bin });
    expect(r1.ok).toBe(true);
    expect(r1.results[0].status).toBe('resolved');
    expect(r1.results[0].user.userId).toBe('u_demo_1');
    expect(f.calls().some((c) => c.includes('contact user get'))).toBe(false);

    const r2 = await resolveUser({ queries: ['OIDA0001'], bin: f.bin });
    expect(r2.ok).toBe(true);
    expect(r2.results[0].status).toBe('resolved');
    expect(r2.results[0].user.openDingTalkId).toBe('oidA0001');
    expect(f.calls().some((c) => c.includes('contact user get'))).toBe(false);
  });

  test('query=工号 J001：单候选 search 无 jobNumber，补详情后 jobNumber 精确匹配 → resolved', async () => {
    const f = fakeDwsRouter([
      {
        match: 'contact user search',
        body: {
          success: true,
          result: [{ userId: 'u_demo_1', name: '示例甲', flowerName: '甲甲', nick: '小甲', openDingTalkId: 'oidA0001' }],
        },
      },
      {
        match: 'contact user get',
        body: {
          success: true,
          result: [
            {
              isAdmin: false,
              orgEmployeeModel: {
                orgUserId: 'u_demo_1',
                orgUserName: '示例甲',
                orgTitle: '示例职位',
                jobNumber: 'J001',
                depts: [{ deptId: 'd_demo_1', deptName: '示例部门' }],
                labels: ['示例标签'],
                orgMasterDisplayName: '示例主管',
              },
            },
          ],
        },
      },
    ]);
    const r = await resolveUser({ queries: ['J001'], bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.results[0].status).toBe('resolved');
    expect(r.results[0].user).toMatchObject({
      userId: 'u_demo_1',
      jobNumber: 'J001',
      orgTitle: '示例职位',
      orgMasterDisplayName: '示例主管',
      isAdmin: false,
    });
    expect(r.results[0].user.department).toContain('示例部门');
    expect(f.calls().some((c) => c.includes('contact user get'))).toBe(true);
  });

  test('query=假 openId：单候选补详情后不匹配 → needs_confirmation（不误判 resolved）', async () => {
    const f = fakeDwsRouter([
      { match: 'contact user search', body: SEARCH_EXACT },
      {
        match: 'contact user get',
        body: {
          success: true,
          result: [
            {
              isAdmin: false,
              orgEmployeeModel: {
                orgUserId: 'u_demo_1',
                orgUserName: '示例甲',
                jobNumber: 'J001',
                depts: [{ deptName: '示例部门' }],
              },
            },
          ],
        },
      },
    ]);
    const r = await resolveUser({ queries: ['oidA9999'], bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('E_USER_CONFIRM_REQUIRED');
    expect(r.results[0].status).toBe('needs_confirmation');
    expect(r.results[0].candidates[0].department).toContain('示例部门');
    expect(r.hints.join(' ')).not.toContain('openDingTalkId');
  });

  test('0 命中 → not_found', async () => {
    const f = fakeDwsRouter([{ match: 'contact user search', body: { success: true, result: [] } }]);
    const r = await resolveUser({ queries: ['不存在的示例人'], bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('E_USER_NOT_FOUND');
    expect(r.results[0].status).toBe('not_found');
    expect(r.not_found).toBe(1);
  });

  test('批量上限 21 拒绝（code 2，不调 dws）；trim/去重防御', async () => {
    const f = fakeDwsRouter([{ match: 'contact user search', body: { success: true, result: [] } }]);
    const tooMany = Array.from({ length: 21 }, (_, i) => `示例用户${i}`);
    await expect(resolveUser({ queries: tooMany, bin: f.bin })).rejects.toMatchObject({ code: 2 });
    expect(f.calls()).toEqual([]);

    const f2 = fakeDwsRouter([{ match: 'contact user search', body: SEARCH_EXACT }]);
    const r = await resolveUser({ queries: [' 示例甲 ', '示例甲'], bin: f2.bin });
    expect(r.queries).toEqual(['示例甲']);
    expect(r.results).toHaveLength(1);
    expect(f2.calls()).toHaveLength(1);
  });
});

describe('resolveUser：--group 成员校验', () => {
  const SEARCH = {
    success: true,
    result: [{ userId: 'u_demo_1', name: '示例甲', openDingTalkId: 'oidA0001' }],
  };
  const MY_GROUPS = {
    groups: [{ conversationId: 'cid_demo_g1', name: '示例群甲', memberCount: 3, type: 'group' }],
    complete: true,
    stopReason: 'complete',
  };

  test('在群（成员键 openDingtalkId 小写）→ inGroup=true, ok=true', async () => {
    const f = fakeDwsRouter([
      { match: '+my-groups', body: MY_GROUPS },
      {
        match: '+chat-members-list',
        body: {
          users: [{ openDingtalkId: 'oidA0001', name: '示例甲' }],
          bots: [],
          complete: true,
          hasMore: false,
          partial: false,
          failedCount: 0,
          failures: [],
        },
      },
      { match: 'contact user search', body: SEARCH },
    ]);
    const r = await resolveUser({ queries: ['示例甲'], group: '示例群甲', bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.results[0].inGroup).toBe(true);
    expect(r.group).toMatchObject({ openConversationId: 'cid_demo_g1', name: '示例群甲' });
    expect(r.groupResolution.status).toBe('resolved');
    expect(r.membersComplete).toBe(true);
    const membersCall = f.calls().find((c) => c.includes('+chat-members-list'));
    expect(membersCall).toContain('--conversation-id cid_demo_g1');
    expect(membersCall).toContain('--member-types user');
  });

  test('在群（成员键 openDingTalkId camel）→ inGroup=true', async () => {
    const f = fakeDwsRouter([
      { match: '+my-groups', body: MY_GROUPS },
      {
        match: '+chat-members-list',
        body: {
          users: [{ openDingTalkId: 'oidA0001', name: '示例甲' }],
          bots: [],
          complete: true,
          hasMore: false,
          partial: false,
          failedCount: 0,
          failures: [],
        },
      },
      { match: 'contact user search', body: SEARCH },
    ]);
    const r = await resolveUser({ queries: ['示例甲'], group: '示例群甲', bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.results[0].inGroup).toBe(true);
  });

  test('不在群（同名不同 id）→ inGroup=false, ok=false + hint（不按姓名匹配）', async () => {
    const f = fakeDwsRouter([
      { match: '+my-groups', body: MY_GROUPS },
      {
        match: '+chat-members-list',
        body: {
          users: [{ openDingtalkId: 'oidA0002', name: '示例甲' }],
          bots: [],
          complete: true,
          hasMore: false,
          partial: false,
          failedCount: 0,
          failures: [],
        },
      },
      { match: 'contact user search', body: SEARCH },
    ]);
    const r = await resolveUser({ queries: ['示例甲'], group: '示例群甲', bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('E_USER_NOT_IN_GROUP');
    expect(r.results[0].status).toBe('resolved');
    expect(r.results[0].inGroup).toBe(false);
    expect(r.results[0].hint).toContain('不在该群');
  });

  test('成员列表不完整 → inGroup=null + warning，不诬判 false（ok 仍为 true）', async () => {
    const f = fakeDwsRouter([
      { match: '+my-groups', body: MY_GROUPS },
      {
        match: '+chat-members-list',
        body: {
          users: [],
          bots: [],
          complete: false,
          hasMore: true,
          partial: false,
          failedCount: 0,
          failures: [],
        },
      },
      { match: 'contact user search', body: SEARCH },
    ]);
    const r = await resolveUser({ queries: ['示例甲'], group: '示例群甲', bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.membersComplete).toBe(false);
    expect(r.results[0].inGroup).toBe(null);
    expect(r.results[0].hint).toBeTruthy();
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  test('群名未解析（歧义）→ 整体 group 错误（ok=false，不查用户）', async () => {
    const f = fakeDwsRouter([
      {
        match: '+my-groups',
        body: {
          groups: [
            { conversationId: 'cid_demo_g1', name: '示例重名群' },
            { conversationId: 'cid_demo_g2', name: '示例重名群' },
          ],
          complete: true,
          stopReason: 'complete',
        },
      },
      { match: 'contact user search', body: SEARCH },
    ]);
    const r = await resolveUser({ queries: ['示例甲'], group: '示例重名群', bin: f.bin });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('E_GROUP_AMBIGUOUS');
    expect(r.results).toEqual([]);
    expect(r.groupResolution.status).toBe('ambiguous');
    expect(f.calls().some((c) => c.includes('contact user search'))).toBe(false);
  });

  test('--group 为 cid → 直接 conversation-id（不查 my-groups）', async () => {
    const f = fakeDwsRouter([
      {
        match: '+chat-members-list',
        body: {
          users: [{ openDingtalkId: 'oidA0001', name: '示例甲' }],
          bots: [],
          complete: true,
          hasMore: false,
          partial: false,
          failedCount: 0,
          failures: [],
        },
      },
      { match: 'contact user search', body: SEARCH },
    ]);
    const r = await resolveUser({ queries: ['示例甲'], group: 'cid_demo_g1', bin: f.bin });
    expect(r.ok).toBe(true);
    expect(r.results[0].inGroup).toBe(true);
    expect(r.group).toMatchObject({ openConversationId: 'cid_demo_g1', source: 'cid' });
    expect(f.calls().some((c) => c.includes('+my-groups'))).toBe(false);
    expect(f.calls()[0]).toContain('+chat-members-list');
  });

  test('checkMembership：userId 匹配 / 不完整 hasMore 或 failures → null', () => {
    const clean = { users: [{ userId: 'u_demo_1', name: '其他名' }], complete: true, hasMore: false, partial: false, failedCount: 0, failures: [] };
    expect(checkMembership({ user: { userId: 'u_demo_1' }, members: clean }).inGroup).toBe(true);
    expect(checkMembership({ user: { userId: 'u_demo_9', name: '其他名' }, members: clean }).inGroup).toBe(false);
    const hasMore = { ...clean, hasMore: true };
    expect(checkMembership({ user: { userId: 'u_demo_1' }, members: hasMore }).inGroup).toBe(null);
    const failures = { ...clean, failedCount: 1, failures: [{ reason: 'x' }] };
    expect(checkMembership({ user: { userId: 'u_demo_1' }, members: failures }).inGroup).toBe(null);
    const partial = { ...clean, partial: true };
    expect(checkMembership({ user: { userId: 'u_demo_1' }, members: partial }).inGroup).toBe(null);
  });
});

describe('projectMember', () => {
  test('投影成员字段、兼容 openDingtalkId/memberEmpName，不整包 dump 原始对象', () => {
    const m = projectMember({
      openDingtalkId: 'oidA0001',
      memberEmpName: '示例甲',
      nick: '小甲',
      memberNick: '甲哥',
      depts: [{ deptName: '示例部门' }],
      title: '示例职位',
      role: 'owner',
      type: 'user',
      secretField: 'DO_NOT_EXPORT',
    });
    expect(m).toMatchObject({
      name: '示例甲',
      nick: '小甲',
      memberNick: '甲哥',
      openDingTalkId: 'oidA0001',
      title: '示例职位',
      department: '示例部门',
      role: 'owner',
      type: 'user',
    });
    expect('secretField' in m).toBe(false);
  });

  test('openDingTalkId camel 兼容 + bot 类型', () => {
    const b = projectMember({ openDingTalkId: 'oidB0001', name: '示例机器人' }, 'bot');
    expect(b.openDingTalkId).toBe('oidB0001');
    expect(b.type).toBe('bot');
  });
});

describe('resolve-cli：resolve group / resolve user', () => {
  test('resolve group resolved → exit 0, ok true, --json 单行压缩', async () => {
    const f = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [GROUP_ITEM], complete: true, stopReason: 'complete' } },
    ]);
    const c = capture();
    const code = await runResolve(['group', '--query', '示例群甲', '--json', '--bin', f.bin], c.io);
    expect(code).toBe(0);
    expect(c.stdout().trim().split('\n')).toHaveLength(1);
    const j = c.json();
    expect(j.ok).toBe(true);
    expect(j.command).toBe('resolve.group');
    expect(j.status).toBe('resolved');
    expect(j.group.openConversationId).toBe('cid_demo_g1');
    expect(j.source).toBe('my-groups');
  });

  test('resolve group 非 resolved → exit 1 + code/message/hints（无 --json 缩进）', async () => {
    const fAmbig = fakeDwsRouter([
      {
        match: '+my-groups',
        body: {
          groups: [
            { conversationId: 'cid_demo_g1', name: '示例重名群' },
            { conversationId: 'cid_demo_g2', name: '示例重名群' },
          ],
          complete: true,
          stopReason: 'complete',
        },
      },
    ]);
    const c1 = capture();
    const code1 = await runResolve(['group', '--query', '示例重名群', '--bin', fAmbig.bin], c1.io);
    expect(code1).toBe(1);
    expect(c1.stdout()).toContain('\n  ');
    const j1 = c1.json();
    expect(j1.ok).toBe(false);
    expect(j1.status).toBe('ambiguous');
    expect(j1.code).toBe('E_GROUP_AMBIGUOUS');
    expect(j1.message).toBeTruthy();
    expect(Array.isArray(j1.hints)).toBe(true);
    expect(j1.hints.length).toBeGreaterThan(0);
    expect(c1.stderr()).toContain('E_GROUP_AMBIGUOUS');

    const fSingle = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [{ conversationId: 'cid_demo_g1', name: '示例周报群' }], complete: true, stopReason: 'complete' } },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete' } },
    ]);
    const c2 = capture();
    const code2 = await runResolve(['group', '--query', '周报', '--json', '--bin', fSingle.bin], c2.io);
    expect(code2).toBe(1);
    expect(c2.json().code).toBe('E_GROUP_CONFIRM_REQUIRED');
    expect(c2.json().status).toBe('needs_confirmation');

    const fNotFound = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [], complete: true, stopReason: 'complete' } },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete' } },
    ]);
    const c3 = capture();
    const code3 = await runResolve(['group', '--query', '不存在的群示例', '--json', '--bin', fNotFound.bin], c3.io);
    expect(code3).toBe(1);
    expect(c3.json().code).toBe('E_GROUP_NOT_FOUND');

    const fUnknown = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [], complete: false, stopReason: 'page_limit' } },
      { match: '+chat-search', body: { chats: [], complete: false, stopReason: 'page_limit' } },
    ]);
    const c4 = capture();
    const code4 = await runResolve(['group', '--query', '不存在的群示例', '--json', '--bin', fUnknown.bin], c4.io);
    expect(code4).toBe(1);
    expect(c4.json().code).toBe('E_GROUP_LOOKUP_INCOMPLETE');
    expect(c4.json().status).toBe('unknown');
  });

  test('resolve group：唯一精确命中但 my-groups 不完整 → exit 1 E_GROUP_LOOKUP_INCOMPLETE（stderr 无 ✓）', async () => {
    const f = fakeDwsRouter([
      {
        match: '+my-groups',
        body: { groups: [GROUP_ITEM], complete: false, stopReason: 'page_limit', hasMore: false },
      },
    ]);
    const c = capture();
    const code = await runResolve(['group', '--query', '示例群甲', '--json', '--bin', f.bin], c.io);
    expect(code).toBe(1);
    const j = c.json();
    expect(j.ok).toBe(false);
    expect(j.status).toBe('unknown');
    expect(j.code).toBe('E_GROUP_LOOKUP_INCOMPLETE');
    expect(j.complete).toBe(false);
    expect(j.stopReason).toBe('page_limit');
    expect(j.candidates).toHaveLength(1);
    expect(j.candidates[0].openConversationId).toBe('cid_demo_g1');
    expect(c.stderr()).not.toContain('✓');
    expect(c.stderr()).toContain('E_GROUP_LOOKUP_INCOMPLETE');
  });

  test('resolve user 全部 resolved → exit 0；混合未解析 → exit 1 且逐项保留', async () => {
    const f = fakeDwsRouter([
      {
        match: '--query 示例甲',
        body: { success: true, result: [{ userId: 'u_demo_1', name: '示例甲', openDingTalkId: 'oidA0001' }] },
      },
      { match: '--query 不存在示例人', body: { success: true, result: [] } },
    ]);
    const c1 = capture();
    const code1 = await runResolve(['user', '--query', '示例甲', '--json', '--bin', f.bin], c1.io);
    expect(code1).toBe(0);
    const j1 = c1.json();
    expect(j1.ok).toBe(true);
    expect(j1.command).toBe('resolve.user');
    expect(j1.resolved).toBe(1);
    expect(j1.results[0].status).toBe('resolved');

    const c2 = capture();
    const code2 = await runResolve(['user', '--query', '示例甲', '--query', '不存在示例人', '--json', '--bin', f.bin], c2.io);
    expect(code2).toBe(1);
    const j2 = c2.json();
    expect(j2.ok).toBe(false);
    expect(j2.code).toBe('E_USER_NOT_FOUND');
    expect(j2.count).toBe(2);
    expect(j2.resolved).toBe(1);
    expect(j2.not_found).toBe(1);
    expect(j2.results.map((r) => r.status)).toEqual(['resolved', 'not_found']);
  });

  test('resolve user：--query 可重复 + 逗号分隔 + trim/去重', async () => {
    const f = fakeDwsRouter([
      {
        match: '--query 示例甲',
        body: { success: true, result: [{ userId: 'u_demo_1', name: '示例甲', openDingTalkId: 'oidA0001' }] },
      },
      {
        match: '--query 示例乙',
        body: { success: true, result: [{ userId: 'u_demo_2', name: '示例乙', openDingTalkId: 'oidA0002' }] },
      },
    ]);
    const c = capture();
    const code = await runResolve(
      ['user', '--query', '示例甲, 示例甲', '--query', '示例乙', '--query', ' 示例甲 ', '--json', '--bin', f.bin],
      c.io,
    );
    expect(code).toBe(0);
    const j = c.json();
    expect(j.queries).toEqual(['示例甲', '示例乙']);
    expect(j.count).toBe(2);
    expect(f.calls().filter((x) => x.includes('contact user search'))).toHaveLength(2);
  });

  test('参数错误 exit 2：缺少子命令/未知子命令/缺 query/未知参数/超 20 个 query', async () => {
    const f = fakeDwsRouter([]);
    const c1 = capture();
    expect(await runResolve([], c1.io)).toBe(2);
    expect(c1.json().code).toBe('E_MISSING_ARG');

    const c2 = capture();
    expect(await runResolve(['foo'], c2.io)).toBe(2);
    expect(c2.json().code).toBe('E_UNKNOWN_SUBCOMMAND');

    const c3 = capture();
    expect(await runResolve(['group'], c3.io)).toBe(2);
    expect(c3.json().code).toBe('E_MISSING_ARG');

    const c4 = capture();
    expect(await runResolve(['group', '--query', '示例', '--bogus', 'x', '--bin', f.bin], c4.io)).toBe(2);
    expect(c4.json().code).toBe('E_UNKNOWN_ARG');

    const c5 = capture();
    expect(await runResolve(['user'], c5.io)).toBe(2);
    expect(c5.json().code).toBe('E_MISSING_ARG');

    const many = Array.from({ length: 21 }, (_, i) => `示例用户${i}`).join(',');
    const c6 = capture();
    expect(await runResolve(['user', '--query', many, '--json'], c6.io)).toBe(2);
    expect(c6.json().code).toBe('E_TOO_MANY_QUERIES');
    expect(f.calls()).toEqual([]);
  });

  test('dws 鉴权 → exit 4；dws 失败 → exit 3；spawn 失败 → exit 5', async () => {
    const fAuth = fakeDwsRouter([
      { match: '+my-groups', body: { success: false, error: { category: 'auth', message: 'token expired' } }, code: 1 },
    ]);
    const c1 = capture();
    expect(await runResolve(['group', '--query', '示例群甲', '--json', '--bin', fAuth.bin], c1.io)).toBe(4);
    expect(c1.json().code).toBe('E_AUTH');

    const fFail = fakeDwsRouter([
      {
        match: 'contact user search',
        body: { success: false, error: { category: 'api', reason: 'rate_limited', message: 'boom' } },
        code: 1,
      },
    ]);
    const c2 = capture();
    expect(await runResolve(['user', '--query', '示例甲', '--json', '--bin', fFail.bin], c2.io)).toBe(3);
    expect(c2.json().code).toBe('E_DWS_FAILED');

    const missingBin = join(mkdtempSync(join(tmpdir(), 'fake-dws-missing-')), 'no-such-dws');
    const c3 = capture();
    expect(await runResolve(['group', '--query', '示例群甲', '--json', '--bin', missingBin], c3.io)).toBe(5);
    expect(c3.json().code).toBe('E_INTERNAL');
  });

  test('bin 优先级：--bin > env.DWS_BIN > dws', async () => {
    const fEnv = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [GROUP_ITEM], complete: true, stopReason: 'complete' } },
    ]);
    const fFlag = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [], complete: true, stopReason: 'complete' } },
      { match: '+chat-search', body: { chats: [], complete: true, stopReason: 'complete' } },
    ]);
    const env = { ...process.env, DWS_BIN: fEnv.bin };
    const c1 = capture(env);
    expect(await runResolve(['group', '--query', '示例群甲', '--json'], c1.io)).toBe(0);
    expect(c1.json().group.openConversationId).toBe('cid_demo_g1');

    const c2 = capture(env);
    expect(await runResolve(['group', '--query', '示例群甲', '--json', '--bin', fFlag.bin], c2.io)).toBe(1);
    expect(c2.json().code).toBe('E_GROUP_NOT_FOUND');
  });
});

describe('resolve-cli：read members', () => {
  const MEMBERS_BODY = {
    users: [
      {
        // 真实成员形状：无 userId；含 memberGroupNick / memberRoleDesc / memberDingtalkId
        memberDingtalkId: 'oidA0001',
        memberEmpName: '示例甲',
        memberGroupNick: '示例群昵称',
        memberNick: '甲哥',
        memberRoleDesc: '示例角色描述',
        name: '示例甲',
        nick: '小甲',
        openDingTalkId: 'oidA0001',
        role: 'owner',
        depts: [{ deptId: 'd_demo_1', deptName: '示例部门' }],
        title: '示例职位',
      },
      {
        openDingTalkId: 'oidA0002',
        name: '示例乙',
        nick: '小乙',
        memberGroupNick: '示例乙群昵称',
        memberRoleDesc: '示例普通成员',
      },
    ],
    bots: [{ openDingtalkId: 'oidB0001', name: '示例机器人' }],
    buckets: { owner: ['oidA0001'], admin: [] },
    complete: true,
    hasMore: false,
    nextCursor: null,
    failures: [],
    failedCount: 0,
    partial: false,
    counts: { users: 2, bots: 1 },
    conversationId: 'cid_demo_g1',
  };

  test('buckets 解析 + 成员投影 + count + 默认/指定 types + argv', async () => {
    const f = fakeDwsRouter([{ match: '+chat-members-list', body: MEMBERS_BODY }]);
    const c = capture();
    const code = await runReadMembers(
      ['--group', 'cid_demo_g1', '--types', 'user,bot', '--json', '--bin', f.bin],
      c.io,
    );
    expect(code).toBe(0);
    expect(c.stdout().trim().split('\n')).toHaveLength(1);
    const j = c.json();
    expect(j.ok).toBe(true);
    expect(j.command).toBe('read.members');
    expect(j.types).toBe('user,bot');
    expect(j.group).toEqual({ openConversationId: 'cid_demo_g1', name: null, title: null, memberCount: null });
    expect(j.count).toBe(3);
    expect(j.users).toHaveLength(2);
    expect(j.bots).toHaveLength(1);
    expect(j.users[0]).toMatchObject({
      name: '示例甲',
      nick: '小甲',
      memberNick: '甲哥',
      memberGroupNick: '示例群昵称',
      groupNick: '示例群昵称',
      memberRoleDesc: '示例角色描述',
      roleDesc: '示例角色描述',
      openDingTalkId: 'oidA0001',
      department: '示例部门',
      title: '示例职位',
      role: 'owner',
      type: 'user',
    });
    expect(j.bots[0]).toMatchObject({ name: '示例机器人', openDingTalkId: 'oidB0001', type: 'bot' });
    expect(j.buckets).toEqual({ owner: ['oidA0001'], admin: [] });
    expect(j.complete).toBe(true);
    expect(j.hasMore).toBe(false);
    expect(j.failedCount).toBe(0);
    const call = f.calls()[0];
    expect(call).toContain('--conversation-id cid_demo_g1');
    expect(call).toContain('--member-types user,bot');
    expect(call).toContain('--page-limit 50');
    expect(call).toContain('--format json');
  });

  test('--types 默认 user（过滤 bots）；--page-limit 透传', async () => {
    const f = fakeDwsRouter([{ match: '+chat-members-list', body: MEMBERS_BODY }]);
    const c = capture();
    const code = await runReadMembers(['--group', 'cid_demo_g1', '--page-limit', '7', '--json', '--bin', f.bin], c.io);
    expect(code).toBe(0);
    const j = c.json();
    expect(j.types).toBe('user');
    expect(j.users).toHaveLength(2);
    expect(j.bots).toEqual([]);
    expect(j.count).toBe(2);
    expect(f.calls()[0]).toContain('--member-types user');
    expect(f.calls()[0]).toContain('--page-limit 7');
  });

  test('--query：唯一命中 found=true；按 memberNick/大小写 openDingTalkId 命中', async () => {
    const f = fakeDwsRouter([{ match: '+chat-members-list', body: MEMBERS_BODY }]);
    const c1 = capture();
    const code1 = await runReadMembers(
      ['--group', 'cid_demo_g1', '--types', 'user,bot', '--query', '甲哥', '--json', '--bin', f.bin],
      c1.io,
    );
    expect(code1).toBe(0);
    const j1 = c1.json();
    expect(j1.ok).toBe(true);
    expect(j1.found).toBe(true);
    expect(j1.matchCount).toBe(1);
    expect(j1.matches).toHaveLength(1);
    expect(j1.matches[0].openDingTalkId).toBe('oidA0001');

    const c2 = capture();
    const code2 = await runReadMembers(
      ['--group', 'cid_demo_g1', '--types', 'user,bot', '--query', 'OIDA0001', '--json', '--bin', f.bin],
      c2.io,
    );
    expect(code2).toBe(0);
    expect(c2.json().matches[0].openDingTalkId).toBe('oidA0001');
  });

  test('--query 多命中 → E_MEMBER_AMBIGUOUS；0 命中 → E_MEMBER_NOT_FOUND（exit 1）', async () => {
    const fAmbig = fakeDwsRouter([
      {
        match: '+chat-members-list',
        body: {
          ...MEMBERS_BODY,
          users: [
            { openDingtalkId: 'oidA0001', name: '示例甲', nick: '重名' },
            { openDingtalkId: 'oidA0003', name: '示例丙', nick: '重名' },
          ],
          bots: [],
        },
      },
    ]);
    const c1 = capture();
    const code1 = await runReadMembers(['--group', 'cid_demo_g1', '--query', '重名', '--json', '--bin', fAmbig.bin], c1.io);
    expect(code1).toBe(1);
    const j1 = c1.json();
    expect(j1.ok).toBe(false);
    expect(j1.code).toBe('E_MEMBER_AMBIGUOUS');
    expect(j1.matches).toHaveLength(2);
    expect(j1.matches.map((m) => m.openDingTalkId)).toEqual(['oidA0001', 'oidA0003']);

    const f = fakeDwsRouter([{ match: '+chat-members-list', body: MEMBERS_BODY }]);
    const c2 = capture();
    const code2 = await runReadMembers(['--group', 'cid_demo_g1', '--query', '不存在示例人', '--json', '--bin', f.bin], c2.io);
    expect(code2).toBe(1);
    const j2 = c2.json();
    expect(j2.ok).toBe(false);
    expect(j2.code).toBe('E_MEMBER_NOT_FOUND');
    expect(j2.matches).toEqual([]);
    expect(j2.found).toBe(false);
    expect(c2.stderr()).toContain('E_MEMBER_NOT_FOUND');
    expect(j2.hints.join(' ')).not.toContain('userId');
  });

  test('--query 支持群昵称（memberGroupNick），字段 memberGroupNick/memberRoleDesc 不丢', async () => {
    const f = fakeDwsRouter([{ match: '+chat-members-list', body: MEMBERS_BODY }]);
    const c = capture();
    const code = await runReadMembers(
      ['--group', 'cid_demo_g1', '--types', 'user,bot', '--query', '示例群昵称', '--json', '--bin', f.bin],
      c.io,
    );
    expect(code).toBe(0);
    const j = c.json();
    expect(j.ok).toBe(true);
    expect(j.found).toBe(true);
    expect(j.matches).toHaveLength(1);
    expect(j.matches[0]).toMatchObject({
      openDingTalkId: 'oidA0001',
      memberGroupNick: '示例群昵称',
      groupNick: '示例群昵称',
      memberRoleDesc: '示例角色描述',
      roleDesc: '示例角色描述',
    });
  });

  test('成员列表不完整且 --query 0 命中 → E_MEMBER_LOOKUP_INCOMPLETE（不报未找到）；1 命中仍 found+warning', async () => {
    const incompleteBody = {
      ...MEMBERS_BODY,
      complete: false,
      hasMore: true,
      users: [{ openDingTalkId: 'oidA0001', name: '示例甲', memberGroupNick: '示例群昵称' }],
      bots: [],
    };
    const f = fakeDwsRouter([{ match: '+chat-members-list', body: incompleteBody }]);
    const c1 = capture();
    const code1 = await runReadMembers(
      ['--group', 'cid_demo_g1', '--query', '不存在示例人', '--json', '--bin', f.bin],
      c1.io,
    );
    expect(code1).toBe(1);
    const j1 = c1.json();
    expect(j1.ok).toBe(false);
    expect(j1.code).toBe('E_MEMBER_LOOKUP_INCOMPLETE');
    expect(j1.message).toContain('不完整');
    expect(j1.message).not.toContain('群内未找到');
    expect(j1.warning).toBeTruthy();
    expect(j1.matches).toEqual([]);

    const c2 = capture();
    const code2 = await runReadMembers(
      ['--group', 'cid_demo_g1', '--query', '示例甲', '--json', '--bin', f.bin],
      c2.io,
    );
    expect(code2).toBe(0);
    const j2 = c2.json();
    expect(j2.ok).toBe(true);
    expect(j2.found).toBe(true);
    expect(j2.matches).toHaveLength(1);
    expect(j2.warning).toBeTruthy();
  });

  test('群名解析：精确唯一 → resolved；歧义 → 输出 resolve 错误 exit 1（不调 members）', async () => {
    const fOk = fakeDwsRouter([
      {
        match: '+my-groups',
        body: { groups: [GROUP_ITEM], complete: true, stopReason: 'complete' },
      },
      { match: '+chat-members-list', body: MEMBERS_BODY },
    ]);
    const c1 = capture();
    const code1 = await runReadMembers(['--group', '示例群甲', '--json', '--bin', fOk.bin], c1.io);
    expect(code1).toBe(0);
    const j1 = c1.json();
    expect(j1.group).toMatchObject({ openConversationId: 'cid_demo_g1', name: '示例群甲', memberCount: 3 });

    const fAmbig = fakeDwsRouter([
      {
        match: '+my-groups',
        body: {
          groups: [
            { conversationId: 'cid_demo_g1', name: '示例重名群' },
            { conversationId: 'cid_demo_g2', name: '示例重名群' },
          ],
          complete: true,
          stopReason: 'complete',
        },
      },
      { match: '+chat-members-list', body: MEMBERS_BODY },
    ]);
    const c2 = capture();
    const code2 = await runReadMembers(['--group', '示例重名群', '--json', '--bin', fAmbig.bin], c2.io);
    expect(code2).toBe(1);
    const j2 = c2.json();
    expect(j2.ok).toBe(false);
    expect(j2.code).toBe('E_GROUP_AMBIGUOUS');
    expect(j2.status).toBe('ambiguous');
    expect(j2.groupResolution.status).toBe('ambiguous');
    expect(fAmbig.calls().some((x) => x.includes('+chat-members-list'))).toBe(false);
  });

  test('参数错误 exit 2：缺 --group / 非法 --types / 非法 --page-limit / 未知参数', async () => {
    const c1 = capture();
    expect(await runReadMembers([], c1.io)).toBe(2);
    expect(c1.json().code).toBe('E_MISSING_ARG');

    const c2 = capture();
    expect(await runReadMembers(['--group', 'cid_demo_g1', '--types', 'admin', '--json'], c2.io)).toBe(2);
    expect(c2.json().code).toBe('E_BAD_VALUE');

    const c3 = capture();
    expect(await runReadMembers(['--group', 'cid_demo_g1', '--page-limit', '0', '--json'], c3.io)).toBe(2);
    expect(c3.json().code).toBe('E_BAD_VALUE');

    const c4 = capture();
    expect(await runReadMembers(['--group', 'cid_demo_g1', '--bogus', 'x', '--json'], c4.io)).toBe(2);
    expect(c4.json().code).toBe('E_UNKNOWN_ARG');

    const c5 = capture();
    expect(await runReadMembers(['--group', 'cid_demo_g1', 'extra', '--json'], c5.io)).toBe(2);
    expect(c5.json().code).toBe('E_UNKNOWN_ARG');
  });

  test('read members 鉴权 exit 4 / dws 失败 exit 3', async () => {
    const fAuth = fakeDwsRouter([
      { match: '+chat-members-list', body: { success: false, error: { category: 'auth', message: 'token expired' } }, code: 1 },
    ]);
    const c1 = capture();
    expect(await runReadMembers(['--group', 'cid_demo_g1', '--json', '--bin', fAuth.bin], c1.io)).toBe(4);
    expect(c1.json().code).toBe('E_AUTH');

    const fFail = fakeDwsRouter([
      { match: '+chat-members-list', body: { success: false, error: { category: 'api', message: 'boom' } }, code: 1 },
    ]);
    const c2 = capture();
    expect(await runReadMembers(['--group', 'cid_demo_g1', '--json', '--bin', fFail.bin], c2.io)).toBe(3);
    expect(c2.json().code).toBe('E_DWS_FAILED');
  });
});

describe('只读不建 DB', () => {
  test('resolve group / resolve user / read members 均不创建 DWS_HUB_DB 文件', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'dws-hub-readonly-'));
    const dbPath = join(dbDir, 'hub-should-not-exist.sqlite');
    const f = fakeDwsRouter([
      { match: '+my-groups', body: { groups: [GROUP_ITEM], complete: true, stopReason: 'complete' } },
      { match: '+chat-members-list', body: { users: [{ openDingtalkId: 'oidA0001', name: '示例甲' }], bots: [], complete: true, hasMore: false, partial: false, failedCount: 0, failures: [] } },
      { match: 'contact user search', body: { success: true, result: [{ userId: 'u_demo_1', name: '示例甲', openDingTalkId: 'oidA0001' }] } },
    ]);
    const env = { ...process.env, DWS_HUB_DB: dbPath };

    const c1 = capture(env);
    expect(await runResolve(['group', '--query', '示例群甲', '--json', '--bin', f.bin], c1.io)).toBe(0);
    expect(existsSync(dbPath)).toBe(false);

    const c2 = capture(env);
    expect(await runResolve(['user', '--query', '示例甲', '--group', '示例群甲', '--json', '--bin', f.bin], c2.io)).toBe(0);
    expect(existsSync(dbPath)).toBe(false);

    const c3 = capture(env);
    expect(await runReadMembers(['--group', 'cid_demo_g1', '--json', '--bin', f.bin], c3.io)).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
  });
});
