---
id: category-toy
name: Toy & Novelty Category Playbook
description: Adult/parent gift and stress-relief ASMR framing to avoid YouTube Made-for-Kids bans, 3-second visual hook with real play demo, and IP/trademark pre-checks.
scope: category
platforms: [tiktok, youtube_shorts]
stages: [warmup, limited, selling, scaling]
---

# Toy & Novelty Category Playbook

## 适用条件
- **品类**：解压玩具、益智积木、桌游摆件、新奇特礼物（`toy` / `novelty`）
- **平台**：`tiktok`, `youtube_shorts`
- **适用阶段**：`warmup`, `limited`, `selling`, `scaling`

## 1. 受众定位红线：规避 Made-for-Kids 封禁
- **核心定位**：所有脚本文案、画面叙事与口播必须面向 **成年人 / 家长买手 / 职场解压 / 情侣与节日送礼人群**（Adult / Parent Gift & Desk Stress-Relief）。
- **明确规避儿童直接出镜或幼教口吻**：
  - 不使用“小朋友们快来玩”“宝宝最爱”等儿童直接对话台词；
  - 改为“打工人桌面解压神器”“给孩子挑周末远离手机的家长必备礼物”“送朋友绝对不踩雷的创意礼物”。
- YouTube Shorts 必须保持 `madeForKids: false`，避免丧失评论、推荐流与 Shopee 商品标签资格。

## 2. 内容结构：3 秒视觉钩子 + 真实玩法演示 + ASMR 解压音效
1. **0-3 秒强视觉/听觉钩子（3s Hook）**：
   - 开头直接给到「最爽的触发瞬间」：清脆机械咔哒声（ASMR）、一秒变形、磁吸吸附、夜光/变色反差或意外物理效果。
   - 禁止前 3 秒慢悠悠开箱或空镜头介绍。
2. **3-12 秒真实手部玩法演示（Real Play Demo）**：
   - 强制使用 `factory_footage_slot` 实拍成人手部操作：一镜展示「怎么玩、有多流畅、耐不耐摔/回弹手感」。
   - 保留真实操作原声（按压声、磁吸声、齿轮声），BGM 音量压低至不掩盖 ASMR 触发音。
3. **12-20 秒场景代入与送礼/下单理由**：
   - 展示办公桌、通勤包挂件、客厅亲子互动或礼盒包装质感，给出明确下单 CTA。

## 3. IP、商标与安全合规预检（IP / Trademark Check）
- **品牌与外观专利预检**：
  - 严禁出现未授权的迪士尼、宝可梦、三丽鸥、乐高、漫威等知名 IP 形象、角色名或擦边标签（Hashtag 同样禁止蹭 IP 词）。
  - 画面中若工厂实拍背景出现未授权包装盒或第三方品牌 Logo，必须在剪辑阶段裁切或打码，或在 `visual_lock.json` 中标记剔除。
- **安全合规声明**：
  - 含小零件、强磁铁或弹射机构的玩具，严禁展示吞咽、对眼射击等危险动作；必要时在后期字幕标注适合年龄段（如 14+ 收藏/解压摆件）。

## 4. 必做检查
- [ ] 脚本与画面定位为成年人解压或家长送礼视角，无幼教/直接面向儿童引导语。
- [ ] 前 3 秒内出现明确视觉反差或 ASMR 听觉触发点。
- [ ] 核心玩法采用真实手部实拍（`factory_footage_slot`），未用 AI 伪造不存在的物理玩法。
- [ ] 完成 IP、商标、角色名及标签词零侵权预检。
- [ ] YouTube Shorts 已确认 `madeForKids: false`。

## 5. 禁止事项
- 禁止使用任何未授权知名动漫/影视/游戏 IP 名称、图案或变体词作为标题或标签。
- 禁止用 AI 生成夸大且现实中无法实现的玩具物理效果（极易引发欺诈投诉与高退款）。
- 禁止出现儿童独自玩耍小零件或危险动作画面。

## 6. 输出格式
```json
{
  "category": "toy",
  "audienceFraming": "adult_stress_relief | parent_gift | desk_gadget",
  "madeForKidsSafe": true,
  "hookType": "asmr_sound | visual_transformation | physical_surprise",
  "realPlayDemoIncluded": true,
  "ipTrademarkCheckPassed": true
}
```
