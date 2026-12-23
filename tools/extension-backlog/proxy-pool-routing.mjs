/* eslint @typescript-eslint/explicit-function-return-type: off -- 独立 Electron 回归脚本 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

async function runInElectron() {
  const { app, BrowserWindow, session } = await import('electron')
  const userData = process.env.MSB_USER_DATA
  assert.equal(userData, join(import.meta.dirname, 'profile'))
  app.setPath('userData', userData)
  app.setPath('sessionData', userData)
  app.commandLine.appendSwitch('disable-background-networking')
  await app.whenReady()

  const { createSessionProxyEngine } = await import('../../src/main/browser/proxy.ts')
  const { createProxyBridgeService } = await import('../../src/main/modules/proxy-bridge/index.ts')
  const { createProxyPoolModule } = await import('../../src/main/modules/proxy-pool/index.ts')
  const { createCloudDockStorage } = await import('../../src/main/modules/storage/index.ts')
  const { loadSnapshot, saveSnapshot } = await import('../../src/main/store.ts')

  const id = 'sess-proxy-test'
  const otherId = 'sess-direct-test'
  const failedId = 'sess-failed-test'
  const partitionFor = (id) => 'persist:sess-' + id
  const engine = createSessionProxyEngine({
    partitionFor,
    resolveManagedProxy: (id) => bridge.resolveManagedProxy(id)
  })
  const storage = createCloudDockStorage()
  await storage.load()
  await storage.mutate((db) => {
    db.settings.killSwitchEnabled = false
  })
  const pool = createProxyPoolModule({
    storage,
    getBridge: () => bridge,
    getMainWindow: () => null
  })
  const bridge = createProxyBridgeService({
    resolveUpstream: pool.resolveSessionUpstream,
    refreshManagedProxy: engine.refreshManagedProxy
  })

  const snapshot = await loadSnapshot()
  snapshot.sessions = [id, otherId, failedId].map((id) => ({
    id,
    name: id,
    note: '',
    pageTitle: '',
    lastUrl: '',
    tabs: [],
    activeTabIndex: 0,
    workspaceId: null,
    proxy: null,
    split: null
  }))
  await saveSnapshot(snapshot)

  const servers = []
  const windows = []
  async function serve(body) {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
      response.end(body)
    })
    servers.push(server)
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    return server.address().port
  }

  try {
    const origin = await serve('direct-origin')
    const upstream = await serve('proxy-upstream')
    let connects = 0
    servers[1].on('connect', (_request, socket) => {
      connects += 1
      socket.end('HTTP/1.1 502 Test tunnel closed\r\nConnection: close\r\n\r\n')
    })
    const proxyValidationUrl = 'https://msb-route-validation.invalid/'
    const defaultProxy = await session.defaultSession.resolveProxy(proxyValidationUrl)
    const { importedIds } = await pool.batchImport({
      rawText: `127.0.0.1:${upstream}`,
      type: 'static_residential',
      defaultProtocol: 'http',
      maxBindings: 3,
      country: 'US',
      autoTest: false
    })
    assert.equal(importedIds.length, 1)
    const [proxyId] = importedIds
    const target = session.fromPartition(partitionFor(id))
    const directTarget = session.fromPartition(partitionFor(otherId))
    const failedTarget = session.fromPartition(partitionFor(failedId))
    const windowFor = (target) => {
      const window = new BrowserWindow({ show: false, webPreferences: { session: target } })
      windows.push(window)
      return window
    }
    const window = windowFor(target)
    const directWindow = windowFor(directTarget)
    const failedWindow = windowFor(failedTarget)
    let sequence = 0
    async function readBody(window) {
      await window.loadURL(`http://127.0.0.1:${origin}/?request=${++sequence}`)
      return (await window.webContents.executeJavaScript('document.body.innerText')).trim()
    }

    assert.equal(await readBody(window), 'direct-origin')
    assert.equal((await pool.bindSession({ sessionId: id, proxyId })).ok, true)
    await engine.syncExtensionProxy(target)
    assert.equal(await readBody(window), 'proxy-upstream', '扩展恢复不能覆盖代理池路由')
    assert.equal(await readBody(directWindow), 'direct-origin')

    await target.setProxy({ mode: 'direct' })
    await target.closeAllConnections()
    assert.equal(await readBody(window), 'direct-origin', '模拟实际路由被覆盖')
    assert.equal((await pool.bindSession({ sessionId: id, proxyId })).ok, true)
    assert.equal(await readBody(window), 'proxy-upstream', '同节点重新应用必须自愈')
    await assert.rejects(target.fetch(`https://127.0.0.1:${origin}/`), /ERR_/)
    assert.equal(connects, 1, 'HTTPS CONNECT 必须到达同一上游')

    const resolveProxy = failedTarget.resolveProxy
    failedTarget.resolveProxy = async () => 'DIRECT'
    const failed = await pool.bindSession({ sessionId: failedId, proxyId })
    assert.equal(failed.ok, false, '路由校验失败不能报告绑定成功')
    await assert.rejects(readBody(failedWindow), /ERR_/)
    failedTarget.resolveProxy = resolveProxy
    assert.equal((await pool.bindSession({ sessionId: failedId, proxyId })).ok, true)
    assert.equal(await readBody(failedWindow), 'proxy-upstream')
    assert.equal(await readBody(directWindow), 'direct-origin')

    await storage.mutate((db) => {
      db.settings.killSwitchEnabled = true
    })
    assert.equal((await pool.bindSession({ sessionId: id, proxyId: null })).ok, true)
    await engine.syncExtensionProxy(target)
    const blocked = await target.fetch(`http://127.0.0.1:${origin}/`)
    assert.equal(blocked.status, 502)
    assert.match(await blocked.text(), /Direct connection blocked/)
    assert.equal(await readBody(directWindow), 'direct-origin')
    assert.equal(await session.defaultSession.resolveProxy(proxyValidationUrl), defaultProxy)
    console.log(
      'PROXY_POOL_ROUTING_PASS 扩展同步、同节点自愈、HTTPS CONNECT、失败回执、硬熔断、分区隔离'
    )
  } finally {
    for (const window of windows) window.destroy()
    bridge.disposeAll()
    for (const server of servers) server.close()
  }
}

if (process.versions.electron) {
  void runInElectron().then(
    async () => {
      const { app } = await import('electron')
      app.exit(0)
    },
    async (error) => {
      console.error(error)
      const { app } = await import('electron')
      app.exit(1)
    }
  )
} else {
  const { build } = await import('esbuild')
  const { default: electron } = await import('electron')
  const dir = await mkdtemp(join(import.meta.dirname, '.pool-routing-'))
  try {
    const entry = join(dir, 'main.mjs')
    const profile = join(dir, 'profile')
    await mkdir(profile)
    await build({
      entryPoints: [fileURLToPath(import.meta.url)],
      outfile: entry,
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: ['electron', 'esbuild'],
      define: { 'process.versions.electron': '"test"' }
    })
    const result = spawnSync(electron, [entry], {
      env: { ...process.env, MSB_USER_DATA: profile },
      stdio: 'inherit',
      timeout: 30000
    })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
