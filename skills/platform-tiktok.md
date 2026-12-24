---
id: platform-tiktok
name: TikTok SEA Platform Playbook
description: Southeast Asia TikTok Shop account structure (1+4 Official/Marketing 0-follower vs Affiliate thresholds), stage transitions, AI content disclosure, and the implemented human-publish path.
scope: platform
platforms: [tiktok]
stages: [setup, warmup, limited, selling, scaling]
---

# TikTok SEA Platform Playbook

## 适用条件
- **市场**：东南亚（SEA：MY / SG / TH / VN / PH / ID），默认优先 Shopee / TikTok Shop 闭环带货
- **平台**：`tiktok`
- **适用阶段**：`setup`, `warmup`, `limited`, `selling`, `scaling`

## 1. 账号类型与挂车门槛（SEA 规则）
- **1+4 店铺绑定体系（Official + Marketing Accounts）**：
  - 1 个 Official Account + 最多 4 个 Marketing Accounts 绑定至 TikTok Shop。
  - **0 粉丝即可开通商品橱窗与视频挂车**，无需等待达人涨粉门槛。
  - 新绑店账号建议先经历 `3-7 天` `warmup` 冷启动期（纯内容测完播与标签校准），再经人工确认跃迁至 `selling`。
- **独立达人号（Affiliate Account）**：
  - 需满足平台达人挂车门槛（通常 SEA / 站点要求达到指定粉丝数及年满 18 岁；若为美区 Pilot 期则进入 `limited` 限额挂车阶段）。
  - 未达标前严格停留在 `warmup` 阶段，**禁止尝试挂车**。

## 2. 阶段定义与默认能力开关
- `setup`：仅浏览（`canBrowse: true`），完成账号登录、独立分区（`partitionId`）、住宅代理与 WebRTC 策略校验。
- `warmup`：允许发布泛兴趣/种草内容（`canPublish: true`），**禁止挂车**（`canAttachProduct: false`）。目标：完播率、互动与垂直人群标签。
- `limited`：限额挂车（`canAttachProduct: true`），仅允许挂载 S 级主推 SKU，严控违规率。
- `selling`：正常挂车与数据回收，允许 A/S 级测品与多变体放量。
- `scaling`：高潜素材进入投流建议流程（MVP 阶段仅输出投流建议单，`canSpendAds: false`，禁止自动花钱）。
- `paused`：遇到验证码、限流、违规警告时立即冻结所有写与发布操作，触发 `Needs you` 人工介入。

## 3. 发布步骤与护栏（审批后由人发布）
1. **合规门控前置**：所有成片必须先通过已实现的合规检查与人工验收。
2. **AI 内容披露（AI-Generated Content Disclosure）**：
   - 凡包含 AI 生成人像、AI 场景替换或合成口播的视频，**必须勾选 TikTok "AI-generated content" 披露标签**。
   - 严禁伪造真人实拍背书或遮挡 AI 标识。
3. **发布节奏控制**：
   - 严格遵守账号配置的 `dailyPublishLimit` 与 `minPublishIntervalMin`（默认间隔 ≥ 120 分钟），避免高频集中上传触发风控。
4. **当前已实现路径**：
   - 审批通过后由人在平台手工发布。
   - 人回填发布链接和内容 ID，宿主登记发布记录。
   - 指标由管家 Tool 写入（口述观测或 CSV），人不必填目标页表单。未给的字段保持未知。
   - `tiktok_studio_prefill`、`tiktok_studio_publish`、`tiktok_metrics_fetch` 仍是未实现备注，现在不能调用。

## 4. 必做检查
- [ ] 账号分区与代理 IP 归属地与目标 SEA 站点一致。
- [ ] 阶段能力开关核对：`warmup` 阶段确认未挂载任何商品锚点。
- [ ] AI 生成片段已开启平台 AI 内容披露开关。
- [ ] 文案与字幕符合目标站点本地语言（EN / MY / TH / VN / ID）且无违禁医疗/绝对化承诺词。
- [ ] 发布前截图已附带至审批记录。

## 5. 禁止事项
- 禁止在未获得 `publish_confirm` 人工审批时自动点击发布。
- 禁止多账号共用同一 Cookie 分区或同一出口代理导致关联封号。
- 禁止搬运竞品原片帧或未做差异化改写的同质模板视频。
- 禁止在验证码、2FA 或风控弹窗出现时尝试脚本绕过，必须立即暂停并上报 `captcha_or_2fa`。
- 禁止把未实现的 Studio / 拉数工具写成当前可调用能力。

## 6. 输出格式
```json
{
  "platform": "tiktok",
  "accountKind": "tiktok_official | tiktok_marketing | tiktok_affiliate",
  "stage": "warmup | limited | selling | scaling",
  "aiDisclosureRequired": true,
  "productAttachment": { "enabled": false, "skuId": null },
  "caption": "",
  "hashtags": [],
  "publishedUrl": "",
  "platformContentId": "",
  "readyForApproval": true
}
```
