---
id: export-jianying-draft
name: Dual Export (JianYing/CapCut Draft + FFmpeg MP4)
description: Non-destructive dual export workflow using --target both via 4A-creative-team/scripts/generate_capcut_draft.py to output both editable JianYing/CapCut multi-track drafts and publish-ready FFmpeg MP4 renders.
scope: export
platforms: [tiktok, youtube_shorts]
stages: [warmup, limited, selling, scaling]
---

# Dual Export (JianYing/CapCut Draft + FFmpeg MP4)

## 适用条件
- **角色**：`creative` Agent
- **平台**：`tiktok`, `youtube_shorts`
- **适用阶段**：`warmup`, `limited`, `selling`, `scaling`

## 1. 为什么必须双导出（`--target both`）
跨境带货运营经常需要在发布前微调价格卡、替换本地字幕文案、微调卡点或增删 1 秒工厂特写。
因此每次成片合成必须复用 `4A-creative-team/scripts/generate_capcut_draft.py`（通过工具 `export_jianying_and_ffmpeg`），**默认使用 `--target both` 同时交付**：
1. **剪映 / CapCut 可编辑草稿包（`jianying_draft`）**：保留独立视频主轨、工厂实拍切片轨、口播音轨、BGM 音轨与 `post_only` 字幕/贴纸/价格卡图层，非破坏式编辑。
2. **FFmpeg 标准成片（`generated_video` MP4）**：直接可用于 `compliance` VLM 终审以及 `channel_tiktok` / `channel_youtube` 上传发布。

## 2. 标准导出规范与参数
- **画幅与编码**：竖屏 `9:16`，分辨率 `1080x1920`，帧率 `30fps`，H.264（`libx264`）+ AAC 音频（48kHz / 128-192kbps），`yuv420p` + `+faststart` 确保移动端秒开。
- **音频响度与混音分层**：
  - 口播 / 真实操作 ASMR 原声为主导（`-14 LUFS` 左右清晰突出）；
  - BGM 自动闪避（Ducking），位于口播下方 `-16 dB ~ -20 dB`，禁止盖过人声或解压音效。
- **安全区（Safe Zones）**：
  - `post_only` 字幕、卖点角标与价格卡必须避开 TikTok 与 YouTube Shorts 右侧互动按钮区（右侧留白 ≥ 140px）与底部文案/挂车锚点区（底部留白 ≥ 380px）。
- **资产落盘与登记**：
  - 草稿目录与成片 MP4 均写入当前项目 `assetRootDir/exports/<sku_code>/<variant_id>/`；
  - 计算成片 SHA-256 哈希并登记至项目资产库（`kind: 'jianying_draft'` 与 `kind: 'generated_video'`）。

## 3. 调用参考（4A Bridge）
```bash
python C:/Users/gold3/Code/4A-creative-team/scripts/generate_capcut_draft.py \
  --timeline <timeline_manifest.json> \
  --output-dir <project_asset_root>/exports/<sku>/<variant> \
  --target both
```

## 4. 必做检查
- [ ] 同时生成了剪映/CapCut 可编辑草稿目录（含 `draft_content.json`）与可播放 MP4 成片。
- [ ] 成片规格校验通过：`1080x1920`、`30fps`、音画同步无黑帧、时长 ≤ 60 秒（Shorts 硬约束）。
- [ ] 所有 `post_only` 元素（字幕/贴纸/价格卡）位于独立轨道且处于平台安全区内。
- [ ] 草稿与成片文件路径、时长及 SHA-256 已完整记录，供 `compliance` 审核调用。

## 5. 禁止事项
- 禁止只输出压死字幕的单一 MP4 而丢弃可编辑草稿。
- 禁止在草稿中使用临时的未落盘缓存路径（所有媒体引用必须指向项目持久化 `assetRootDir`）。
- 禁止导出带有第三方工具水印的成品。

## 6. 输出格式
```json
{
  "target": "both",
  "scriptRef": "4A-creative-team/scripts/generate_capcut_draft.py",
  "mp4Path": "",
  "mp4Sha256": "",
  "jianyingDraftDir": "",
  "resolution": "1080x1920",
  "fps": 30,
  "durationMs": 18000,
  "safeZoneChecked": true
}
```
