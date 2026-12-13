import { callOurs } from '../../services/cloud-api'
import { coupleId, requireSession } from '../../services/session'

export interface PartnerInvite {
  token: string
  expiresAt: number
}

export interface PartnerInviteRequest {
  requestId: string
  token: string
  baseline: string
}

export function getPartnerInviteBaseline(): Promise<{ status: 'ready'; baseline: string } | { status: 'joined' }> {
  return callOurs('getPartnerInviteBaseline', { coupleId: coupleId() })
}

export type PartnerInviteResult =
  | { status: 'created'; expiresAt: number }
  | { status: 'joined' | 'superseded' | 'expired' | 'rejected' }

export function createPartnerInvite(request: PartnerInviteRequest): Promise<PartnerInviteResult> {
  return callOurs('createPartnerInviteOnce', {
    ...request, coupleId: coupleId(), ownerOpenid: requireSession().openid,
  })
}

export class PartnerInviteValidationUnavailableError extends Error {}

export async function validatePartnerInvite(token: string): Promise<{ status: 'valid' | 'invalid' | 'joined' }> {
  try {
    return await callOurs('validatePartnerInvite', { coupleId: coupleId(), token })
  } catch (err) {
    if (err instanceof Error && 'business' in err && err.business === true &&
        err.message === '未知 action: validatePartnerInvite') {
      throw new PartnerInviteValidationUnavailableError(err.message)
    }
    throw err
  }
}
