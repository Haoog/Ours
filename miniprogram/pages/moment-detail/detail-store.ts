import { callOurs } from '../../services/cloud-api'
import { captureCoupleWriteSession, coupleId, requireSession } from '../../services/session'
import { isAutomaticCheckin, momentFilterPayload, type MomentListFilters } from '../../services/store'
import type {
  CommentStampId, Moment, MomentComment, MomentEditVersions, MomentFilters, MomentLikes,
  MomentNeighborPositionHint, MomentNeighbors, MomentTag,
} from '../../services/types'
import { seedCachedUrls } from '../../utils/cloud-url-cache'

export async function getMomentNeighbors(
  momentId: string,
  filters?: MomentListFilters | MomentTag,
  positionHint?: MomentNeighborPositionHint,
  options?: { fresh?: boolean },
): Promise<MomentNeighbors> {
  return callOurs<MomentNeighbors>('getMomentNeighbors', {
    ...momentFilterPayload(typeof filters === 'string' ? { tag: filters } : filters),
    coupleId: coupleId(),
    momentId,
    versioned: true,
    ...(positionHint ? { positionHint } : {}),
  }, options)
}

export interface MomentDetailSnapshot {
  moment: (Moment & { editVersions?: MomentEditVersions }) | null
  comments?: Awaited<ReturnType<typeof listCommentsPage>> | null
  likes?: MomentLikes | null
  neighbors?: MomentNeighbors | null
  signedMediaUrls?: Record<string, string>
}

// undefined means the deployed cloud predates the aggregate action.
export async function getMomentDetail(momentId: string, options?: {
  fresh?: boolean
  filters?: MomentFilters | MomentTag
  positionHint?: MomentNeighborPositionHint
  commentLimit?: number | false
  includeLikes?: boolean
  includeNeighbors?: boolean
}): Promise<MomentDetailSnapshot | undefined> {
  const session = captureCoupleWriteSession?.()
  const { fresh, filters, ...fields } = options ?? {}
  try {
    const detail = await callOurs<MomentDetailSnapshot>('getMomentDetail', {
      coupleId: coupleId(), momentId, ...fields,
      filters: momentFilterPayload(typeof filters === 'string' ? { tag: filters } : filters),
    }, { fresh })
    if (!detail || !('moment' in detail)) throw new Error('回忆详情回包无效')
    if (isAutomaticCheckin(detail.moment)) return { moment: null }
    if ((!session || session.getCurrent()) && detail.signedMediaUrls) {
      seedCachedUrls?.(Object.entries(detail.signedMediaUrls).map(([fileID, url]) => ({ fileID, url })))
    }
    return detail
  } catch (error) {
    if (error instanceof Error && 'business' in error && error.business === true &&
        error.message === '未知 action: getMomentDetail') return undefined
    throw error
  }
}

export interface CommentCursor {
  createdAt: number
  id: string
}

export async function listCommentsPage(momentId: string, cursor: CommentCursor | null, { legacyAppend = false } = {}) {
  const scope = { coupleId: coupleId(), momentId }
  try {
    return await callOurs<{ items: MomentComment[]; nextCursor: CommentCursor | null }>(
      'listCommentsPage', { ...scope, cursor },
    )
  } catch (err) {
    if ((cursor !== null && !legacyAppend) || !(err instanceof Error) || !('business' in err) || err.business !== true ||
        err.message !== '未知 action: listCommentsPage') throw err

    const items = await callOurs<MomentComment[]>('listComments', scope)
    return { items: cursor ? items.filter(comment => comment.createdAt > cursor.createdAt ||
      (comment.createdAt === cursor.createdAt && comment.id > cursor.id)) : items, nextCursor: null }
  }
}

// null 表示旧云明确不支持末页读；网络、权限等失败不回退。
export async function listLatestComments(momentId: string, cursor: CommentCursor) {
  try {
    const page = await callOurs<{ items: MomentComment[]; hasGap: boolean }>(
      'listLatestComments', { coupleId: coupleId(), momentId, cursor },
    )
    if (!Array.isArray(page?.items) || typeof page.hasGap !== 'boolean' || (page.hasGap && !page.items.length)) {
      throw new Error('最新留言回包无效')
    }
    return page
  } catch (err) {
    if (err instanceof Error && 'business' in err && err.business === true &&
        err.message === '未知 action: listLatestComments') return null
    throw err
  }
}

export async function getCommentDeleteStatus(momentId: string, commentId: string) {
  const scope = { coupleId: coupleId(), momentId, commentId }
  try {
    const result = await callOurs<{ status: 'deleted' } | { status: 'present'; comment: MomentComment }>(
      'getCommentDeleteStatus', scope, { fresh: true },
    )
    if (result?.status === 'deleted' || (result?.status === 'present' && result.comment?.id === commentId &&
        result.comment.momentId === momentId && result.comment.coupleId === scope.coupleId &&
        typeof result.comment.content === 'string' && Number.isFinite(result.comment.createdAt))) return result
    throw new Error('留言删除状态回包无效')
  } catch (err) {
    if (err instanceof Error && 'business' in err && err.business === true &&
        err.message === '未知 action: getCommentDeleteStatus') return null
    throw err
  }
}

export function commentDraftKey(momentId: string): string {
  const { openid, coupleId } = requireSession()
  return `OURS_COMMENT_DRAFT_V1:${JSON.stringify([openid, coupleId, momentId])}`
}

export async function addComment(momentId: string, content: string, requestId: string, replyToCommentId?: string,
  stampId?: CommentStampId,
): Promise<MomentComment> {
  const comment = await callOurs<MomentComment>('addCommentOnce', {
    coupleId: coupleId(), momentId, content, requestId, ...(replyToCommentId ? { replyToCommentId } : {}),
    ...(stampId ? { stampId } : {}),
  })
  if (typeof comment?.id !== 'string' || !comment.id) throw new Error('评论发送结果未确认，请重试')
  return comment
}

export async function deleteComment(commentId: string): Promise<void> {
  await callOurs('deleteComment', { coupleId: coupleId(), commentId })
}

export async function deleteMoment(momentId: string, options?: {
  canRetry?: () => boolean
  onLateDeleteMomentSuccess?: () => boolean
}): Promise<void> {
  await callOurs('deleteMoment', { coupleId: coupleId(), momentId }, options)
}
