---
id: replication-fast-clone
name: Fast Clone Replication Reference
description: 可选的复刻方法与多版本试验参考：锁骨架、换内容、按需做提示词自检；不把剪映草稿、固定镜头或模型时长写成普遍义务。
scope: replication
version: 2
platforms: [tiktok, youtube_shorts]
stages: [warmup, limited, selling, scaling]
---

# Fast Clone 可选方法

> 这是可选的方法参考，不是强制流程。是否复刻、用哪些镜头、是否导出可编辑草稿，都取决于当前任务的执行契约和验收条件。

## 一个可试的骨架
- 如有 Benchmark 分镜，可参考它的开场结构、镜头节奏与情绪转折，抽取可验证的结构假设；不要照搬竞品画面、音乐或品牌元素。
- 商品主体和演示优先考虑自己的素材或可核实原图；没有相应素材时，在交付中列明缺口，或改用资料／图文等可行方法。
- 使用视觉锁定时，可记录 `must_keep`、`must_not`、`post_only`：哪些元素要保留、避免哪些元素、哪些留给后期图层。

## 提示词自检清单（可选用）
1. 主体锚定：首帧描述与参考素材是否一致？
2. 单一动作：一段是否只描述一个主要动作，避免跨场景剧情？
3. 运镜明确：是否只写一个景别和一种运镜？
4. 视觉一致：是否混入了不该生成的水印、Logo、字幕或价格卡？
5. 物理真实：是否避开易穿模、细字等高风险细节，可改用实拍或资料？
6. 时长匹配：生成段是否与分镜时长对齐，并预留剪辑余量？

这些只是自检建议，不是宿主门控；实际模型能力和限制以当前适配器/平台说明为准，并保留调用回执。

## 可检验的变体思路
同一商品可比较不同钩子、开场素材、口播结构与字幕样式。每轮记录假设、变体、观察窗口和结果；差别不大的多次重复不等于有效对照。

## 可选记录格式
```json
{
  "benchmarkId": "",
  "skuId": "",
  "hypotheses": ["开场钩子 A 比 B 更易留住观众"],
  "variants": [
    { "variantId": "V1", "hookAngle": "pain_point|contrast|demo", "source": "self_footage|verified_asset|text", "promptChecks": ["G1", "G2"] }
  ],
  "observationWindow": "见当前验收计划"
}
```
