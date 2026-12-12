---
id: research-competitor-teardown
name: Competitor Video Teardown & Blueprint Contract
description: Fast Clone vs Pro Clone competitor teardown workflow, Storyboard Blueprint and visual_lock.json contract, evidence/judgment separation, and compliance boundaries.
scope: research
platforms: [tiktok, youtube_shorts]
stages: [warmup, limited, selling, scaling]
---

# Competitor Video Teardown & Blueprint Contract

## 适用条件
- **角色**：`research` Agent
- **平台**：`tiktok`, `youtube_shorts`
- **适用阶段**：`warmup`, `limited`, `selling`, `scaling`

## 1. 两档拆解模式选择（复用 `4A-creative-team` 资产）
根据 SKU 级别与测试目标选择拆解档位，严格遵循**证据层与判断层分离**原则：

### A. Fast Clone（测品快复刻 — 默认用于 A 级与 S 级测品）
- **工具链**：`video_evidence_extract`（轻量抽帧 + Whisper 字幕转写） → `fast_clone_blueprint`
- **步骤**：
  1. 提取关键帧与口播时间轴文本；
  2. 提炼「前 3 秒钩子类型 / 卖点出现顺序 / 镜头时长与切换节奏 / 评论区高频痛点」；
  3. 跳过重型 10fps 转场接触表、电影光色弧与线框重绘，直接输出轻量 `storyboard_blueprint.json` 与 `visual_lock.json`。
- **目标**：低成本、高速度完成测品骨架提取，供 `creative` 快速绑定自家实拍并派生 3-5 条变体。

### B. Pro Clone（爆品精复刻 — 仅用于已验证跑出的 S 级主推款）
- **工具链**：`video_evidence_extract`（全量证据） → `pro_clone_director_analysis`
- **证据层输入**（对齐 `4A-creative-team/learn_template` Phase 1）：
  - `semantic_beats.json`（1fps 静态帧 + 旁白对齐）
  - `transition_analyses.json`（10fps 转场宫格接触表）
  - `shot_motion_analysis.json`（5 帧镜头运动宫格）
  - `audio_fingerprint.json`（BPM、调性、场景音；若无音轨标注 `status: na` 不阻断）
- **判断层输出**：D1-D8 导演分析摘要 + 高精度 `storyboard_blueprint.json` + `visual_lock.json`。

## 2. 下游标准契约：Storyboard Blueprint & `visual_lock.json`
Research Agent 写入项目 Benchmark 时，必须同时产出以下两份结构化契约：

1. **Storyboard Blueprint（精确到秒）**：
   - 账号画像：定位、人设、品类、发布时段、挂车方式；
   - 镜头列表：每条 shot 的 `shotId`、`startSec`、`endSec`、`role`（`hook` / `pain_point` / `demo` / `proof` / `cta`）、运镜、字幕与 BGM 风格；
   - **槽位标注（Slot Assignment）**：明确标出每个 shot 是 `ai_generatable` 还是强制 **`factory_footage_slot`**（商品本体、实拍细节、真实玩法演示一律强制 `factory_footage_slot`）。
2. **`visual_lock.json`（视觉边界锁定）**：
   - `must_keep`：保留的叙事骨架、节奏时长、情绪转折与景别逻辑；
   - `must_not`：严禁 AI 生成或带入的元素（**手机截屏/App UI 外壳、原竞品品牌 Logo、水印、第三方人脸**必须写入 `must_not`）；
   - `post_only`：字幕、贴纸、价格卡、促销角标、CTA 箭头等全部留给后期剪映/FFmpeg 图层，严禁交给生图/生视频模型烧录进画面。

## 3. 必做检查
- [ ] 证据提取与分析判断分离，每个结论可回溯至具体时间戳或抽帧证据。
- [ ] 每个商品展示镜头均已明确标注为 `factory_footage_slot`。
- [ ] `visual_lock.json` 已完整填充 `must_keep` / `must_not` / `post_only`。
- [ ] 竞品原片中的平台 UI、水印、品牌标识均已列入 `must_not`。
- [ ] 提炼了至少 3 条评论区真实购买顾虑或痛点（尺码、材质、物流、实用性等）。

## 4. 禁止事项
- 只分析运营手动提交的公开主页/视频或已授权数据源，禁止对平台发起未授权大规模爬虫抓取。
- 禁止输出包含竞品原片直接裁切复用的方案；只能提炼结构、节奏与转化逻辑。
- `research` Agent 不得直接调用发布工具或账号写操作。

## 5. 输出格式
```json
{
  "cloneMode": "fast | pro",
  "accountProfile": { "positioning": "", "category": "", "postingCadence": "", "productAttachMode": "" },
  "blueprint": {
    "totalDurationSec": 18,
    "shots": [
      {
        "shotId": "S01",
        "startSec": 0,
        "endSec": 3,
        "role": "hook",
        "slotType": "factory_footage_slot | ai_generatable",
        "visualGoal": "",
        "voiceoverCue": ""
      }
    ]
  },
  "visualLock": {
    "must_keep": [],
    "must_not": ["phone_screen_ui", "competitor_logo", "platform_watermark"],
    "post_only": ["subtitles", "price_card", "cta_sticker"]
  },
  "audiencePainPoints": []
}
```
