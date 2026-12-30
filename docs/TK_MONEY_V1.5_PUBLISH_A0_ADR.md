# ADR：受控审核、发布与 Discourse 适配（A0）

- 状态：已采纳（A1–A2 实施依据）
- 日期：2026-12-30
- 规格：Oh Agent Work V1.5+｜受控审核、发布与知识入库适配 SPEC V0.1
- 代码基线：`dev@33ed0a8b6c45e3131fc12eaddc412b96dfdcf710`（规格所写 `dev@1b77eb4` 已落后；本 ADR 按当前 `dev` 复核）
- 开工时 `SCHEMA_VERSION`：65。本工作包新增迁移 **66** `controlled_publish_v66`，实施后 `SCHEMA_VERSION = 66`

本文对照仓库真实 schema、既有批准 / 发布 / 停止 / 审计链路，给出 A1–A2 需要新增的表、列、接口与兼容差异。A3 飞书回调、A4 云端知识同步、A5 Kit 外部节点、A6 生产上线不在本工作包。

## 1. 规格基线与当前 `dev` 的差异

| 规格写法 | 当前 `dev` 实测 |
|---|---|
| 基线 `dev@1b77eb4` | `33ed0a8`：已合并 Batch 1/2、AIE 0.7.9 pin、manager 修正、task chips |
| `SCHEMA_VERSION` 未写死 | **65**（`src/utility/db/schema.ts`）。下一迁移必须是 66 |
| Platform 仅 tiktok / youtube_shorts / x / xiaohongshu | 属实。`src/shared/contracts.ts`、`platform-registry.ts` |
| 发布以人工登记为主 | 属实。`registerPublish` 写 `publish_records.source = manual_registration`，并把任务标 `done` |
| `publish_records` 去重 | 现有唯一约束是 `UNIQUE(account_track_id, platform_content_id)`，另有索引 `(platform, platform_content_id)`。**不是** connector + site namespace + externalId |
| 内容包 | `schemaVersion: 1`，类型 `text \| image_post \| short_video`，`.strict()`。旧包必须继续可解析 |
| Kit 外部效果 | `kit-catalog.ts` 对 `effect === 'external'` 一律 `EXTERNAL_EFFECT_NOT_ALLOWED`。A2 **不改** 该闸门（A5 范围） |
| 凭据 | 明文密钥走主进程 `SecretsStore`（Electron `safeStorage`）。Utility 进程当前不读发布 API Key。账号表只存 `proxy_url`，不存密钥 |
| 审批裁决 | `resolveApproval` 审计 actor 固定为 `user`。内容包人工验收要求 `actor === 'user'`。Manager 不得验收发布任务 |
| 停止 | REL-10：`getTaskUnresolvedStopBlockReason` 阻断验收、提交候选、保存内容包。外部效果未知时不得虚报完成 |

规格第 2 节列出的文件均存在，接口与上表一致。实施以当前文件为准，不按规格旧 SHA 假定。

## 2. 既有链路（单一事实来源，不得另建）

```text
内容任务 assembleContentPackage
  → 新 content_package 资产（versionNo 递增）
  → 任务进入 review
  → 可选 D5 独立质检 Q（reviewTarget / task_review_instances）
  → 用户 reviewTask 签收（actor=user）
发布任务 requestPublishApproval
  → approvals.kind = publish_confirm，绑定 account / artifact / copyHash / packageBinding
  → 用户 resolveApproval(approved)
  → 任务保持 needs_you
人工在平台发帖后 registerPublish
  → 校验有效审批、URL 主机、证据、时间
  → INSERT publish_records
  → 任务 done
```

停止：任务或 Run 带未解除的 stop block 时，发布审批、登记、内容包保存均拒绝。  
审计：`recordActivity` → `audit_logs`。  
任务完成：发布任务没有 `publish_records` 不能 `done`（`task-lifecycle.ts`）。

A1–A2 **扩展** 上述链路：文章是版本化内容包；Discourse 发布由宿主 External Effect Service 在验证回执后写入同一张 `publish_records`，再走同一完成闸门。禁止 Agent 直接 POST、自批、自写 `done`。

## 3. 需要新增或扩展的数据

### 3.1 迁移 66 `controlled_publish_v66`（幂等）

升级前备份后缀：`controlled-publish-v66`。从 schema 65 升级须保留旧项目、旧审批、旧 `publish_records`。

**新表 `publish_targets`**（账号级目标配置，密钥不入库）

| 列 | 含义 |
|---|---|
| id | 主键 |
| project_id / account_track_id | 归属；account 唯一 |
| connector_id / connector_version | 如 `discourse` / `1.0.0` |
| site_id / site_url | 站点命名空间与固定 URL |
| category_id | Discourse 类目 |
| api_username | 最小权限 API 用户名（非密钥） |
| credential_ref | 服务端凭据引用，例如 `publish:discourse:<accountTrackId>` |
| mode | `review_then_publish`（默认）。`auto_publish` 默认关闭；`target_review` 未验证前为不可用 |
| auto_publish_enabled | 整数 0 |
| target_review_capability | `unavailable`（默认）或 `verified` |
| policy_version | 策略版本 |
| created_at / updated_at | 时间戳 |

**新表 `external_effect_operations`**（外部效果操作账本，不是第二套任务状态）

| 列 | 含义 |
|---|---|
| id | 主键 |
| operation_key | 稳定键，UNIQUE |
| project_id / task_id / account_track_id / artifact_id | 绑定 |
| artifact_version / content_hash | 候选版本 |
| connector_id / site_id / category_id | 目标 |
| action | `publish` 等 |
| request_hash | 请求正文哈希 |
| attempt | 尝试次数 |
| lease_owner / lease_expires_at | 并发租约 |
| status | claimed / publishing / published / failed_before_effect / unknown / … |
| receipt_json | 已验证回执 |
| last_error | 可解释阻断或未知原因 |
| created_at / updated_at | 时间戳 |

**扩展 `publish_records`**

- `connector_id TEXT`
- `site_namespace TEXT`
- `post_id TEXT`
- `operation_key TEXT`
- `outcome TEXT`
- `artifact_version INTEGER`
- `content_hash TEXT`

唯一性：保留旧 `UNIQUE(account_track_id, platform_content_id)`。新增部分唯一索引：

```sql
CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_connector_site_external
  ON publish_records(connector_id, site_namespace, platform_content_id)
  WHERE connector_id IS NOT NULL AND site_namespace IS NOT NULL;
```

这样两个 Discourse 站点可以有相同 `topic_id` 而不冲突。

### 3.2 不新增的东西

- 不新建 Task / Approval / TaskGraph 生命周期
- 不把 Kit `EXTERNAL_EFFECT_NOT_ALLOWED` 删掉
- 不把 API Key 写入 SQLite、文章、prompt 或 renderer 可读 IPC 返回值
- 不把 `auto_publish` 或未验证的 `target_review` 打开

## 4. 文章产物契约（A1）

旧内容包保持 `schemaVersion: 1`。文章使用 **`schemaVersion: 2`，`type: 'article'`**，字段对齐规格 `ArticleCandidate`（title、summary、bodyMarkdown、categoryKey、tags、locale、jurisdictions、sources、checkedAt、attribution）。

- 解析入口仍是 `readContentPackage` / `parseContentPackage`：先识别 v1，再识别 v2。旧夹具与 CORE-04/05 测试不得失效。
- 编辑文章 = 再装配一次 → 新 `assets.versionNo` → 任务回到 `review` → `invalidatePackageApprovals` 使旧 `publish_confirm` 失效。
- 来源：`canonicalUrl` 必须是无用户信息的 HTTP(S)；`evidenceHash` 为 sha256；`permission` 不得为 `unknown` 才能装配。
- 审核：继续走任务卡 `reviewTask`（用户）和可选 D5 独立质检。发布批准继续走 `publish_confirm`，负载绑定文章版本与 `contentHash`。
- 非 `user` actor 不能签收文章、不能批准发布。

## 5. 受控发布（A2）

**External Effect Service** 是外部写入的唯一权威：

1. 读取最新任务、账号、目标、策略、审批、停止门禁  
2. 校验批准版本 / 哈希 / 站点 / 类目 / 账号  
3. 原子 claim `operation_key` + 租约  
4. 发出请求前再读一遍  
5. 调用已登记 Publisher adapter  
6. **读取** topic/post，核对作者、类目、可见性、URL 后才记 `published`  
7. 写入现有 `publish_records`（`source = platform_api`）并完成任务  

HTTP 200 本身不够。写后超时 → `unknown`，必须先对账，只有证明未发生才允许重试。

**PublisherRegistry**：`discourse@1.0.0` 为第一个 adapter。`submitForReview` 能力为 false，`target_review_capability = unavailable`。

**平台注册**：新增 `discourse`（开放，账号类型 `discourse_site`，角色 `channel_discourse`）。`owned_site` 仅注册、本轮不开放。现有四平台人工发布与回执保持不变。Discourse 发布 URL 按目标 `site_url` 校验，不把任意主帖站写进旧四平台主机名单。

**凭据**：`credential_ref` 指向宿主凭据库（utility `dataDir/publish-credentials.json`，权限 0600）。IPC 只接受写入、只返回是否已配置。测试可注入 resolver。

**默认策略**：`review_then_publish`。`auto_publish_enabled = 0`。`target_review` 在真实待审能力验证前保持 `unavailable`。

## 6. 接口

沿现有 IPC 四段：`ipc.ts` → preload → main → utility。

| 通道 | 作用 |
|---|---|
| `ade:tasks:assembleArticlePackage` | 装配文章新版本并送审 |
| `ade:publish:configureTarget` | 写入目标配置（无密钥） |
| `ade:publish:setCredential` | 写入凭据，不回传明文 |
| `ade:publish:execute` | 宿主受控发布 |
| `ade:publish:reconcile` | unknown 对账 |
| `ade:publish:listOperations` | 操作账本只读 |

Renderer 任务卡：文章编辑/来源展示、审核仍用现有验收按钮、Discourse 发布面板走 execute 而非人工填 topic id。

## 7. 测试基线（可复现）

在仓库根目录、已安装锁定依赖后：

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run check:legacy-boundary
pnpm run check:parallel-test-split
pnpm run check:ade-store-subscriptions
pnpm run check:test-timeouts
pnpm test src/utility/__tests__/core-04-content-packages.test.ts
pnpm test src/utility/__tests__/core-05-manual-publishing.test.ts
pnpm test src/utility/__tests__/db-migration-v65.test.ts
pnpm test v15-05d-d5
```

本工作包新增：

- `db-migration-v66.test.ts`：从 65 升级两次、旧发布记录保留、新表可用
- `publish-a1-article-review.test.ts`：P01、非授权成员
- `publish-a2-external-effect.test.ts`：P02、P04（含 mock/故障注入）
- `publish-a2-discourse-live.test.ts`：P03，仅当本地 Discourse 可用
- 回归：CORE-05、D5、Kit catalog、scheduler、approvals、REL-10

真实 Discourse 只允许本 VM 一次性本地实例与合成稿。测完删除。不得向真实外部站点发帖。

## 8. 明确不做

- A3 飞书 / 外部审核回调  
- A4 云端知识同步  
- A5 Kit external 节点  
- A6 生产凭据与部署  
- 合并或部署  

`target_review` 若本地实例无法证明原生待审，保持 `unavailable`，不得改公开发布来“凑合”。
