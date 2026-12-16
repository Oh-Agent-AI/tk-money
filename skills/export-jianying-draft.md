---
id: export-jianying-draft
name: Optional Editable Draft Export Reference
description: 按需导出可编辑剪映/CapCut 草稿与 MP4 的可选方法；仅在任务确实要求草稿包时核验草稿结构与完整性。
scope: export
version: 2
platforms: [tiktok, youtube_shorts]
stages: [warmup, limited, selling, scaling]
---

# 可编辑草稿导出（按需方法）

> 若当前任务的显式验收条件要求可编辑草稿包，则由宿主按该版本核验并验收；只要求 MP4 时，不强制同时导出剪映/CapCut 草稿。

## 什么时候考虑双导出
- 需要在发布前继续微调价格卡、替换本地字幕、调整卡点或增删片段的项目，可以考虑同时保留可编辑草稿与标准成片。
- 没有任何要求提到草稿时，只需按当前输出契约交付；不要将额外草稿计为必需交付。

## 可选的导出参考
- 本仓库已有的可选脚本示例：`4A-creative-team/scripts/generate_capcut_draft.py`（通过已登记工具调用；是否存在与可用性以当前适配器、授权和运行时能力为准）。
- 可编辑草稿：保留主轨、素材轨、口播/BGM 轨与后期字幕/贴纸图层，便于非破坏式编辑。
- 成片：按当前契约约定的分辨率、编码与时长；常用参考是竖屏 9:16、1080×1920、30fps、H.264/AAC。
- 字幕、贴纸、价格卡等后期元素可单独留轨，避开平台互动区；安全区数值以平台最新规格核对。
- 导出文件与草稿目录落盘后，保留路径、大小、时长与 SHA-256，供审核与追溯。

## 运行时先核对
- 当前已登记的导出工具及其适配器版本；工具不存在或未验证时说明缺口，改用当前可用的方法或请求确认。
- 若任务显式要求草稿包，验收会核对真实文件、轨道结构与可读性，而不只凭 `target: both` 等声明。

## 可选记录格式
```json
{
  "requestedTarget": "mp4_only|both",
  "mp4Path": "",
  "mp4Sha256": "",
  "jianyingDraftDir": "仅在契约要求时填写",
  "resolution": "1080x1920",
  "durationMs": 18000
}
```
