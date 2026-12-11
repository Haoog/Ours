// Optional defaults for a disposable experience build. Keep both blank in the repository.
const trialEnv: string = ''
const trialTicket: string = ''

type MediaKind = 'image' | 'video'
type SignedRead = { url: string; expiresAt: number }
type SignedUpload = { url: string; objectId: string; formData: Record<string, string> }
type TrialResult<T> = { ok: true; data: T } | { ok: false; message: string }
type TrialCloud = Pick<typeof wx.cloud, 'callFunction'> & { init(): Promise<void> }
type TrialCloudConstructor = new (options: { resourceEnv: string }) => TrialCloud

// The repository's WeChat typings omit the environment-specific constructor.
type TrialConnection = { client: TrialCloud; ticket: string }

function enabledBuild() {
  const version = wx.getAccountInfoSync().miniProgram.envVersion
  return version === 'trial' || version === 'develop'
}

async function connectTrial(environment: string, ticket: string): Promise<TrialConnection> {
  try {
    const Cloud = (wx.cloud as typeof wx.cloud & { Cloud: TrialCloudConstructor }).Cloud
    const client = new Cloud({ resourceEnv: environment })
    await client.init()
    return { client, ticket }
  } catch {
    throw new Error('无法连接试接云环境，请检查试接配置')
  }
}

async function callTrial<T>({ client, ticket }: TrialConnection, data: Record<string, unknown>): Promise<T> {
  let result: TrialResult<T>
  try {
    const response = await client.callFunction({ name: 'cos-trial', data: { ...data, trialTicket: ticket } })
    result = response.result as TrialResult<T>
  } catch {
    throw new Error('无法连接试接云函数，请检查测试环境和部署状态')
  }
  if (!result || result.ok !== true) throw new Error(result?.message ?? '试接云函数返回异常')
  return result.data
}

function uploadFile(filePath: string, ticket: SignedUpload, onProgress: (progress: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const task = wx.uploadFile({
      url: ticket.url,
      filePath,
      name: 'file',
      formData: ticket.formData,
      timeout: 100000,
      success: response => {
        if (response.statusCode === 204) return resolve()
        const match = /<Code>([A-Za-z0-9]{1,50})<\/Code>/.exec(response.data)
        const code = match ? `，${match[1]}` : ''
        reject(new Error(`COS 上传失败（HTTP ${response.statusCode}${code}）`))
      },
      fail: result => {
        const detail = result.errMsg.replace(/https?:\/\/\S+/gi, '[网址]').replace(/(?:wxfile|file):\/\/\S+/gi, '[文件]').slice(0, 120)
        reject(new Error(`微信上传失败（${detail || '未返回原因'}）`))
      },
    })
    task.onProgressUpdate(({ progress }) => onProgress(progress))
  })
}

function extensionOf(path: string) {
  const extension = path.split('.').pop()?.toLowerCase()
  return extension === 'jpeg' ? 'jpg' : extension
}

Page({
  data: {
    ready: false,
    busy: false,
    status: '正在核对试接权限…',
    progress: -1,
    imageUrl: '',
    videoUrl: '',
    imageStatus: '',
    videoStatus: '',
    imageUploaded: false,
    videoUploaded: false,
    playbackTime: '',
  },
  active: false,
  connection: undefined as TrialConnection | undefined,
  objectIds: {} as Partial<Record<MediaKind, string>>,

  async onLoad(query) {
    const environment = query?.trialEnv ?? trialEnv
    const ticket = query?.trialTicket ?? trialTicket
    if (!enabledBuild() || !wx.cloud || !environment.trim() || ticket.length !== 64 || /[^a-f0-9]/.test(ticket)) {
      this.setData({ status: '请在开发版或体验版中使用已配置云环境和试传票据的入口。' })
      return
    }
    this.active = true
    try {
      const connection = await connectTrial(environment, ticket)
      if (!this.active) return
      await callTrial(connection, { action: 'check' })
      if (!this.active) return
      this.connection = connection
      this.setData({ ready: true, status: '成员权限已确认，可以选择测试媒体。' })
    } catch (error) {
      if (this.active) this.setData({ status: error instanceof Error ? error.message : '无法核对成员权限' })
    }
  },

  onUnload() {
    this.active = false
    this.connection = undefined
  },

  async choose(e: WechatMiniprogram.TouchEvent) {
    const kind = e.currentTarget.dataset.kind as MediaKind
    const connection = this.connection
    if (this.data.busy || !connection) return
    this.setData({ busy: true, progress: -1, status: '请选择测试文件…' })
    try {
      const file = await new Promise<WechatMiniprogram.MediaFile>((resolve, reject) => {
        wx.chooseMedia({
          count: 1,
          mediaType: [kind],
          sourceType: ['album'],
          sizeType: ['original'],
          success: result => resolve(result.tempFiles[0]),
          fail: result => reject(new Error(/cancel/i.test(result.errMsg) ? '已取消选择' : '无法读取相册，请检查微信授权')),
        })
      })
      if (!this.active) return
      const extension = extensionOf(file.tempFilePath)
      const valid = kind === 'video' ? extension === 'mp4' : extension === 'jpg' || extension === 'png'
      if (!valid) throw new Error(kind === 'video' ? '请选择 MP4 视频' : '请选择 JPG 或 PNG 图片')
      if (file.size < 1 || file.size > (kind === 'video' ? 40 : 10) * 1024 ** 2) {
        throw new Error(kind === 'video' ? '视频须在 40 MiB 内' : '图片须在 10 MiB 内')
      }
      this.setData({ status: '正在申请上传签名…' })
      const ticket = await callTrial<SignedUpload>(connection, { action: 'upload', extension, size: file.size })
      if (!this.active) return
      this.setData({ status: '正在直传 COS…', progress: 0 })
      await uploadFile(file.tempFilePath, ticket, progress => {
        if (this.active) this.setData({ progress })
      })
      if (!this.active) return
      this.objectIds[kind] = ticket.objectId
      if (kind === 'image') this.setData({ imageUploaded: true, imageUrl: '', imageStatus: '图片已上传' })
      else this.setData({ videoUploaded: true, videoUrl: '', videoStatus: '视频已上传' })
      this.setData({ status: 'COS 已确认上传，正在获取读取签名…', progress: 100 })
      await this.loadMedia(kind)
    } catch (error) {
      if (this.active) this.setData({ status: error instanceof Error ? error.message : '试接失败' })
    } finally {
      if (this.active) this.setData({ busy: false })
    }
  },

  async loadMedia(kind: MediaKind) {
    const objectId = this.objectIds[kind]
    if (!objectId || !this.connection) return
    const read = await callTrial<SignedRead>(this.connection, { action: 'read', objectId })
    if (!this.active) return
    if (kind === 'image') this.setData({ imageUrl: read.url, imageStatus: '正在从 COS 加载图片…' })
    else this.setData({ videoUrl: read.url, videoStatus: '正在从 COS 加载视频…', playbackTime: '' })
    this.setData({ status: '读取签名已签发（最长 10 分钟）。' })
  },

  async refresh(e: WechatMiniprogram.TouchEvent) {
    if (this.data.busy || !this.data.ready) return
    const kind = e.currentTarget.dataset.kind as MediaKind
    this.setData({ busy: true, progress: -1, status: '正在刷新读取签名…' })
    try {
      await this.loadMedia(kind)
    } catch (error) {
      if (this.active) this.setData({ status: error instanceof Error ? error.message : '读取签名刷新失败' })
    } finally {
      if (this.active) this.setData({ busy: false })
    }
  },

  imageLoaded() { this.setData({ imageStatus: '图片已加载，点图可全屏预览。' }) },
  imageFailed() { this.setData({ imageStatus: '图片加载失败，可以刷新读取签名。' }) },
  previewImage() {
    const url = this.data.imageUrl
    if (url) wx.previewImage({
      current: url,
      urls: [url],
      fail: () => this.setData({ imageStatus: '全屏预览打开失败，可以刷新读取签名。' }),
    })
  },
  videoLoaded() { this.setData({ videoStatus: '视频已加载。播放后拖动进度条检查能否续播。' }) },
  videoPlayed() { this.setData({ videoStatus: '视频播放中，可拖动进度条。' }) },
  videoWaiting() { this.setData({ videoStatus: '视频缓冲中…' }) },
  videoTime(e: WechatMiniprogram.CustomEvent<{ currentTime: number; duration: number }>) {
    const { currentTime, duration } = e.detail
    if (!Number.isFinite(currentTime) || !Number.isFinite(duration)) return
    const playbackTime = `${Math.floor(currentTime)} / ${Math.floor(duration)} 秒`
    if (playbackTime === this.data.playbackTime) return
    this.setData({ playbackTime })
    if (currentTime > 0 && this.data.videoStatus === '视频缓冲中…') this.videoPlayed()
  },
  videoFailed() { this.setData({ videoStatus: '视频播放失败，可以刷新签名后重试。' }) },
})

export {}
