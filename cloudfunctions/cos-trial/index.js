const cloud = require('wx-server-sdk')
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const bucket = 'qin-xiaoji-media-1433827873'
const host = `${bucket}.cos.ap-shanghai.myqcloud.com`
const origin = `https://${host}`
const appId = 'wx4b3fac269e928fe7'
const productionEnv = 'cloud1-d1gg9j97ua5f7f700'
const objectRoot = 'ours-cos-trial/v1/'
const media = {
  jpg: { type: 'image/jpeg', limit: 10 * 1024 ** 2 },
  png: { type: 'image/png', limit: 10 * 1024 ** 2 },
  mp4: { type: 'video/mp4', limit: 40 * 1024 ** 2 },
}

const error = (code, message) => ({ ok: false, code, message })
const success = data => ({ ok: true, data })
const sha1 = text => createHash('sha1').update(text).digest('hex')
const hmac = (key, text) => createHmac('sha1', key).update(text).digest('hex')

function getCredentials(env) {
  const explicit = [env.COS_TRIAL_SECRET_ID, env.COS_TRIAL_SECRET_KEY, env.COS_TRIAL_SESSION_TOKEN, env.COS_TRIAL_CREDENTIAL_EXPIRES_AT]
  const [secretId, secretKey, token, expiry] = explicit.some(Boolean)
    ? explicit : [env.TENCENTCLOUD_SECRETID, env.TENCENTCLOUD_SECRETKEY, env.TENCENTCLOUD_SESSIONTOKEN]
  const credentialExpiry = expiry === undefined ? Infinity : Number(expiry)
  if (!secretId || !secretKey || !token) return null
  if (explicit.some(Boolean) && (!Number.isSafeInteger(credentialExpiry) || credentialExpiry <= Math.floor(Date.now() / 1000) + 15)) return null
  return { secretId, secretKey, token, credentialExpiry }
}

function signingWindow(seconds, credentials) {
  const now = Math.floor(Date.now() / 1000)
  const expires = Math.min(now + seconds, Math.floor(credentials.credentialExpiry))
  return { expiresAt: expires * 1000, keyTime: `${now - 5};${expires}` }
}

function signUpload(key, format, credentials) {
  const { expiresAt, keyTime } = signingWindow(120, credentials)
  const conditions = {
    key,
    acl: 'default',
    'Content-Type': format.type,
    'Cache-Control': 'private, no-store',
    'x-cos-forbid-overwrite': 'true',
    success_action_status: '204',
    'q-sign-algorithm': 'sha1',
    'q-ak': credentials.secretId,
  }
  const policy = JSON.stringify({
    expiration: new Date(expiresAt).toISOString(),
    conditions: [
      { bucket },
      ...Object.entries(conditions).map(([name, value]) => ({ [name]: value })),
      { 'q-sign-time': keyTime },
      ['content-length-range', 1, format.limit],
    ],
  })
  const signKey = hmac(credentials.secretKey, keyTime)
  return {
    url: `${origin}/`,
    expiresAt,
    formData: {
      ...conditions,
      'q-key-time': keyTime,
      'x-cos-security-token': credentials.token,
      policy: Buffer.from(policy).toString('base64'),
      'q-signature': hmac(signKey, sha1(policy)),
    },
  }
}

function signRead(key, credentials) {
  const { expiresAt, keyTime } = signingWindow(600, credentials)
  const path = `/${key}`
  // Sign the host and path while allowing the player to choose each byte range.
  const requestHash = sha1(`get\n${path}\n\nhost=${host}\n`)
  const signature = hmac(hmac(credentials.secretKey, keyTime), `sha1\n${keyTime}\n${requestHash}\n`)
  const query = new URLSearchParams({
    'q-sign-algorithm': 'sha1',
    'q-ak': credentials.secretId,
    'q-sign-time': keyTime,
    'q-key-time': keyTime,
    'q-header-list': 'host',
    'q-url-param-list': '',
    'q-signature': signature,
    'x-cos-security-token': credentials.token,
  })
  return { url: `${origin}${path}?${query}`, expiresAt }
}

function isHexTicket(value) {
  return typeof value === 'string' && value.length === 64 && !/[^a-f0-9]/.test(value)
}

function trialTicketExpiry(env, ticket) {
  const hash = env.COS_TRIAL_TICKET_SHA256
  const expiresAt = Number(env.COS_TRIAL_TICKET_EXPIRES_AT)
  const now = Math.floor(Date.now() / 1000)
  if (!isHexTicket(hash) || !isHexTicket(ticket) || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now || expiresAt > now + 3600) return null
  const received = createHash('sha256').update(ticket).digest()
  return timingSafeEqual(received, Buffer.from(hash, 'hex')) ? expiresAt : null
}

// Use the same member lookup as ours/index.js with only the fields needed for authorization.
async function findActiveCoupleId(configuredId, openid) {
  const couples = db.collection('couples')
  const fields = { _id: true, 'memberA.openid': true, 'memberB.openid': true, status: true, expiresAt: true }
  let couple
  if (configuredId) {
    const { data } = await couples.doc(configuredId).field(fields).get()
    couple = data
  } else {
    const { data } = await couples.where(db.command.or([
      { 'memberA.openid': openid }, { 'memberB.openid': openid },
    ])).field(fields).limit(1).get()
    couple = data[0]
  }
  if (couple?.memberA?.openid !== openid && couple?.memberB?.openid !== openid) return null
  if (couple.status === 'suspended' || couple.status === 'revoked') return null
  if (couple.expiresAt && !(Number(couple.expiresAt) > Date.now())) return null
  return configuredId || couple._id
}

exports.main = async (event) => {
  try {
    const env = process.env
    const { OPENID, APPID, ENV } = cloud.getWXContext()
    const shared = ENV === productionEnv
    const configuredId = env.COS_TRIAL_COUPLE_ID
    if (env.COS_TRIAL_ENABLED !== '1' || !ENV || ENV !== env.COS_TRIAL_ENV_ID ||
        (shared ? env.COS_TRIAL_ALLOW_SHARED_ENV !== '1' : !configuredId)) {
      return error('disabled', 'COS 试接未在此环境启用')
    }
    if (typeof OPENID !== 'string' || !OPENID.trim() || APPID !== appId) {
      return error('forbidden', '仅开放给相册的有效成员')
    }
    const ticketExpiry = trialTicketExpiry(env, event?.trialTicket)
    if (!ticketExpiry) return error('ticket', '试传票据无效或已过期')
    const coupleId = await findActiveCoupleId(configuredId, OPENID)
    if (typeof coupleId !== 'string' || !coupleId) return error('forbidden', '仅开放给相册的有效成员')
    if (ticketExpiry <= Math.floor(Date.now() / 1000)) return error('ticket', '试传票据无效或已过期')
    if (event?.action === 'check') return success({})
    const credentials = getCredentials(env)
    if (!credentials) return error('credentials', '试接云函数缺少 COS 临时授权')
    credentials.credentialExpiry = Math.min(credentials.credentialExpiry, ticketExpiry)

    const identity = createHash('sha256').update(JSON.stringify([ENV, APPID, coupleId, OPENID])).digest('hex')
    const prefix = `${objectRoot}${identity}/`
    if (event?.action === 'upload') {
      const { extension, size } = event
      if (typeof extension !== 'string' || !Object.prototype.hasOwnProperty.call(media, extension) ||
          !Number.isSafeInteger(size) || size < 1 || size > media[extension].limit) {
        return error('file', '仅接受 10 MiB 内的 JPG/PNG 或 40 MiB 内的 MP4')
      }
      const objectId = `${randomBytes(16).toString('hex')}.${extension}`
      return success({ objectId, ...signUpload(prefix + objectId, media[extension], credentials) })
    }
    if (event?.action === 'read') {
      const { objectId } = event
      if (typeof objectId !== 'string' || !/^[a-f0-9]{32}\.(jpg|png|mp4)$/.test(objectId)) {
        return error('file', '无效的试接媒体编号')
      }
      return success(signRead(prefix + objectId, credentials))
    }
    return error('action', '无效的试接操作')
  } catch {
    return error('unavailable', '无法核实试接权限或生成签名，请检查试接云配置')
  }
}
