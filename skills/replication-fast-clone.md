---
id: replication-fast-clone
name: Fast Clone Replication & Prompt Gate Playbook
description: Lock-skeleton/replace-flesh replication workflow, factory_footage_slot binding, model physical constraints (MiniMax <=5-6s motion, LTX, Seedance), G1-G6 prompt quality gates, and anti-duplication multi-variant rules.
scope: replication
platforms: [tiktok, youtube_shorts]
stages: [warmup, limited, selling, scaling]
---

# Fast Clone Replication & Prompt Gate Playbook

## 适用条件
- **角色**：`creative` Agent（配合 `compliance` 复核）
- **平台**：`tiktok`, `youtube_shorts`
- **适用阶段**：`warmup`, `limited`, `selling`, `scaling`

## 1. 核心原则：锁骨架、换血肉
- **锁骨架**：严格复用 Benchmark `storyboard_blueprint.json` 的前 3 秒钩子结构、镜头切换节奏（精确到秒）与情绪转折点。
- **换血肉**：
  1. 所有 `factory_footage_slot` **必须绑定自家工厂实拍切片或锁首帧商品原图**，严禁复用任何竞品原片帧；
  2. 全面替换为目标 SEA 市场本地母语口播、差异化 BGM、自有字体/字幕样式；
  3. 严格消费 `visual_lock.json`：`must_keep` 保留骨架，`must_not` 显式剔除（绝不生成手机 UI 外壳/竞品 Logo），`post_only` 留给后期图层叠加。

## 2. 模型物理约束（Model Physical Constraints）
调用 `i2v_slot_generate` 生成 AI 辅助槽位时，必须遵守各模型物理上限，避免畸变与废片：
- **MiniMax（Hailuo I2V）**：单段有效连续运动上限 **≤ 5-6 秒**；每段只描述 1 个主导动作 + 1 个平稳运镜，禁止在单条 Prompt 中塞入多段剧情转折或复杂手部精细交互。
- **LTX-Video / LTX-2**：优先用于 2-4 秒快节奏空镜、环境转场与高动态氛围铺垫，需提供清晰首帧图与明确主光方向以防纹理闪烁。
- **Seedance**：适用于 4-5 秒主体连贯动作与轻微人物表情/穿搭氛围展示，严禁要求模型凭空渲染小号文字或复杂商标细节。
- **通用规则**：长于 5 秒的叙事段落必须拆分为多个短 shot 拼接，严禁硬拉单段时长。

## 3. G1–G6 Prompt 质检门控（Prompt Quality Gates）
每条送入 `i2v_slot_generate` 的生成 Prompt 必须全部通过以下 6 项门控，未通过则打回重写：
- **G1 · 主体锚定（Subject Lock）**：首帧商品/主体外观、颜色、材质描述与参考图一致，无新增未授权元素。
- **G2 · 单一动作（Single Motion Budget）**：单段 ≤ 5-6 秒内仅包含 1 个可执行的物理动作，无多阶段跨场景剧情。
- **G3 · 运镜明确（Camera Grammar）**：显式声明景别与单一运镜（如 `static close-up` / `slow dolly-in` / `gentle pan left`），避免冲突运镜词。
- **G4 · 视觉锁合规（Visual Lock Clean）**：未包含 `visual_lock.must_not` 禁止项（无手机界面、水印、第三方 Logo），未把 `post_only`（字幕、价格卡、贴纸）写进生视频 Prompt。
- **G5 · 物理真实（Physics & Anatomy）**：避开极易穿模的复杂手指特写、液体高速飞溅、细密小字特写；高风险细节一律回退至 `factory_footage_slot` 实拍。
- **G6 · 时长与节奏对齐（Timeline Fit）**：生成时长与 Blueprint 中 `endSec - startSec` 精确匹配，预留 ±0.3s 剪辑余量。

## 4. 防同质多变体派生规则（Anti-Duplication Multi-Variant）
为同一 SKU 一次派生 **3–5 条差异化变体**（用于 A/B 测品及规避 TikTok/YouTube 去重与 Inauthentic Content 判定）时，每条变体必须在以下维度做实质差异化：
1. **前 3 秒钩子画面不同**（更换开场实拍切片、景别或痛点切入角度）；
2. **口播脚本与首句台词不同**（痛点型 / 反差型 / 实测对比型 / 场景送礼型）；
3. **BGM 曲目与剪辑切点微调**（不同节拍与转场节奏）；
4. **后期字幕样式与色彩 LUT 区分**，确保跨变体感知哈希（pHash/dHash）明显分离。

## 5. 必做检查
- [ ] 所有 `factory_footage_slot` 均已绑定项目素材库内的自有实拍或商品原图。
- [ ] 所有 AI 生成 Prompt 均通过 G1–G6 门控校验。
- [ ] 单段 AI 生成时长符合模型物理上限（MiniMax ≤ 5-6s）。
- [ ] 派生变体 ≥ 3 条且均已准备送交 `compliance_dedup_hash` 去重检查。

## 6. 禁止事项
- 禁止直接截取或二次混剪竞品视频画面。
- 禁止把价格标签、促销文字、字幕写入 I2V Prompt 让模型生成。
- 禁止跳过 G1–G6 质检直接批量调用高成本视频生成接口。

## 7. 输出格式
```json
{
  "benchmarkId": "",
  "skuId": "",
  "variants": [
    {
      "variantId": "V1",
      "hookAngle": "pain_point | contrast | asmr | demo",
      "slots": [
        {
          "shotId": "S01",
          "source": "factory_footage_slot | i2v_generated",
          "assetId": "",
          "model": "minimax | ltx | seedance | null",
          "durationSec": 3.0,
          "promptGatesPassed": ["G1", "G2", "G3", "G4", "G5", "G6"]
        }
      ]
    }
  ]
}
```
