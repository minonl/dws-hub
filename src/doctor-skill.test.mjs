import { describe, expect, test } from 'bun:test';

import { skillCopyFresh } from './doctor.mjs';

describe('doctor skill-copy', () => {
  test('旧副本（无 guide / 无多@硬闸）→ 判过期', () => {
    expect(skillCopyFresh('# dws-hub\n\n发送 / 监听 / 分派\n')).toBe(false);
  });

  test('只提到 guide 但没有硬闸 → 仍判过期', () => {
    expect(skillCopyFresh('dws-hub guide ding')).toBe(false);
  });

  test('新副本（guide + E_MENTION_BUDGET）→ 判新鲜', () => {
    expect(skillCopyFresh('dws-hub guide ding ... E_MENTION_BUDGET')).toBe(true);
  });

  test('空/缺失内容 → 过期', () => {
    expect(skillCopyFresh('')).toBe(false);
    expect(skillCopyFresh(null)).toBe(false);
  });
});
