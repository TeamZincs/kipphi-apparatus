/**
 * 时间（`TimeT` ↔ 拍数 ↔ 分数文本）的小工具。
 *
 * 实现搬到了 `@kpa/shared/time` —— 这里和 `apps/desktop/src/time.ts` 原先
 * 各存一份**内容完全相同**的副本（MD5 一致），改一处必须记得改另一处。
 * 现在两端都只是 re-export，`#/time` 这个别名保持不变。
 *
 * 测试仍在 `apps/mobile/src/time.test.ts`（它 import `./time`，经 re-export
 * 测的就是 shared 里的实现）。
 */
export * from "@kpa/shared/time";
