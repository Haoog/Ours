# 私有 COS 体验版试接

开发版和体验版可从独立分包 `cos-trial/trial` 冷启动。试接页使用指定环境的 `wx.cloud.Cloud` 实例调用独立函数 `cos-trial`，通过服务端授权后才开放选图和选视频。

## 部署与配置

在微信开发者工具选中目标环境，只部署 `cloudfunctions/cos-trial`，选择 **上传并部署：云端安装依赖**。使用 Node.js 16 或更高版本和微信原生云函数调用，关闭 HTTP 触发器。

| 函数环境变量 | 现有共享环境 | 隔离环境 |
| --- | --- | --- |
| `COS_TRIAL_ENABLED` | 设为 `1` 才启用 | 设为 `1` 才启用 |
| `COS_TRIAL_ENV_ID` | `cloud1-d1gg9j97ua5f7f700` | 实际隔离环境 ID |
| `COS_TRIAL_ALLOW_SHARED_ENV` | 必须设为 `1` | 留空 |
| `COS_TRIAL_COUPLE_ID` | 可选。填入时只核验该相册 | 必填，使用隔离库的测试相册 ID |
| `COS_TRIAL_TICKET_SHA256` | 票据文本的 SHA-256 小写十六进制摘要 | 同左 |
| `COS_TRIAL_TICKET_EXPIRES_AT` | 票据截止时间，Unix 秒，距当前最多 1 小时（建议 15 分钟） | 同左 |

每次试传用 `openssl rand -hex 32` 生成新的 64 位小写十六进制票据。对原始文本求 SHA-256，计算时略去末尾换行。函数配置只填摘要和截止时间。持有效票据的客户端仍须满足微信运行时 ENV 与配置一致、APPID 为 `wx4b3fac269e928fe7`、OPENID 当前属于有效相册。共享环境未设相册 ID 时，函数按运行时 OPENID 匹配 `memberA.openid` 或 `memberB.openid`，投影成员、状态、到期时间和文档 ID，最多读取一条匹配记录。`check`、`upload` 和 `read` 都执行这些校验。相册库只读，试接媒体写入私有 COS 的专用前缀。

角色在上海私有桶 `qin-xiaoji-media-1433827873` 上仅需 `name/cos:PostObject` 和 `name/cos:GetObject`，资源限制到 `qcs::cos:ap-shanghai:uid/1433827873:qin-xiaoji-media-1433827873/ours-cos-trial/v1/*`。核对桶策略和版本控制状态，`x-cos-forbid-overwrite` 依赖桶未启用版本控制。优先使用函数受限运行角色注入的 `TENCENTCLOUD_SECRETID`、`TENCENTCLOUD_SECRETKEY`、`TENCENTCLOUD_SESSIONTOKEN`。也可将受限短效 STS 注入函数的 `COS_TRIAL_SECRET_ID`、`COS_TRIAL_SECRET_KEY`、`COS_TRIAL_SESSION_TOKEN` 和 `COS_TRIAL_CREDENTIAL_EXPIRES_AT`（STS `ExpiredTime`，Unix 秒）。显式配置须四项齐全。上传和读取签名均受票据截止时间约束，显式 STS 配置还会卡在凭证截止时间。

## 体验入口

共享环境启动路径是 `cos-trial/trial?trialEnv=cloud1-d1gg9j97ua5f7f700&trialTicket=<临时票据>`。在开发者工具分开设置时，页面填 `cos-trial/trial`，启动参数填 `trialEnv=cloud1-d1gg9j97ua5f7f700&trialTicket=<临时票据>`。隔离环境替换 `trialEnv` 即可。若体验入口无法传参数，可在仓库之外的独立体验构建副本临时填写 `miniprogram/cos-trial/trial.ts` 中的 `trialEnv` 和 `trialTicket`，此时入口只填页面路径。

票据、含票据的启动链接和 STS 凭证应私下传递。禁止将它们放进仓库、项目配置文件、日志或截图。体验构建只可临时携带这次试传的票据，STS 只进入云函数配置。按已保存的 `request`、`uploadFile`、`downloadFile` 域名验证 `https://qin-xiaoji-media-1433827873.cos.ap-shanghai.myqcloud.com`，开启合法域名校验，并核对体验者资格与相册选择权限。

## 真机验收

1. 用指定相册有效成员直达试接页。上传一张不超过 10 MiB 的 JPG/PNG，看到进度、COS 回包确认和图片加载成功，然后点击图片全屏预览。
2. 上传一段不超过 40 MiB 的 H.264/AAC MP4，建议准备 30 秒以上的测试片。原生播放器加载后播放，向前、向后各拖动一次，观察页面时间跳到预期位置并继续前进。可用受控网络诊断验证同一个 GET 签名的部分读取返回 `206` 和 `Content-Range`，记录状态码即可。默认 COS 域名的媒体行为以 iOS/Android 真机结果为准。
3. 刷新图片/视频读取签名后重试。另用非成员账号直达入口，预期授权拒绝。团队做云端签名边界验收时，在私有工具中核对匿名 GET、过期签名、修改 key、修改 ACL、文件超限及同 key 重放均被 COS 拒绝。两个成员可各自上传，同一对象编号由不同成员请求时签名指向各自命名空间，不能取得另一位成员的对象。
4. 在桶中仅核对 `ours-cos-trial/v1/` 下的对象、预期大小、类型和私有属性。对象编号只存在当前试接页内存中，页面关闭后重新选择文件即可重新试接；相册记录和备份仍走原云媒体链路。当前设计允许有效成员反复发起试接，不设相册级总量，也不做内容转码或字节级格式鉴定。结束后关闭 `COS_TRIAL_ENABLED`，等待已签发的短效签名到期，管理员可按测试前缀清理测试对象。撤下体验入口即可退出试接。

参考 [腾讯 COS 小程序直传](https://cloud.tencent.com/document/product/436/34929)、[POST Object](https://cloud.tencent.com/document/product/436/14690)、[请求签名](https://cloud.tencent.com/document/product/436/7778)、[SCF 运行角色](https://www.tencentcloud.com/document/product/583/38176?lang=zh)、[微信独立分包](https://developers.weixin.qq.com/miniprogram/dev/framework/subpackages/independent.html)及[环境实例](https://developers.weixin.qq.com/miniprogram/dev/wxcloudservice/wxcloud/reference-sdk-api/init/client.init.html)。
