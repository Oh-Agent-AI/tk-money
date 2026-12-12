---
id: category-apparel-footwear
name: Apparel & Footwear Category Playbook
description: Factory real-footage-first production rules for apparel and footwear across SEA TikTok and YouTube Shorts, requiring mandatory fit, texture, and sole detail shots with strict anti-distortion constraints.
scope: category
platforms: [tiktok, youtube_shorts]
stages: [warmup, limited, selling, scaling]
---

# Apparel & Footwear Category Playbook

## 适用条件
- **品类**：服装、鞋靴、箱包配饰（`apparel` / `footwear`）
- **平台**：`tiktok`, `youtube_shorts`
- **适用阶段**：`warmup`, `limited`, `selling`, `scaling`

## 1. 核心原则：工厂实拍优先（Real-Footage First）
- 鞋服类目退货率高度依赖「所见即所得」，**严禁全片纯 AI 生成替代商品本体**。
- 分镜蓝图中涉及商品主体、版型上身、鞋底防滑、面料拉扯、走线车缝的槽位，**强制标记为 `factory_footage_slot`**。
- AI 生成仅用于：
  1. 氛围开场（生活痛点/穿搭场景过渡）；
  2. 多场景背景延展（严格锁定商品首帧，不允许改动商品本体结构）；
  3. 多语言母语口播与字幕包装。

## 2. 强制必拍/必含镜头清单（Mandatory Shots）
每条鞋服带货成片（`limited` / `selling` / `scaling`）**必须至少包含以下 3 类实拍细节镜头**：
1. **版型与上身/上脚动态（Fit & Drape）**：真实模特或实拍试穿转身、走路、下蹲动作，展示垂坠感、显瘦/包脚效果与真实尺码比例。
2. **面料与材质特写（Texture & Breathability）**：近景手摸、拉扯弹性、透气网面透光或防水泼水实测镜头（≥ 1.5 秒稳定清晰）。
3. **鞋底与做工细节（Sole / Stitching Detail）**：
   - 鞋类：**必须包含鞋底防滑纹路特写 + 弯折回弹测试**（体现缓震与抓地力）。
   - 服装：**必须包含领口/袖口/拉链或内里走线特写**，打消东南亚消费者对低价货做工粗糙的顾虑。

## 3. 防畸变与视觉真实性约束（Anti-Distortion Rules）
- 严禁 AI I2V 对带有 Logo、印花、鞋带孔、纽扣、格纹面料的镜头做剧烈运镜或长时生成（极易出现文字融化、鞋带错位、手指畸变）。
- 涉及鞋服主体的 AI 镜头必须遵守：
  - 单段运动时长 ≤ 5 秒，以轻微推拉或环境光变化为主；
  - `visual_lock.json` 中将品牌标识、鞋型轮廓、主色系写入 `must_keep`，将畸变肢体、多余手指、漂浮文字写入 `must_not`；
  - 价格标签、尺码表、促销倒计时全部放入 `post_only`，由后期剪映/FFmpeg 图层叠加。

## 4. 必做检查
- [ ] `factory_footage_slot` 在成片总时长中占比 ≥ 50%（带货阶段）。
- [ ] 鞋类已包含鞋底防滑/弯折实拍特写；服装已包含面料手感/上身版型实拍。
- [ ] 全片无商品颜色偏差（与 Shopee/TikTok Shop 详情页主图一致）。
- [ ] 无 AI 导致的 Logo 扭曲、多指、鞋型变形或穿模。
- [ ] 已给出清晰尺码建议（如偏小半码/按平时尺码选）以降低退货率。

## 5. 禁止事项
- 禁止用纯文生视频凭空捏造商品外观或材质质感。
- 禁止夸大功能（如未经认证宣称“绝对防滑不摔倒”“医疗矫形鞋垫”）。
- 禁止使用竞品模特实拍片段做拼贴。

## 6. 输出格式
```json
{
  "category": "apparel_footwear",
  "mandatoryShotsCovered": {
    "fitDynamic": true,
    "textureCloseUp": true,
    "soleOrStitchingDetail": true
  },
  "factoryFootageRatio": 0.65,
  "distortionAuditPassed": true,
  "sizeGuidanceIncluded": true
}
```
