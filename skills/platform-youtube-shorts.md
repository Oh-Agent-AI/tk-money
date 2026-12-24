---
id: platform-youtube-shorts
name: YouTube Shorts SEA Shopee Playbook
description: YouTube Shorts YPP thresholds, SEA Shopee/Lazada native product tagging, Made-for-Kids ban, Inauthentic Content anti-template rules, and the implemented human-publish path.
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

## 3. 发布与数据回收（当前已实现路径）
- 审批通过后由人在 YouTube Studio 手工发布，并自行核对 Made-for-Kids、商品标签与可见性。
- 人回填发布链接和内容 ID，宿主登记发布记录。
- 指标由管家 Tool 写入（口述观测或 CSV），人不必填目标页表单。未给的字段保持未知。
- `youtube_api_upload`、`youtube_api_metrics`、`youtube_studio_tag_product` 仍是未实现备注，现在不能调用。当前没有渠道自动拉数。

## 4. 必做检查
- [ ] 视频 `selfDeclaredMadeForKids` 显式为 `false`。
- [ ] 未过 YPP 阶段已配置 Related Video 指向含合规导流链接的承接长视频；已过 YPP 阶段已预选准确 Shopee/Lazada 商品标签。
- [ ] 视频时长 ≤ 60 秒（竖屏 9:16，1080x1920），核心卖点与工厂实拍镜头占比充足，无 Inauthentic Content 模板感。
- [ ] 公开前已通过人工审批确认。
- [ ] 发布后已回填真实链接与内容 ID，再记录观测。

## 5. 禁止事项
- 禁止将任何带货或玩具类 Shorts 标记为 Made-for-Kids。
- 禁止使用纯静态图文轮播或高度同质化的多条复刻视频批量灌水。
- 禁止在未获人工审批时直接公开发布。
- 禁止在 Shorts 简介/评论区堆砌垃圾外链诱导违规。
- 禁止把未实现的 YouTube API / Studio 工具写成当前可调用能力。

## 6. 输出格式
```json
{
  "platform": "youtube_shorts",
  "stage": "warmup | limited | selling | scaling",
  "madeForKids": false,
  "syntheticContentDisclosed": true,
  "relatedVideoId": null,
  "shopeeProductTag": { "enabled": false, "productQuery": "" },
  "publishedUrl": "",
  "platformContentId": "",
  "readyForApproval": true
}
```
