---
id: stage-conversion
name: Conversion & Product Attachment Playbook
description: High-converting short-video script order, real-footage proof requirements, SEA localized CTA, and platform-specific product attachment rules for limited, selling, and scaling stages.
scope: stage
platforms: [tiktok, youtube_shorts]
stages: [limited, selling, scaling]
---

# Conversion & Product Attachment Playbook

## 适用条件
- **适用阶段**：`limited`, `selling`, `scaling`
- **平台**：`tiktok`, `youtube_shorts`
- **能力约束**：`canPublish: true`, `canAttachProduct: true`（`scaling` 阶段仍保持 `canSpendAds: false`，仅输出投流建议单）

## 1. 高转化带货脚本黄金顺序（Conversion Script Order）
每条带货视频（18–35 秒）按以下 4 段式结构组织，拒绝平铺直叙：
1. **0–3s 痛点/反差钩子（Hook）**：
   - 直击东南亚消费者核心痛点（如湿热闷脚、鞋底打滑、送礼没新意、办公焦虑）或给出高反差实测结果，瞬间筛选出有购买意愿的人。
2. **3–12s 卖点分层演示（Value & Demo）**：
   - 按 SKU 提炼的 Top 2 核心卖点展开（不要一次堆砌 5 个卖点），卖点出现顺序与 Benchmark 蓝图对齐。
3. **12–22s 工厂实拍信任证明（Real-Footage Proof）**：
   - **强制嵌入 `factory_footage_slot` 实拍证据**：近景质检、防滑/弯折/承重/真实玩法实测、包装发货实景或尺码上身参考，打消跨境下单顾虑。
4. **22–30s 紧迫感与明确行动指令（CTA & Product Anchor）**：
   - 明确指引点击位置：
     - **TikTok**：指向左下角橙色购物车（Yellow Basket / TikTok Shop 锚点）；
     - **YouTube Shorts（已过 YPP）**：指向屏幕内 Shopee/Lazada 原生商品标签（View Products）；
     - **YouTube Shorts（`limited` 未过 YPP）**：指引点击下方 **Related Video（关联视频）** 查看完整实测与说明栏 Shopee 链接。

## 2. 分阶段选品与放量策略
- **`limited`（限额/过渡期）**：仅投放 **S 级高毛利主推 SKU**，优先保转化率与零违规，严控差评/退货风险点。
- **`selling`（正常带货期）**：S 级持续迭代新钩子变体 + A 级 SKU 用 Fast Clone 批量测品；每日通过 `roi_attribution_report` 追踪自然 GMV 与点击率。
- **`scaling`（放量期）**：筛选完播率高且自然出单 ROAS 达标的高潜素材，由 `growth_analyst` 生成 `ads_budget_suggest` 投流建议单，提交人工审核（MVP 禁止自动执行花钱）。

## 3. 必做检查
- [ ] 脚本完整覆盖「钩子 → 卖点 → 实拍证明 → 平台专属 CTA」四段结构。
- [ ] 包含真实 `factory_footage_slot` 证据镜头，商品外观与挂车 SKU 详情页完全一致。
- [ ] CTA 指示位置与目标平台 UI 一致（TikTok 左下角购物车 vs YouTube 商品标签/关联视频）。
- [ ] 文案无夸大功效、虚假原价或平台违禁词，已通过 `compliance_vlm_audit`。
- [ ] 挂车/商品标签预填截图已提交 `publish_confirm` 人工确认。

## 4. 禁止事项
- 禁止挂 A 卖 B（视频展示商品与挂载 SKU 不一致将直接导致封店/扣分）。
- 禁止在 `limited` 阶段铺量投放未经验证的 B 级低质 SKU。
- 禁止绕过人工确认自动发布或自动开启付费投流。

## 5. 输出格式
```json
{
  "stage": "limited | selling | scaling",
  "skuId": "",
  "skuTier": "S | A",
  "scriptSegments": {
    "hookSec": [0, 3],
    "demoSec": [3, 12],
    "realFootageProofSec": [12, 22],
    "ctaSec": [22, 28]
  },
  "attachmentChannel": "tiktok_yellow_basket | youtube_shopee_tag | youtube_related_video",
  "proofFootageVerified": true
}
```
