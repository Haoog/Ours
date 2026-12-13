import { invalidateMomentsFeedPrefetch } from './moments-feed-cache'
import type { MomentFilters, MomentLocation, MomentMood, MomentTag } from './types'

export type FootprintVisit = {
  location: MomentLocation
  month?: string
  fromMomentDetail?: boolean
  isCurrent: () => boolean
  onSaved?: (date: string, location: MomentLocation | null) => void
}
export type CollectionTagDraft = {
  tag: MomentTag
  prefill?: { content: string; images: string[]; location: MomentLocation | null }
  isCurrent: () => boolean
}

export type AnniversaryDateDraft = {
  date: string
  location?: MomentLocation
  tag?: MomentTag
  fromRecap?: boolean
  fromMomentDetail?: boolean
  isCurrent: () => boolean
  onSaved?: (date: string) => void
}

type ComposeHandoff =
  | { kind: 'footprint'; draft: FootprintVisit }
  | { kind: 'collectionTag'; draft: CollectionTagDraft }
  | { kind: 'anniversaryDate'; draft: AnniversaryDateDraft }
let pendingComposeHandoff: { token: string; handoff: ComposeHandoff } | undefined
let composeHandoffSequence = 0

function prepareComposeHandoff(handoff: ComposeHandoff) {
  const token = String(++composeHandoffSequence)
  const pending = { token, handoff }
  pendingComposeHandoff = pending
  return {
    token,
    cancel() { if (pendingComposeHandoff === pending) pendingComposeHandoff = undefined },
  }
}

function takeComposeHandoff(token: string, kind: ComposeHandoff['kind']) {
  const pending = pendingComposeHandoff
  if (!pending || pending.token !== token || pending.handoff.kind !== kind) return undefined
  pendingComposeHandoff = undefined
  return pending.handoff.draft.isCurrent() ? pending.handoff : undefined
}

export function prepareFootprintVisit(draft: FootprintVisit) {
  return prepareComposeHandoff({ kind: 'footprint', draft })
}

export function takeFootprintVisit(token: string): FootprintVisit | undefined {
  const handoff = takeComposeHandoff(token, 'footprint')
  return handoff?.kind === 'footprint' ? handoff.draft : undefined
}

export function prepareCollectionTagDraft(draft: CollectionTagDraft) {
  return prepareComposeHandoff({ kind: 'collectionTag', draft })
}

export function takeCollectionTagDraft(token: string): CollectionTagDraft | undefined {
  const handoff = takeComposeHandoff(token, 'collectionTag')
  return handoff?.kind === 'collectionTag' ? handoff.draft : undefined
}
export function prepareAnniversaryDateDraft(draft: AnniversaryDateDraft) {
  return prepareComposeHandoff({ kind: 'anniversaryDate', draft })
}

export function takeAnniversaryDateDraft(token: string): AnniversaryDateDraft | undefined {
  const handoff = takeComposeHandoff(token, 'anniversaryDate')
  return handoff?.kind === 'anniversaryDate' ? handoff.draft : undefined
}

export interface WishFulfillDraft {
  coupleId: string
  wishId: string
  title: string
  version: number
}

const WISH_DRAFT_TTL_MS = 5 * 60_000
const FRESH_POLAROID_TTL_MS = 15_000

function captureHandoffScope() {
  // 交接只在对应功能被调用时读取会话，列表状态本身不依赖会话初始化。
  const { getSession, captureCoupleWriteSession } = require('./session') as typeof import('./session')
  const session = getSession()
  return session?.status === 'ready' && session.coupleId ? captureCoupleWriteSession() : undefined
}

function expireHandoff(cancel: () => void, ttl: number) {
  const timer = setTimeout(cancel, ttl)
  ;(timer as { unref?: () => void })?.unref?.()
  return timer
}

let wishDraft: { token: string; draft: WishFulfillDraft; isCurrent: () => boolean; cancel: () => void } | undefined

export function prepareWishFulfillDraft(draft: WishFulfillDraft) {
  const scope = captureHandoffScope()
  const token = String(++composeHandoffSequence)
  if (!scope || scope.coupleId !== draft.coupleId) return { token, cancel() {} }
  wishDraft?.cancel()
  const expiresAt = Date.now() + WISH_DRAFT_TTL_MS
  const cancel = () => {
    clearTimeout(timer)
    if (wishDraft?.token === token) wishDraft = undefined
  }
  const timer = expireHandoff(cancel, WISH_DRAFT_TTL_MS)
  wishDraft = { token, draft: { ...draft }, isCurrent: () => Date.now() < expiresAt && !!scope.getCurrent(), cancel }
  return { token, cancel }
}

export function peekWishFulfillDraft(token: string): WishFulfillDraft | undefined {
  if (!wishDraft || wishDraft.token !== token) return undefined
  if (!wishDraft.isCurrent()) {
    wishDraft.cancel()
    return undefined
  }
  return { ...wishDraft.draft }
}

export function consumeWishFulfillDraft(token: string): WishFulfillDraft | undefined {
  const draft = peekWishFulfillDraft(token)
  if (draft) wishDraft?.cancel()
  return draft
}

const freshPolaroids = new Map<string, { isCurrent: () => boolean; cancel: () => void }>()

export function markFreshPublishPolaroid(momentId: string): () => void {
  const scope = captureHandoffScope()
  if (!scope || !momentId) return () => {}
  freshPolaroids.get(momentId)?.cancel()
  const expiresAt = Date.now() + FRESH_POLAROID_TTL_MS
  const cancel = () => {
    clearTimeout(timer)
    if (freshPolaroids.get(momentId)?.cancel === cancel) freshPolaroids.delete(momentId)
  }
  const timer = expireHandoff(cancel, FRESH_POLAROID_TTL_MS)
  freshPolaroids.set(momentId, { isCurrent: () => Date.now() < expiresAt && !!scope.getCurrent(), cancel })
  return cancel
}

export function consumeFreshPublishPolaroid(momentId: string): boolean {
  const marker = freshPolaroids.get(momentId)
  if (!marker) return false
  const isCurrent = marker.isCurrent()
  marker.cancel()
  return isCurrent
}

let listStale = true
const editListeners = new Set<(momentId: string) => void>()

export function followMomentEdits(listener: (momentId: string) => void): () => void {
  editListeners.add(listener)
  return () => { editListeners.delete(listener) }
}

export function markMomentsListStale(editedMomentId?: string): void {
  listStale = true
  invalidateMomentsFeedPrefetch()
  if (editedMomentId) editListeners.forEach(listener => listener(editedMomentId))
}
export function consumeMomentsListStale(): boolean {
  const v = listStale
  listStale = false
  return v
}
export function peekMomentsListStale(): boolean { return listStale }
let savedScrollTop = 0
export type MomentsContext = {
  locationKey: string
  label: string
  mode?: 'recap' | 'search'
  authorFilter?: Exclude<MomentFilters['authorFilter'], '' | undefined>
  recapMonth?: { year: number; month: number; savedMomentId?: string }
  dateFilter?: { year: number; month?: number }
  mood?: MomentMood
  keyword?: string
  footprintReturn?: { month: string; originMonth?: string; placeId: string }
  tagBrowse?: { tag: MomentTag; sourceId: string }
  isCurrent?: () => boolean
}
type MomentsNavigation = {
  result: Promise<MomentsContext | null>
  shown: boolean
  succeeded: boolean
  handoffTimer?: ReturnType<typeof setTimeout>
}
let navigation: MomentsNavigation | null = null

export function isOpeningMomentsContext(): boolean { return navigation !== null }

type CancelMomentsNavigation = (options?: { discardStale?: boolean }) => boolean

export function openMomentsContext(context: MomentsContext, hooks?: { start?: () => void; fail?: () => void; success?: () => void }): CancelMomentsNavigation | undefined {
  if (navigation) return
  let settle!: (result: MomentsContext | null) => void
  const result = new Promise<MomentsContext | null>(resolve => { settle = resolve })
  const request: MomentsNavigation = { result, shown: false, succeeded: false }
  navigation = request
  const cancel: CancelMomentsNavigation = ({ discardStale } = {}) => {
    // 原生切页成功后，保留目标页尚未取走的有效交接。
    if (navigation !== request || (request.succeeded && !(discardStale && context.isCurrent?.() === false))) return false
    navigation = null
    if (request.handoffTimer !== undefined) clearTimeout(request.handoffTimer)
    settle(null)
    return true
  }
  const fail = () => {
    if (cancel()) hooks?.fail?.()
  }
  const succeed = () => {
    if (navigation !== request || request.succeeded) return
    request.succeeded = true
    if (request.shown) navigation = null
    else if (typeof setTimeout === 'function') {
      request.handoffTimer = setTimeout(() => {
        if (navigation === request && !request.shown) navigation = null
      }, 6000);
      (request.handoffTimer as { unref?: () => void } | undefined)?.unref?.()
    }
    settle(context)
    hooks?.success?.()
  }
  hooks?.start?.()
  try {
    wx.switchTab({
      url: '/pages/moments/moments',
      fail,
      success: succeed,
      complete: result => {
        if (result?.errMsg === 'switchTab:ok') succeed()
        else fail()
      },
    })
  } catch {
    fail()
  }
  return cancel
}

export function takeMomentsContext(): Promise<MomentsContext | null> | null {
  if (!navigation || navigation.shown) return null
  // A native Tab tap can show the page while switchTab is still pending.
  const request = navigation
  request.shown = true
  if (request.succeeded) {
    navigation = null
    if (request.handoffTimer !== undefined) clearTimeout(request.handoffTimer)
  }
  return request.result
}
export function saveMomentsScrollTop(top: number): void { savedScrollTop = Math.max(0, Math.round(top)) }
export function consumeMomentsScrollTop(): number { const v = savedScrollTop; savedScrollTop = 0; return v }
