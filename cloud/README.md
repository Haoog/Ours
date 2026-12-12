# 云开发部署说明

环境 ID：`cloud1-d1gg9j97ua5f7f700`（与 `miniprogram/config/env.ts` 一致）

## 1. 创建数据库集合

在云开发控制台 → **数据库** 新建集合（权限建议均为「仅云函数可读写」或「仅创建者可读写」+ 客户端只走云函数）：

| 集合 | 说明 |
|------|------|
| `couples` | 双人空间 |
| `moments` | 动态 |
| `checkins` | 每日打卡 |
| `anniversaries` | 纪念日（v0.2） |
| `rants` | 吐槽墙（v0.2） |
| `notes` | 小纸条（v0.2） |
| `moment_comments` | 动态评论（v0.2） |
| `moment_likes` | 动态爱心（v0.2） |
| `access_codes` | 管理台生成的一次性授权码 |
| `space_invites` | 双人空间第二位成员的一次性邀请 token |
| `space_memberships` | 账号绑定记录，防止同一微信账号并发绑定多个空间 |
| `admins` | 管理台管理员白名单（仅云函数读写） |

`access_codes`、`space_invites`、`space_memberships`、`admins` 建议设置为「仅云函数可读写」。邀请码只保存哈希，网页管理台不会从数据库恢复原始邀请码；生成后请立即复制并发给客户。网页会在当前管理台会话中保留最近一次生成结果，关闭提示后不再显示原始码。

### 八项黄金组合与部署位置

首页的桌边小纸条和「拾一张旧时光」、回忆的心情印章和时光胶囊、足迹首访、`memory-reel` 回忆胶卷、时光年轮年度印记，以及首页和「我们」的未赴之约共用现有业务云函数。心愿由 `cloudfunctions/ours/wishes.js` 处理，小程序入口为 `subpages/wishes/wishes`。

小程序有 12 个分包。`pages/` 下有 `moment-detail`、`compose`、`bind`，`subpages/` 下有 `curated`、`map`、`anniversaries`、`wishes`、`backup`、`lover-notes`、`picks`、`zine`，另有独立 `cos-trial`。

### 创意功能模块与数据

- 偏爱手账由 `cloudfunctions/ours/lover-notes.js` 处理，使用 `couples.loverNotes` 和 `couples.loverNoteVersion`。
- 今日签筒由 `cloudfunctions/ours/picks.js` 处理，使用 `couples.picks` 和 `couples.pickVersion`。签筒照片计入空间的媒体数量和存储字节。
- 我们的年度特刊由 `cloudfunctions/ours/annual-zine.js` 聚合现有记录。
- 多格暗房冲印机由 `pages/moment-detail/components/film-strip-sheet` 在端内生成 2、3、4、6、9 格图片。回忆胶卷和明信片移至 `subpages/curated/components/{memory-reel,postcard-sheet}`。放映厅氛围声场由回忆胶卷组件管理。
- 评论暖纸印章可选存于 `moment_comments.stampId`。创意功能复用现有数据库集合。

### 心愿、小纸条与回忆日历

- 心愿存于 `couples.wishes`，清单版本存于 `couples.wishVersion`。部署后复用既有集合和索引。调用 `listWishes`、`addWish`、`updateWish`、`fulfillWish`、`deleteWish` 管理清单。新增可传 `wishId` 幂等重试，更新、赴约和删除传清单 `version`。每空间最多 120 条，已赴约的心愿可关联回忆封面。
- 首页桌边小纸条调用 `getLatestNote`。云端并发读取收件人的最近 20 条未读与空间最新一条纸条，未读达到 20 条时补查总数。集合缺失时返回空结果。`sendNote` 限 120 字，可传 `requestId` 幂等重试。
- `addMoment` 和 `updateMoment` 支持可选心情印章 `moments.mood`。`addMoment` 可传未来 20 年内的 `moments.unlockDate`（请求字段 `unlockDate`）（北京时间的 `YYYY-MM-DD`），作者可在到期前修改或清空。服务端在解锁日前隐藏正文、地点和媒体，并拒绝点赞、留言和加入共编合辑。`listMoments` 支持八种 `mood` 和布尔 `capsuleOnly` 筛选。`getCapsuleSummary` 返回待解锁数量、最近待解锁和今日解锁的条目。备份范围含锁定胶囊时，解锁后可重新发起。
- `getYearHeatmap` 基于已建的回忆发生日索引分批聚合，`year` 可取 1970–2100，省略时用北京时间当年。返回回忆总数、活跃天数、最长连续记录天数和有回忆或纪念日的日期。每年纪念日从原始年份起标注，2 月 29 日在非闰年按 2 月 28 日显示。

### 建议索引（重要：消除全表扫描）

本应用按「双人空间」多租户：几乎所有查询都带 `coupleId`。**只要每个集合都建 `coupleId` 复合索引，按空间聚合的查询就只扫描本空间文档，而非整张集合表**，这就是这里所说的「去全表扫描」。索引在云开发控制台「数据库 → 集合 → 索引管理」新建（代码无法创建索引）。

按实际查询模式（`where` 字段在前、`orderBy` 字段在后，方向需一致）建议：

| 集合 | 索引字段（顺序/方向） | 命中的查询 |
|------|----------------------|-----------|
| `couples` | `memberA.openid`(单字段) | 登录态查找本人空间 |
| `couples` | `memberB.openid`(单字段) | 同上（对方） |
| `couples` | `createdAt`↓ + `_id`↓ | 管理台空间列表 |
| `moments` | `coupleId`↑ + `sortAt`↓ | 时间轴分页、那年今日、合辑、地图、相邻导航 |
| `moments` | `coupleId`↑ + `_id`↑ | 历史记录迁移、备份和清理的稳定分页 |
| `moments` | `coupleId`↑ + `kind`↑ + `_id`↑ | 地图、合辑按回忆类型过滤后稳定分页。地图另筛选坐标字段存在，仍在函数内校验坐标 |
| `moments` | `coupleId`↑ + `tag`↑ + `sortAt`↓ | 标签筛选分页 |
| `moments` | `coupleId`↑ + `kind`↑ | `getMomentsBriefStats` 计数、系统卡判定 |
| `moments` | `coupleId`↑ + `authorRole`↑ | A/B 发布数计数 |
| `moments` | `coupleId`↑ + `kind`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 当前回忆列表、按发生日的首页摘要、月份筛选与相邻导航 |
| `moments` | `coupleId`↑ + `kind`↑ + `momentDate`↑ + `_id`↑ | `getYearHeatmap` 的年度日期范围。当前读取按 `momentDate`↓ + `createdAt`↓ + `_id`↓ 分批，保留上行时间轴索引。 |
| `moments` | `coupleId`↑ + `kind`↑ + `unlockDate`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | `getCapsuleSummary` 按空间与类型限定后筛 `unlockDate` 存在，并按时间轴顺序分批。所需组合以云控制台提示为准。 |
| `moments` | `coupleId`↑ + `kind`↑ + `mood`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 按心情印章筛选时间轴 |
| `moments` | `coupleId`↑ + `kind`↑ + `createdAt`↓ + `_id`↓ | 新首页按发布时间取最近记录 |
| `moments` | `coupleId`↑ + `kind`↑ + `tag`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 标签筛选 |
| `moments` | `coupleId`↑ + `kind`↑ + `location.name`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 旧版按名称筛选 |
| `moments` | `coupleId`↑ + `kind`↑ + `locationKey`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 地点及地点合辑游标，含历史名称组 |
| `moments` | `coupleId`↑ + `kind`↑ + `locationKey`↑ + `tag`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 地点与标签交集的游标及相邻导航 |
| `moments` | `coupleId`↑ + `kind`↑ + `hasImage`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 图片游标，含实况 |
| `moments` | `coupleId`↑ + `kind`↑ + `hasVoice`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 语音游标 |
| `moments` | `coupleId`↑ + `kind`↑ + `hasVideo`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 视频游标，含无封面视频 |
| `moments` | `coupleId`↑ + `kind`↑ + `authorOpenid`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 按作者筛选回忆及相邻导航 |
| `moments` | `coupleId`↑ + `kind`↑ + `authorRole`↑ | A/B 回忆数计数 |
| `moments` | `coupleId`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 不区分回忆类型的按日期读取 |
| `moments`、`moment_comments`、`anniversaries` | `deletedRequestScope`↑（稀疏） | 按空间哈希清理删除回执 |
| `moments` | `coupleId`↑ + `kind`↑ + `hasLivePhoto`↑ + `momentDate`↓ + `createdAt`↓ + `_id`↓ | 实况游标 |
| `checkins` | `coupleId`↑ + `date`↑ | 当日签到、月历区间查询 |
| `checkins` | `coupleId`↑ + `date`↑ + `_id`↑ | 月历和备份的稳定分页（以控制台提示为准） |
| `checkins` | `coupleId`↑ + `date`↑ + `openid`↑ | 判断本人当日是否已签 |
| `moment_comments` | `coupleId`↑ + `momentId`↑ + `createdAt`↑ + `_id`↑ | 详情评论按时间和 ID 翻页 |
| `moment_comments` | `coupleId`↑ + `momentId`↑ | 列表评论按回忆聚合计数，匹配 `momentId in [...]` |
| `moment_comments` | `coupleId`↑ + `momentId`↑ + `_id`↑ | 列表评论聚合失败后的明细分页 |
| `moment_likes` | `coupleId`↑ + `momentId`↑ | 列表爱心按回忆聚合，匹配 `momentId in [...]` |
| `moment_likes` | `coupleId`↑ + `momentId`↑ + `_id`↑ | 点赞详情及列表聚合失败后的明细分页 |
| `moment_likes` | `coupleId`↑ + `momentId`↑ + `openid`↑ | 判断本人是否已赞 |
| `anniversaries` | `coupleId`↑ + `date`↑ | 纪念日列表（按日期升序） |
| `anniversaries` | `coupleId`↑ + `_id`↑ | 纪念日稳定分页 |
| `rants` | `coupleId`↑ + `createdAt`↓ | 吐槽墙列表（未建索引时云函数内存兜底排序） |
| `notes` | `coupleId`↑ + `createdAt`↓ | 小纸条列表与双方最新一条 |
| `notes` | `coupleId`↑ + `toRole`↑ + `readAt`↑ + `createdAt`↓ | 当前收件人的未读列表和计数。排序索引缺失时在云函数内分页后排序。 |
| `access_codes` | `createdAt`↓、`codeHash`（单字段） | 管理台列表、兑换邀请码 |
| `space_invites` | `tokenHash`（单字段）、`coupleId`↑ | 第二位成员兑换邀请链接 |
| `space_memberships` | `coupleId`↑ | 删除空间时清理账号绑定 |
| `admins` | `uid`（单字段）、`openid`（单字段） | 管理台身份校验 |

备份和清理也会按 `coupleId`、`_id` 读取 `rants`、`notes`、`moment_comments`、`moment_likes`、`checkins`；如果云开发控制台提示缺少索引，为对应集合补充 `coupleId`↑ + `_id`↑。不同云数据库版本的索引要求可能有差异，以实际报错提示为准。

> 地图和合辑使用 `coupleId + kind + _id` 分页投影。地图下推坐标字段存在判断，坐标类型、范围和历史字符串仍由云函数校验。
>
> 新首页通过 `recentPreviewOrder: 'published'` 请求发布顺序。更新 `ours` 前在 `moments` 建立上表的发布时间索引。按发生日的时间线索引和不含 `kind` 的备份索引无法覆盖这组查询条件和排序。云端先读历史数据库 Date，再读毫秒数，各取最多 `limit` 条，按发布时间和 `_id` 降序合并。首页传 `limit: 5`。聚合失败后同序改用字段投影。合并后并行读取发生日首条和签名封面，每张卡最多签一个封面。确认缺索引或无可靠发布时间时，用现有发生日排序并返回 `recentPreviewOrder: 'occurred'`。有可靠发布时间的记录参与发布预览，未知发布时间的历史记录仍可从时间线查看。旧云回包无标记时首页沿用发生日展示。首页查询无需触发历史时间迁移。索引命中与缺索引错误以测试云实测为准。

> 列表互动先按当前页回忆 ID 分批聚合，直接以现有 `moment_comments`、`moment_likes` 为数据源。评论新增/删除和点赞写入继续走原入口，无需补历史数据或维护额外计数。聚合失败时记录警告并回到原明细分页，同一批次可能多一次失败请求，两条路径都失败时保留原降级状态。聚合减少传给云函数的文档，数据库内部扫描量、计费和索引命中以目标云环境实测为准。

详情聚合 `getMomentDetail` 返回 `moment`、`signedMediaUrls`，以及按请求读取的 `comments`、`likes` 和 `neighbors`。缺失或不属于当前空间的回忆返回 `{ moment: null }`。`commentLimit: 0` 省略留言，`includeLikes: false` 省略点赞，`includeNeighbors: true` 读取相邻记录。`getCollectionCovers` 使用 `signUrls: true` 时在 `src` 返回已签名的封面链接，并在 `fileID` 返回该链接对应的云文件 ID。签名失败时 `src` 保留原值。

## 2. 部署云函数

升级前先创建 `space_memberships` 集合及其索引，设为仅云函数可读写；已存在的空间无需手工回填。请同时更新两个云函数，让新建、加入和删除空间使用同一套绑定规则。

回忆、评论和纪念日的删除回执留在原集合及原文档 ID 下，保存 `deletedRequestScope` 空间哈希，省略 `coupleId` 和原内容。清理查询可使用上表建议的稀疏索引。保留这些文档，避免仍可重试的旧请求编号再次写入。先升级 `ours`，再发布小程序，让新版删除确认的字段比较生效。升级前已物理删除的记录无法补出原回执。

1. 微信开发者工具 → 右键 `cloudfunctions/ours` → **上传并部署：云端安装依赖**
2. 首次需在该目录执行 `npm install`（工具可自动安装）
3. 右键 `cloudfunctions/admin-api` → **上传并部署：云端安装依赖**。这个函数只接受已登录且存在于 `admins` 集合的网页账号；若管理台需要统计历史媒体文件大小，建议将该函数的执行超时设为至少 15 秒。

2026-10-13 更新：先部署 `ours` 与 `admin-api`，再发布新版小程序。`ours` 使用 Node.js 18 或以上，建议 512 MB 内存、120 秒超时，以支持媒体备份分卷；上线前须在实际云函数部署配置中设置并核实超时不超过 600 秒。本仓库没有经验证可强制该设置的部署配置；离线测试无法验证云端实际超时和超时后的终止行为，上线后还须检查云端配置并验证超时强制终止。空间操作租约和备份清理宽限均为 15 分钟，依赖云函数在超时后停止执行以及各实例时钟基本同步。部署时需云端安装新增的 `archiver` 依赖。

列表游标按 `momentDate`、`createdAt`、`_id` 降序。旧空间首次使用游标、查询同日回忆或相邻回忆时，按 `coupleId + kind + _id` 分批读取发布时间，将有效 `Date` 转为毫秒数，将空字符串、缺失和无效值归入 `null`。未知发布时间共享游标 `Number.MIN_SAFE_INTEGER`，并按 ID 续页。回填完成后记录空间迁移版本并递增 `timelineVersion`。后续分页使用上表的排序与筛选索引。旧记录日期回填使用 `coupleId + _id`。日期无可靠来源时存为 `0000-00-00`，仅在未限定发生日期的查询中显示。首屏传 `cursor: null`，续页传 `nextCursor`，直到 `hasMore` 为假。旧客户端省略 `cursor` 时仍可传 `skip`。地点和媒体筛选在数据库按归一地点键或媒体标记匹配，续页读取至多 `limit + 1` 条记录，按需另发计数查询。地点或媒体与更多等值条件组合使用时，可按上表规则将组合条件放在排序字段之前。实际索引命中以目标云环境为准。

旧记录缺少回忆日期时会在首次查询补齐。每个空间首次按地点键或媒体筛选时，按批次回填旧记录的查询字段，并在全部回填后记录版本。中断后从仍缺字段的记录继续。地点键与足迹一致，支持旧版字符串坐标，无坐标的历史合辑用 `name:` 加地点名回退。城市统计仅包含已识别的城市，城市未知的足迹回忆条数单独返回为 `unknownCityMomentCount`。

`npm run verify:core` 检查发布去重、媒体保护、删除补偿、编辑权限、点赞重试、完整草稿和 ZIP 原文件导出。它使用本地模拟数据库，不访问线上数据。

## 3. 网页管理台

管理台是独立的 Vite 网页，不放进小程序页面。开发预览：

```bash
cd admin-web
cp .env.example .env
npm install
npm run dev
```

`.env` 中的 `VITE_CLOUD_ENV_ID` 已有当前环境 ID 默认值；正式部署前请在 CloudBase 静态网站托管中配置同名环境变量。若站点根目录配置为仓库根目录，构建命令使用 `npm --prefix admin-web install && npm --prefix admin-web run build`，输出目录为 `admin-web/dist`；也可以直接上传构建后的 `admin-web/dist`。CloudBase 静态托管支持 React/Vue/Vite 项目，具体入口见官方文档：<https://docs.cloudbase.net/hosting/introduce>。

首次初始化管理员：

1. 在 CloudBase 控制台开启「账号密码」登录，创建一个管理台账号。
2. 先打开网页管理台登录。若账号尚未授权，页面会显示当前账号的 `uid`。
3. 在数据库新建一条 `admins` 文档：`{ "uid": "网页显示的 uid", "role": "superadmin", "status": "active" }`。
4. 刷新网页即可使用「概览 / 邀请码 / 双人空间」三个模块。

网页通过 CloudBase Web SDK 调用 `admin-api` 云函数；CloudBase Web SDK 支持在浏览器中调用云函数，参考：<https://docs.cloudbase.net/api-reference/webv2/functions>。

## 4. 授权与绑定说明

- 管理员在网页「邀请码」里生成授权码，设置动态数、媒体数、存储量和到期日。
- 客户兑换后，邀请码中的额度会复制到对应 `couples.quota`；小程序发布动态、上传媒体时持续校验动态数、媒体数、单条媒体数和存储字节数。
- 客户首次打开小程序时只能看到「邀请码激活」页；没有有效邀请码不能创建空间，也不会自动加入别人的空间。
- 客户兑换邀请码后创建 `memberA` 空间；进入「我们」页生成第二位成员专属邀请链接。
- 第二位成员只能通过该邀请链接加入，一个空间最多两人，邀请链接默认 7 天有效。兼容历史数据：空间首次生成新版邀请链接之前，多个尚未失效的旧链接可能同时可用；首次生成新版链接后，仅最新链接可用。
- 管理员在网页「双人空间」里可以看到成员、授权额度、资源用量，以及该空间的全部动态和媒体。
- 网页可删除未兑换、已撤销或已过期且未绑定空间的邀请码；也可在二次确认后删除整个空间及其记录、媒体和授权记录。
- 管理台的动态、媒体和存储统计按对应空间的实际记录汇总，兼容早期空间中 `couples.usage` 未回填的情况；修改 `admin-api` 后需重新上传并部署该云函数。

## 5. 存储与额度

动态媒体路径（由 `wx.cloud.uploadFile` 上传）：

- `moments/{coupleId}/images/*` — 照片（额度由邀请码决定，可多次添加）
- `moments/{coupleId}/videos/*` — 视频或实况配对视频（实况封面在 images）
- `moments/{coupleId}/voices/*` — 语音（每条最多 1 条，最长 600 秒）
- `moments/{coupleId}/picks/*` — 签筒照片，替换、移除与删空间时一起清理

动态发布成功后会登记动态数量、媒体文件数量和云函数核验的媒体实际大小；删除动态会回收对应额度。客户端传入的 `mediaBytes` 不作为限额依据，吐槽墙图片也走同一套服务端核验。旧空间在首次写入时会先按已有记录重建用量，避免历史 `usage` 缺失导致绕过上限。修改云函数后请重新**上传并部署** `ours`（`config.json` 已声明 `security.msgSecCheck` 权限，用于文本内容安全）。

### 其它行为

- `listMoments` 返回 `{ items, total, hasMore }`，默认每页 20 条（上限 50）；列表项含 `coverUrl` `commentCount` `likeCount` `likedByMe`（批量换链与聚合）
- 回忆增强 action：`searchMoments` `getOnThisDay` `getMomentsStats` `listMomentCollections` `getMomentNeighbors` `getMomentsBriefStats`
- 发布可靠性 action：`validateMoment`（上传前校验文字/日期）`cleanupUploadedFiles`（发布失败清理本次上传）`resolveMediaUrls`（客户端换链失败时云端兜底）
- 2026-10-13 已移除宠物养成、浮窗及成长奖励，旧 `couples.pet` 字段保留但不再读写；重新部署 `ours` 后生效。
- `listCheckins` 按 `year` + `month` 查询当月签到
- `deleteMoment` / `deleteRant` 在同一事务内删除记录、更新用量并登记清理任务，返回后由独立流程处理。`cleanupUploadedFiles` 每次最多登记 50 个文件，并返回已成功登记的文件。
- `seedDemoData` 默认关闭。仅在独立测试云环境为 `ours` 设置环境变量 `OURS_ENABLE_DEMO_SEED=1` 后才允许追加演示记录；正式环境保持关闭。
- 发布使用固定 `requestId`；`getPublishedMoment` 可确认结果，重试不会重复扣除额度。
- `updateMoment` 支持作者修改文字、日期、标签和地点；`setMomentLike` 写入目标点赞状态，网络重试不会再次翻转。
- 新版发布在上传前用 `registerUploadIntent` 登记云路径。建议在云端为 `ours` 配置 `OURS_UPLOAD_FILE_ID_PREFIX`，值为本环境真实媒体文件 ID 的 `cloud://环境.存储桶/` 部分，包含末尾斜线。清理器核对环境并使用这个前缀匹配尚无上传回执的文件。无法核对时保留相应任务，等待正确配置后重试。
- 成员可通过 `runMediaCleanup` 独立触发本空间内有界清理。需要定时处理无近期访问的空间时，在云环境创建用于保存游标的 `maintenance_state` 集合，为 `ours` 设置 `OURS_ENABLE_MEDIA_CLEANUP_TIMER=1`，再配置名为 `oursMediaCleanup` 的云定时触发器。先用测试空间核对 `Type=Timer` 事件、单次扫描游标、并发租约及执行日志。默认关闭定时入口。
- 「我们 → 备份回忆」通过 `startBackup` 和 `exportBackupPart` 导出记录与原媒体 ZIP。64 MiB 是规划目标，预算包含每卷的紧凑 JSON 和 ZIP 开销，大文件或未知大小文件可单独成卷。旧 v1 快照仍按每卷十个文件生成。无法核验或读取的单个媒体进入 `backup-status.json`，记录和其余可读文件仍导出。云函数以 Node.js 18+ 在临时磁盘生成 ZIP，再流式上传。实际云临时盘、超时、云存储及微信下载和分享上限需要在部署环境验证。
- ZIP 归档包含评论，可保留评论的 `stampId`。网页版导入平铺为回忆记录和支持的媒体，评论仍保留在原始 ZIP 中。偏爱手账、签筒及其照片属于在线空间数据，当前备份归档范围为回忆和既有互动记录。发布涉及字段或媒体的改动前，按[交付前对抗自检清单](../docs/交付自检清单.md)核对云导出和网页导入。
- 快照可生成新卷的期限为 24 小时。已生成卷从生成时起另有 24 小时领取期。小程序按用户和空间保存进度，可按原卷号补领缺失卷。新卷下载和待处理卷恢复均核对字节数与 SHA-256。ZIP 已落盘但进度写入失败时仍可导出，重试时校验本地文件后补写。分享成功后，仍需确认接收方已保存再主动删除本地包。
- 下载使用独立随机名 `.ours-backup-*.tmp`。操作结束清理自己的临时文件。恢复时在页面共用的备份操作锁下，每次最多检查 16 个候选，仅清理名称时间与修改时间均超过 24 小时的匹配临时文件。
- 新版小程序在新建备份、选择日期及领取批次卷前，经 `claimBackupBatch` 的只读能力探测确认备份协议，旧云需要先升级。旧小程序初次请求仍得到 `Ours-YYYY-MM-DD-N.zip` 卷名。现有快照保留各自的格式和卷名策略。
- 下载前按本批回执展示预计可迁移的纯文字、待网页预览的记录及各跳过原因的条数。ZIP 保留原始归档记录和可读媒体，媒体字节格式以网页预览为准。旧备份中的外链或本地头像会提示跳过，回忆可继续恢复。源媒体恢复后，可在快照有效期内按原卷号补齐。替代卷须完整且通过字节数、SHA-256 校验，之后才更新本机确认记录。
- 快照或 ZIP 上传后登记报错时，补偿事务检查卷回执与清理登记，并撤销本次尚有效的登记凭据。只有事务确认文件未登记后才尝试删除。登记状态无法确认时先保留上传件。确认未登记但删除失败时，写入 `mediaCleanup` 供现有清理入口重试。上传后进程崩溃、登记状态持续不明或清理记录写入失败时，仍需按云存储运维策略检查孤儿文件。
- 快照排他锁保护记录采集和暂存媒体引用。按日期备份以 `coupleId` 限定空间，分别查询发生日期和北京时间创建时间范围，按 `_id` 升序分页。按控制台提示核对或补充 `coupleId` + `momentDate` + `_id`（`moments`）、`coupleId` + `date` + `_id`（`anniversaries`、`checkins`、`notes`、`rants`）及这些集合的 `coupleId` + `createdAt` + `_id` 索引。结束日期为当天时，`moments` 还会按 `createdAt` 缺失或旧空值查找历史记录。评论与点赞按 `coupleId` + `momentId in [...]` 查询，可复用上表的 `coupleId` + `momentId` + `_id` 索引。实际索引要求及命中以云控制台为准。媒体探测、分卷规划和上传在释放排他锁后进行，普通浏览可继续。已登记快照保护媒体引用至有效期结束后的 15 分钟。快照无法读取时，仅延后依赖该快照判断引用的清理项。事务冲突、租约过期和函数超时需在实际云环境联测。旧版云函数和直接管理台操作仍可能绕过这套协调。
- v0.2 action：`listAnniversaries` `addAnniversary` `deleteAnniversary` `getNextAnniversary` `listRants` `addRant` `deleteRant` `listNotes` `sendNote` `markNoteRead` `listComments` `addComment` `deleteComment` `getMomentLikes` `toggleMomentLike` `listMapPlaces`
