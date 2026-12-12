---
id: platform-youtube-shorts
name: YouTube Shorts SEA Shopee Playbook
description: YouTube Shorts YPP thresholds (500 subs + 3M Shorts views / 3000h), SEA Shopee/Lazada native product tagging, Made-for-Kids ban, Inauthentic Content anti-template rules, Data API v3 upload quota, and Related Video bridge.
scope: platform
platforms: [youtube_shorts]
stages: [setup, warmup, limited, selling, scaling]
---

# YouTube Shorts SEA Shopee Playbook

## 适用条件
- **市场**：东南亚（SEA）跨境带货，主攻 **Shopee / Lazada** 原生商品标签（YouTube Shopping Affiliate）与独立站/长视频导流
- **平台**：`youtube_shorts`
- **适用阶段**：`setup`, `warmup`, `limited`, `selling`, `scaling`

## 1. YPP 门槛与挂品规则（SEA Shopping）
- **YouTube Partner Program（YPP）轻门槛**：
  - **500 订阅者** + 最近 90 天 **300 万次有效 Shorts 观看**（或过去 12 个月 **3,000 小时有效公开长视频观看时长**）+ 近 90 天至少 3 条有效公开上传。
  - 达到 SEA 站点 YouTube Shopping Affiliate 资格后，可在 YouTube Studio 直接挂载 **Shopee / Lazada** 商品标签。
- **未过 YPP 过渡策略（`limited` 阶段 Related Video Bridge）**：
  - Shorts 评论区外链不可点击；在未开通原生商品标签前，使用 **Related Video（关联视频）** 功能将 Shorts 引导至频道内带 Shopee/独立站说明栏链接的长视频（测评/开箱/合集），实现合规导流。

## 2. 平台红线与合规规则
- **严格禁止 Made-for-Kids（儿童向）误标**：
  - 频道与单条视频设置必须明确选择 **"No, it's not made for kids"**。
  - 一旦被系统判定或误标为 Made-for-Kids，将永久丧失商品标签、评论区互动与个性化推荐能力（玩具类目尤其必须采用成人/家长送礼或解压视角）。
- **Inauthentic Content（非原创/批量模板内容）防线**：
  - YouTube 对批量套模板、重复画面、纯幻灯片配机械 TTS 的频道执行严格去货币化（Reused / Inauthentic Content）。
  - 同一 SKU 多条 Shorts 必须在**前 3 秒画面、实拍景别、口播脚本、字幕排版与 BGM**上具备显著原创增量，严禁机械拼接。
- **Altered or Synthetic Content（AI 修改/合成内容披露）**：
  - 涉及逼真 AI 生成人物或虚构实拍场景时，在 Studio 勾选 Altered/Synthetic Content 披露项。

## 3. Data API v3 上传配额与半自动挂品流程
- **YouTube Data API v3 上传**：
  - 使用 `youtube_api_upload` 执行视频上传（默认先设为 `unlisted` 或 `private`，避免未挂品或未审核直接公开）。
  - 注意官方配额限制：单次 `videos.insert` 消耗约 **1,600 quota units**，默认项目每日配额 **10,000 units**（约 5-6 条/日），Coordinator 与 Channel Agent 必须控制日上传预算。
- **Studio 半自动商品标签（`youtube_studio_tag_product`）**：
  - Data API v3 不支持直接绑定 Shopee/Lazada Shopping 商品标签；上传完成后由 `channel_youtube` 打开 YouTube Studio 页面定位商品标签栏，预选对应 Shopee SKU 并截图。
  - 经人工 `publish_confirm` 确认标签准确与非儿童向勾选后，切换为 `public` 发布。
- **数据回收**：
  - 通过 `youtube_api_metrics`（YouTube Data API / Analytics API）拉取播放、完播、订阅增量与点击表现。

## 4. 必做检查
- [ ] 视频 `selfDeclaredMadeForKids` 显式为 `false`。
- [ ] API 每日配额余量充足（预留 `>= 1,600 units`）。
- [ ] 未过 YPP 阶段已配置 Related Video 指向含合规导流链接的承接长视频；已过 YPP 阶段已预选准确 Shopee/Lazada 商品标签。
- [ ] 视频时长 ≤ 60 秒（竖屏 9:16，1080x1920），核心卖点与工厂实拍镜头占比充足，无 Inauthentic Content 模板感。
- [ ] 公开前已通过人工审批确认。

## 5. 禁止事项
- 禁止将任何带货或玩具类 Shorts 标记为 Made-for-Kids。
- 禁止使用纯静态图文轮播或高度同质化的多条复刻视频批量灌水。
- 禁止在未确认 API 配额和隐私状态时直接上传为 `public`。
- 禁止在 Shorts 简介/评论区堆砌垃圾外链诱导违规。

## 6. 输出格式
```json
{
  "platform": "youtube_shorts",
  "stage": "warmup | limited | selling | scaling",
  "madeForKids": false,
  "syntheticContentDisclosed": true,
  "uploadVisibility": "unlisted | public",
  "relatedVideoId": null,
  "shopeeProductTag": { "enabled": false, "productQuery": "" },
  "estimatedApiQuotaUnits": 1600,
  "readyForApproval": true
}
```
