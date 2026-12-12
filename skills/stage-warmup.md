---
id: stage-warmup
name: Account Warmup & Follower Growth Playbook
description: Warmup stage content strategy for TikTok and YouTube Shorts focused on high completion rate hooks, niche audience calibration, and follower/subscriber growth with zero product links.
scope: stage
platforms: [tiktok, youtube_shorts]
stages: [warmup]
---

# Account Warmup & Follower Growth Playbook

## 适用条件
- **适用阶段**：`warmup`（TikTok 绑店号 3-7 天冷启动 / 达人号冲粉期；YouTube Shorts 冲 YPP 500 订阅 + 3M 播放期）
- **平台**：`tiktok`, `youtube_shorts`
- **能力约束**：`canPublish: true`, **`canAttachProduct: false`**, `canSpendAds: false`

## 1. 阶段核心目标
- **只做三件事**：拉高 **前 3 秒留存**、拉高 **完播率（Completion Rate）**、校准 **垂直品类人群标签** 与 **涨粉/订阅速度**。
- **严禁硬推销与挂车**：冷启动阶段挂载商品锚点或强营销口吻会显著压低自然流量池权重，且可能触发新号风控。

## 2. 高完播涨粉脚本打法
- **结构公式（12–22 秒短平快）**：
  1. **0–3s 视觉/悬念强钩子**：反常识痛点、强解压 ASMR、前后反差对比、或"90% 人不知道的挑法/用法"。
  2. **3–12s 高密度干货/爽感演示**：用自家垂直品类的真实工厂实拍展示细节、测试对比或解压瞬间（让算法精准识别受众为鞋服/玩具目标买手，而非泛娱乐无效流量）。
  3. **最后 2–3s 互动/关注钩子（Engagement CTA）**：引导评论投票（“A 还是 B？”）、收藏防走丢或“关注看下一期实测”，**绝对不提价格与购买链接**。
- **无缝循环设计（Loopable Ending）**：结尾台词自然衔接开头第一句，拉高重复播放率（Rewatch Rate），撬动二次推流。

## 3. 运营节奏与跃迁信号
- 保持稳定日更（建议每日 1-2 条，遵守 `minPublishIntervalMin`），连续观察 3-7 天数据。
- 当 `growth_analyst` 回收数据满足跃迁门槛（如账号无违规、播放稳定破基础流量池、达人号粉丝或 YPP 指标达标）时，由 Coordinator 发起 `stage_transition` 审批卡，**经人工确认后**进入 `limited` 或 `selling` 阶段。

## 4. 必做检查
- [ ] 全片无任何商品链接、购物车引导词、价格促销信息或硬广口播。
- [ ] 画面与主题紧扣目标垂直品类（鞋服/玩具等），确保拉来的是未来可转化的精准人群。
- [ ] 前 3 秒有明确画面变化或听觉钩子，无冗长片头 Logo。
- [ ] 视频时长控制在 12-25 秒以优化完播率。

## 5. 禁止事项
- 禁止在 `warmup` 阶段尝试调用挂车或商品标签工具（护栏层将直接拦截）。
- 禁止发与目标带货品类完全无关的泛搞笑/搬运视频（会导致账号人群标签跑偏，后续带货转化率崩盘）。
- 禁止私自自动切换账号阶段，阶段跃迁必须经过 `stage_transition` 人工确认。

## 6. 输出格式
```json
{
  "stage": "warmup",
  "productLinkAttached": false,
  "targetMetrics": ["3s_retention", "completion_rate", "followers_gain"],
  "hookStyle": "curiosity | contrast | asmr | tip",
  "loopableEnding": true,
  "durationSec": 16
}
```
