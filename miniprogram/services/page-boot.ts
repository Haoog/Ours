import { getAppInstance } from '../app'
import { getSession, syncSession } from './session'

/** 等待云启动完成，由仍在使用的调用方决定是否跳转。 */
export async function ensureCloudReadyState(isActive: () => boolean = () => true): Promise<'ready' | 'offline' | 'redirecting'> {
  await getAppInstance().waitBoot()
  if (!isActive()) return 'offline'
  // 页面首次进入可复用刚结束的启动结果，显式重试由调用方强制刷新。
  try { await syncSession(false) } catch {
    if (!isActive()) return 'offline'
    const cached = getSession()
    return cached?.status === 'ready' && cached.coupleId ? 'ready' : 'offline'
  }
  if (!isActive()) return 'offline'
  const session = getSession()
  if (session?.status !== 'ready' || !session.coupleId) {
    getAppInstance().redirectToSetup()
    return 'redirecting'
  }
  return 'ready'
}

export async function ensureCloudReady(isActive: () => boolean = () => true): Promise<boolean> {
  const state = await ensureCloudReadyState(isActive)
  if (!isActive()) return false
  if (state === 'offline') wx.showToast({ title: '暂时连不上，请稍后重试', icon: 'none' })
  return state === 'ready'
}

/** 分享卡片带 inviteToken 时（含热启动进 Tab 页） */
export async function handleInviteQuery(query?: Record<string, string | undefined>): Promise<void> {
  const invite = query?.inviteToken
  const app = getAppInstance()
  if (!invite) return
  await app.runBoot(invite)
  await app.waitEntryNavigation()
}

export function isDevBuild(): boolean {
  const v = getAppInstance().globalData.envVersion
  return v === 'develop' || v === 'trial'
}
