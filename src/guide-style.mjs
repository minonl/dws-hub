/**
 * dws-hub guide style —— 消息写法案例库（通用版 / 可个性化合并）。
 *
 * 由来（2026-12-09）：复盘发现「啰嗦」不是内容问题，而是**没有样本可对照**——
 * 一条消息里塞 @ + 结论 + 根因 + 版本 + 验证 + 请求 + 链接，手机上折成 6–10 行。
 * 结论：与其定「≤24 字/行」这类硬阈值，不如给几条能直接抄的案例。
 *
 * 脱敏边界：本文件只收「换个公司、换个仓库也成立」的写法。
 *   - 人名一律 同事A / 同事B；仓库 group/repo；单号 !123；域名 git.example.com
 *   - 不放任何公司名、部门名、真实链接、真实版本号
 * 个性化：个人语气/称呼/版式放 `<数据根>/style.md`（或 `DWS_HUB_STYLE` 指向的文件），
 *   `dws-hub guide style` 会把个人层接在通用案例后面，冲突以个人层为准。
 *
 * 纯静态文本 + 只读一个本地文件；不发消息、不建库。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { dataRoot } from './config.mjs';

export const BUILTIN_STYLE = `dws-hub guide style —— 消息写法：可直接抄的案例（通用版）

定位：不是硬规则，是「写得清楚的人长什么样」的样本。发送前找最接近的一条对照。
骨架：结论 / 事实在前，请求在后，链接自成一行；一行一个信息点；
      括号最多一句；客套 0–1 个（内部沟通可以没有）。

案例 1 · 状态回执（最短）
  @同事A  收到，!123 已合并
  好在：事实 + 对象；没有「好的我这边已经处理完毕」的铺垫。

案例 2 · 发布完成
  @同事A  v1.2.3 已发布（Web / 客户端）
  https://git.example.com/group/repo/-/merge_requests/123
  好在：版本 + 范围一行说完；链接不挤在句子里。

案例 3 · 请人 review
  @同事A  review 下 !123：<一句话改动>（<验证状态>）。
  https://git.example.com/group/repo/-/merge_requests/123
  好在：改什么、验到哪一步、点哪里，三件事三段。

案例 4 · 我评完了
  !123 已 LGTM，可以合并了：
  https://git.example.com/group/repo/-/merge_requests/123
  好在：对方不用点进去就知道下一步。

案例 5 · 对外回执（修复 / 上线）
  已上线（v1.2.3）：现在可以直接 <做某事>。
  麻烦再试一下，有问题随时回我。
  好在：现状 / 能做什么 / 请对方验证，三句三件事。

案例 6 · 技术回答
  检索的时候用了，回复的时候没用——回复时放进 prompt
  容易把描述带出去。
  好在：先结论，再一句原因，不展开实现。

案例 7 · 请对方做决定
  @同事A  客户想在 <列表> 支持 <能力>，你评估一下 <约束> 可以吗？
  不行的话我就按 <退路> 处理。
  好在：一个问题 + 一条退路，对方不需要再反问「所以呢」。

案例 8 · 长内容（拆单 / 分工）
  <需求> 已拆单（主单 #123）：
  · 后端 @同事A  repo#45：<做什么>
  · 前端 @同事B  repo#46：<做什么>
  建议先定 <公共契约>，其余按它对接。
  好在：一个人一行；先给结论行，再给分块。

两个反例
  ✗ 把 @ + 结论 + 原因 + 版本 + 验证 + 请求 + 链接挤进一个自然段：
    手机上会折成 6–10 行，读者找不到重点。
  ✗ 省字省到意思没了：「帮忙 lgtm，他的 review 过了不给」——对方得猜。

个性化：把个人语气/称呼/版式写到 <数据根>/style.md（或 DWS_HUB_STYLE 指定的文件），
本命令会把个人层接在后面；两者冲突时以个人层为准。
`;

/**
 * 个人风格文件路径：`DWS_HUB_STYLE` > `<数据根>/style.md`。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function personalStylePath(env = process.env) {
  return env.DWS_HUB_STYLE || join(dataRoot(env), 'style.md');
}

/**
 * 读取个人风格文件。缺文件 / 空文件 / 读失败都返回 `text: null`（不报错）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ path: string, text: string|null }}
 */
export function readPersonalStyle(env = process.env) {
  const path = personalStylePath(env);
  try {
    if (!existsSync(path)) return { path, text: null };
    if (!statSync(path).isFile()) return { path, text: null };
    const text = readFileSync(path, 'utf8').trim();
    return { path, text: text || null };
  } catch {
    return { path, text: null };
  }
}

/**
 * 渲染风格指南：通用案例 + 可选个人层。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ text: string, personal: { path: string, loaded: boolean, bytes?: number } }}
 */
export function renderStyleGuide(env = process.env) {
  const { path, text } = readPersonalStyle(env);
  if (!text) return { text: BUILTIN_STYLE, personal: { path, loaded: false } };
  return {
    text: `${BUILTIN_STYLE.trimEnd()}

—— 你的风格（${path}）——

以下个人层优先：与上面的通用案例冲突时，按这里的写法来。

${text}
`,
    personal: { path, loaded: true, bytes: Buffer.byteLength(text) },
  };
}
