const assert = require('node:assert/strict')
const { createHash, createHmac, randomBytes } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const trialEnv = 'isolated-test'
const bucket = 'qin-xiaoji-media-1433827873'
const host = `${bucket}.cos.ap-shanghai.myqcloud.com`
const appId = 'wx4b3fac269e928fe7'
const now = 1_800_000_000
const read = name => fs.readFileSync(path.join(root, name), 'utf8')
const plain = value => JSON.parse(JSON.stringify(value))
const sha = text => createHash('sha1').update(text).digest('hex')
const mac = (key, text) => createHmac('sha1', key).update(text).digest('hex')

const sharedEnv = 'cloud1-d1gg9j97ua5f7f700'
const trialTicket = randomBytes(32).toString('hex')

function server(environment = trialEnv) {
  const context = { ENV: environment, APPID: appId, OPENID: 'member-a' }
  const album = { _id: 'album', memberA: { openid: 'member-a' }, memberB: { openid: 'member-b' }, expiresAt: now * 1000 + 1000 }
  const env = {
    COS_TRIAL_ENABLED: '1', COS_TRIAL_ENV_ID: environment, COS_TRIAL_COUPLE_ID: 'album',
    COS_TRIAL_TICKET_SHA256: createHash('sha256').update(trialTicket).digest('hex'),
    COS_TRIAL_TICKET_EXPIRES_AT: String(now + 900),
    TENCENTCLOUD_SECRETID: 'fixture-id', TENCENTCLOUD_SECRETKEY: 'fixture-key', TENCENTCLOUD_SESSIONTOKEN: 'fixture+/=',
  }
  const state = { reads: 0, failRead: false, docIds: [], memberQueries: [] }
  const selectFields = fields => assert.deepEqual(plain(fields), {
    _id: true, 'memberA.openid': true, 'memberB.openid': true, status: true, expiresAt: true,
  })
  const get = async data => {
    state.reads++
    if (state.failRead) throw new Error('sensitive provider error')
    return { data }
  }
  const sdk = {
    DYNAMIC_CURRENT_ENV: Symbol('current environment'),
    init(options) { assert.equal(options.env, sdk.DYNAMIC_CURRENT_ENV) },
    getWXContext: () => context,
    database: () => ({
      command: { or: conditions => ({ or: conditions }) },
      collection(name) {
        assert.equal(name, 'couples')
        return {
          doc(id) {
            state.docIds.push(id)
            assert.equal(id, album._id)
            return { field(fields) {
              selectFields(fields)
              return { get: () => get(album) }
            } }
          },
          where(query) {
            state.memberQueries.push(plain(query))
            assert.deepEqual(plain(query), { or: [
              { 'memberA.openid': context.OPENID }, { 'memberB.openid': context.OPENID },
            ] })
            return { field(fields) {
              selectFields(fields)
              return { limit(count) {
                assert.equal(count, 1)
                const matches = [album.memberA.openid, album.memberB.openid].includes(context.OPENID)
                return { get: () => get(matches ? [album] : []) }
              } }
            } }
          },
        }
      },
    }),
  }
  const exports = {}
  vm.runInNewContext(read('cloudfunctions/cos-trial/index.js'), {
    exports, Buffer, URLSearchParams, Date: class extends Date { static now() { return now * 1000 } },
    process: { env }, require: name => name === 'wx-server-sdk' ? sdk : require(name),
  })
  return { context, album, env, state, call: event => exports.main({ trialTicket, ...event }) }
}

const upload = { action: 'upload', extension: 'mp4', size: 200 }

test('server requires the configured isolated environment and verified active member on each call', async () => {
  const { call, context, album, env, state } = server()
  env.COS_TRIAL_ENABLED = '0'
  assert.equal((await call(upload)).code, 'disabled')
  env.COS_TRIAL_ENABLED = '1'
  context.ENV = env.COS_TRIAL_ENV_ID = 'cloud1-d1gg9j97ua5f7f700'
  assert.equal((await call(upload)).code, 'disabled')
  context.ENV = 'other-env'
  env.COS_TRIAL_ENV_ID = trialEnv
  assert.equal((await call(upload)).code, 'disabled')
  context.ENV = trialEnv
  context.APPID = 'other-app'
  assert.equal((await call(upload)).code, 'forbidden')
  assert.equal(state.reads, 0)
  context.APPID = appId
  context.OPENID = 'stranger'
  assert.equal((await call({ ...upload, openid: 'member-a', coupleId: 'album' })).code, 'forbidden')
  context.OPENID = 'member-a'
  const ticket = await call({ ...upload, coupleId: 'other-album' })
  assert(ticket.ok)
  for (const status of ['suspended', 'revoked']) {
    album.status = status
    assert.equal((await call({ action: 'read', objectId: ticket.data.objectId })).code, 'forbidden')
  }
  album.status = 'active'
  album.expiresAt = now * 1000
  assert.equal((await call(upload)).code, 'forbidden')
  album.expiresAt = 0
  state.failRead = true
  assert.equal((await call(upload)).code, 'unavailable')
  assert(!JSON.stringify(await call(upload)).includes('sensitive provider error'))
})

test('shared mode requires explicit opt-in and a valid short-lived ticket before any album read', async () => {
  const { call, context, album, env, state } = server(sharedEnv)
  delete env.COS_TRIAL_COUPLE_ID
  assert.equal((await call(upload)).code, 'disabled')
  env.COS_TRIAL_ALLOW_SHARED_ENV = '1'
  env.COS_TRIAL_ENV_ID = trialEnv
  assert.equal((await call(upload)).code, 'disabled')
  env.COS_TRIAL_ENV_ID = sharedEnv
  for (const candidate of [undefined, 'bad', randomBytes(32).toString('hex')]) {
    assert.equal((await call({ ...upload, trialTicket: candidate })).code, 'ticket')
  }
  for (const expiry of ['', now, now + 3601]) {
    env.COS_TRIAL_TICKET_EXPIRES_AT = String(expiry)
    assert.equal((await call(upload)).code, 'ticket')
  }
  env.COS_TRIAL_TICKET_EXPIRES_AT = String(now + 60)
  const hash = env.COS_TRIAL_TICKET_SHA256
  delete env.COS_TRIAL_TICKET_SHA256
  assert.equal((await call(upload)).code, 'ticket')
  env.COS_TRIAL_TICKET_SHA256 = hash
  context.OPENID = ''
  assert.equal((await call({ ...upload, OPENID: 'member-a' })).code, 'forbidden')
  assert.equal(state.reads, 0)
  context.OPENID = 'stranger'
  assert.equal((await call({ ...upload, OPENID: 'member-a', coupleId: 'album' })).code, 'forbidden')
  assert.deepEqual(state.memberQueries, [{ or: [{ 'memberA.openid': 'stranger' }, { 'memberB.openid': 'stranger' }] }])
  context.OPENID = 'member-b'
  assert((await call({ action: 'check' })).ok)
  const { data } = await call({ ...upload, coupleId: 'other-album' })
  const scope = createHash('sha256').update(JSON.stringify([sharedEnv, appId, album._id, context.OPENID])).digest('hex')
  assert.equal(data.formData.key, `ours-cos-trial/v1/${scope}/${data.objectId}`)
  assert.equal(data.expiresAt, (now + 60) * 1000)
  const request = { action: 'read', objectId: data.objectId }
  assert.equal((await call(request)).data.expiresAt, data.expiresAt)
  assert.equal((await call({ ...request, trialTicket: undefined })).code, 'ticket')
  album.status = 'suspended'
  assert.equal((await call(request)).code, 'forbidden')
  album.status = 'active'
  album.expiresAt = now * 1000
  assert.equal((await call(request)).code, 'forbidden')
  assert.deepEqual(state.docIds, [])
  album.expiresAt = 0
  env.COS_TRIAL_COUPLE_ID = album._id
  const queryCount = state.memberQueries.length
  assert((await call({ action: 'check' })).ok)
  assert.deepEqual(state.docIds, [album._id])
  assert.equal(state.memberQueries.length, queryCount)

  const isolated = server()
  delete isolated.env.COS_TRIAL_COUPLE_ID
  isolated.env.COS_TRIAL_ALLOW_SHARED_ENV = '1'
  assert.equal((await isolated.call(upload)).code, 'disabled')
  assert.equal(isolated.state.reads, 0)
})

test('official POST form signs the exact private object, media fields, size range and expiry', async () => {
  const { call } = server()
  for (const [extension, type, limit] of [['jpg', 'image/jpeg', 10], ['png', 'image/png', 10], ['mp4', 'video/mp4', 40]]) {
    const bytes = limit * 1024 ** 2
    const { data } = await call({ action: 'upload', extension, size: bytes - 1 })
    const form = data.formData
    const rawPolicy = Buffer.from(form.policy, 'base64').toString('utf8')
    const policy = JSON.parse(rawPolicy)
    const scope = createHash('sha256').update(JSON.stringify([trialEnv, appId, 'album', 'member-a'])).digest('hex')
    const key = `ours-cos-trial/v1/${scope}/${data.objectId}`
    assert.match(data.objectId, new RegExp(`^[a-f0-9]{32}\\.${extension}$`))
    assert.equal(data.url, `https://${host}/`)
    assert.equal(data.expiresAt, (now + 120) * 1000)
    assert.equal(policy.expiration, new Date(data.expiresAt).toISOString())
    const time = `${now - 5};${now + 120}`
    assert.equal(form['q-key-time'], time)
    assert.equal(form['x-cos-security-token'], 'fixture+/=')
    assert.equal(form['q-signature'], mac(mac('fixture-key', time), sha(rawPolicy)))
    const conditions = Object.assign({}, ...policy.conditions.filter(condition => !Array.isArray(condition)))
    assert.deepEqual(conditions, {
      bucket, key, acl: 'default', 'Content-Type': type, 'Cache-Control': 'private, no-store',
      'x-cos-forbid-overwrite': 'true', success_action_status: '204', 'q-sign-algorithm': 'sha1',
      'q-ak': 'fixture-id', 'q-sign-time': time,
    })
    assert.deepEqual(policy.conditions.filter(Array.isArray), [['content-length-range', 1, bytes]])
    assert.equal(form.key, key)
    assert.equal((await call({ action: 'upload', extension, size: bytes + 1 })).code, 'file')
    assert(!JSON.stringify(data).includes('fixture-key'))
  }
  for (const change of [{ extension: '__proto__' }, { size: 0 }, { size: '100' }, { extension: 'mov' }]) {
    assert.equal((await call({ ...upload, ...change })).code, 'file')
  }
})

test('GET is tied to current identity and supports the native player choosing Range', async () => {
  const { call, context, env } = server()
  const ticket = (await call(upload)).data
  const request = { action: 'read', objectId: ticket.objectId }
  const { data } = await call(request)
  const url = new URL(data.url)
  assert.equal(url.host, host)
  assert.equal(url.pathname, '/' + ticket.formData.key)
  assert.equal(url.searchParams.get('q-header-list'), 'host')
  assert.equal(url.searchParams.get('q-url-param-list'), '')
  assert.equal(url.searchParams.get('x-cos-security-token'), 'fixture+/=')
  const time = `${now - 5};${now + 600}`
  assert.equal(url.searchParams.get('q-sign-time'), time)
  assert.equal(data.expiresAt, (now + 600) * 1000)
  const httpString = ['get', url.pathname, '', `host=${host}`, ''].join('\n')
  const toSign = ['sha1', time, sha(httpString), ''].join('\n')
  assert.equal(url.searchParams.get('q-signature'), mac(mac('fixture-key', time), toSign))
  context.OPENID = 'member-b'
  const other = new URL((await call({ ...request, key: ticket.formData.key })).data.url)
  assert.notEqual(other.pathname, url.pathname)
  assert.equal(path.basename(other.pathname), ticket.objectId)
  assert.equal((await call({ ...request, objectId: '../' + ticket.objectId })).code, 'file')
  env.COS_TRIAL_SECRET_ID = 'explicit-id'
  assert.equal((await call(request)).code, 'credentials')
  Object.assign(env, {
    COS_TRIAL_SECRET_KEY: 'explicit-key', COS_TRIAL_SESSION_TOKEN: 'explicit-token',
    COS_TRIAL_CREDENTIAL_EXPIRES_AT: String(now + 90),
  })
  assert.equal((await call(request)).data.expiresAt, (now + 90) * 1000)
  assert.equal((await call(upload)).data.expiresAt, (now + 90) * 1000)
  env.COS_TRIAL_CREDENTIAL_EXPIRES_AT = String(now)
  assert.equal((await call(request)).code, 'credentials')
})

function client(version, { configuredEnv = '', configuredTicket = '', allowed = true } = {}) {
  let page
  let nextReadFails = true
  const requests = []
  let preview
  const wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: version } }),
    cloud: { Cloud: class {
      constructor(options) { requests.push(options.resourceEnv) }
      async init() {}
      async callFunction({ name, data }) {
        assert.equal(name, 'cos-trial')
        assert.equal(data.trialTicket, trialTicket)
        requests.push(plain(data))
        if (data.action === 'check') return { result: allowed ? { ok: true, data: {} } : { ok: false, message: '试传票据无效' } }
        if (data.action === 'upload') return { result: { ok: true, data: { objectId: `id.${data.extension}`, url: 'https://upload.test', formData: { policy: 'fixture' } } } }
        if (nextReadFails) { nextReadFails = false; return { result: { ok: false, message: '签名失败' } } }
        return { result: { ok: true, data: { url: `https://read.test/${data.objectId}`, expiresAt: 100 } } }
      }
    } },
    chooseMedia(options) {
      options.success({ tempFiles: [{ tempFilePath: options.mediaType[0] === 'image' ? '/tmp/x.JPEG' : '/tmp/x.mp4', size: 20 }] })
    },
    uploadFile(options) {
      assert.equal(options.name, 'file')
      assert.equal(options.url, 'https://upload.test')
      assert.equal(options.formData.policy, 'fixture')
      return { onProgressUpdate(callback) { callback({ progress: 42 }); options.success({ statusCode: 204 }) } }
    },
    previewImage(options) { preview = options.current },
  }
  const source = read('miniprogram/cos-trial/trial.ts')
    .replace("const trialEnv: string = ''", `const trialEnv: string = '${configuredEnv}'`)
    .replace("const trialTicket: string = ''", `const trialTicket: string = '${configuredTicket}'`)
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS })
  vm.runInNewContext(js, { wx, exports: {}, Page: options => { page = options } })
  page.setData = update => Object.assign(page.data, update)
  return { page, requests, preview: () => preview }
}

test('client requires a non-release build, explicit config and server approval', async () => {
  for (const [version, query] of [
    ['release', { trialEnv: sharedEnv, trialTicket }], ['trial', { trialTicket }],
    ['develop', { trialEnv: sharedEnv }], ['develop', { trialEnv: sharedEnv, trialTicket: 'bad' }],
  ]) {
    const { page, requests } = client(version)
    await page.onLoad(query)
    assert(!page.data.ready)
    assert.deepEqual(requests, [])
  }
  const rejected = client('develop', { allowed: false })
  await rejected.page.onLoad({ trialEnv: sharedEnv, trialTicket })
  assert(!rejected.page.data.ready)
  await rejected.page.choose({ currentTarget: { dataset: { kind: 'image' } } })
  assert.deepEqual(rejected.requests.map(request => request.action ?? request), [sharedEnv, 'check'])

  const isolated = client('develop', { configuredEnv: trialEnv, configuredTicket: trialTicket })
  await isolated.page.onLoad()
  assert(isolated.page.data.ready)
  assert.deepEqual(isolated.requests.map(request => request.action ?? request), [trialEnv, 'check'])
})

test('shared client drives preview, retry and video times', async () => {
  const { page, requests, preview } = client('trial')
  const tap = kind => ({ currentTarget: { dataset: { kind } } })
  await page.onLoad({ trialEnv: sharedEnv, trialTicket })
  assert(page.data.ready, page.data.status)
  await page.choose(tap('image'))
  assert(page.data.imageUploaded)
  assert.equal(page.data.imageUrl, '')
  assert.match(page.data.status, /签名失败/)
  await page.refresh(tap('image'))
  page.imageLoaded()
  page.previewImage()
  assert.equal(preview(), 'https://read.test/id.jpg')
  await page.choose(tap('video'))
  assert.equal(page.data.videoUrl, 'https://read.test/id.mp4')
  page.videoWaiting()
  page.videoTime({ detail: { currentTime: 17.7, duration: 32 } })
  assert.equal(page.data.playbackTime, '17 / 32 秒')
  assert.match(page.data.videoStatus, /播放中/)
  page.videoFailed()
  assert.match(page.data.videoStatus, /播放失败/)
  assert.deepEqual(requests.map(request => request.action ?? request), [sharedEnv, 'check', 'upload', 'read', 'read', 'upload', 'read'])
})
