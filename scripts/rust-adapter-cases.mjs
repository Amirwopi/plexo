function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const turn = () => new Promise((resolve) => setImmediate(resolve))
async function until(predicate) {
  for (let count = 0; count < 1000; count++) {
    if (predicate()) return
    await turn()
  }
  throw new Error('deterministic adapter synchronization timed out')
}

function snapshot(status, overrides = {}) {
  return {
    operationId: 'native-1',
    backend: 'rust',
    status,
    received: 0,
    total: 0,
    supportsRanges: true,
    resumed: false,
    blockSizeBytes: 0,
    totalBlocks: 0,
    activeConnections: 0,
    peakConnections: 0,
    retries: 0,
    speedBytesPerSec: 0,
    segments: [],
    connections: [],
    networks: [],
    dnsInterfacePinned: false,
    ...overrides
  }
}

function fixture(RustHttpTransfer, overrides = {}) {
  const events = {
    init: 0,
    start: 0,
    poll: 0,
    pause: 0,
    cancel: 0,
    updates: 0,
    failures: [],
    fallbacks: []
  }
  const pending = { init: null, start: null, pause: null, cancel: null, snapshot: null }
  const api = {
    initialize: async () => {
      events.init++
      if (pending.init) await pending.init.promise
    },
    start: async () => {
      events.start++
      if (pending.start) return pending.start.promise
      return 'native-1'
    },
    snapshot: async () => {
      events.poll++
      if (pending.snapshot) return pending.snapshot.promise
      if (events.cancel > 0) return snapshot('cancelled')
      if (events.pause > 0) return snapshot('paused')
      return snapshot('running')
    },
    pause: async () => {
      events.pause++
      if (pending.pause) await pending.pause.promise
    },
    cancel: async () => {
      events.cancel++
      if (pending.cancel) await pending.cancel.promise
    }
  }
  const state = {
    kind: 'http',
    status: 'downloading',
    id: 'manager-1',
    totalBytes: 64,
    bytesDownloaded: 0,
    peakStreams: 0,
    streams: [],
    networks: [{ id: 'app-network', status: 'on', enabled: true, bytesDownloaded: 0, retries: 0 }],
    blocks: [
      { rangeStart: 0, rangeEnd: 63, bytesDownloaded: 0, status: 'pending', bytesByInterface: {} }
    ]
  }
  const runtime = {
    state,
    requestPayload: { url: 'http://example.test/data', streamsPerNetwork: 1 },
    stop: new AbortController(),
    file: { path: overrides.stagingPath ?? 'fake-staging' },
    blocks: state.blocks,
    meters: { networks: new Map(), connections: new Map() }
  }
  const host = {
    networks: {
      current: [
        {
          id: 'app-network',
          device: 'OS-Interface-A',
          addresses: [{ address: '192.0.2.10', family: 4 }]
        }
      ],
      find: (id) =>
        id === 'app-network'
          ? {
              id,
              device: 'OS-Interface-A',
              addresses: [{ address: '192.0.2.10', family: 4 }]
            }
          : undefined
    },
    limits: {},
    downloadsOn: () => 1,
    reconcile() {
      events.reconciles = (events.reconciles ?? 0) + 1
    },
    failDownload: (...args) => events.failures.push(args),
    failNetwork() {
      events.networkFailures = (events.networkFailures ?? 0) + 1
    },
    scheduleUpdate: () => {
      events.updates++
    },
    getProxyForInterface: () => undefined
  }
  const fallbacks = []
  const transfer = new RustHttpTransfer(
    runtime,
    host,
    undefined,
    (reason) => {
      fallbacks.push(reason)
      return true
    },
    api
  )
  return { transfer, runtime, host, events, pending, api, fallbacks }
}

async function start(f) {
  f.transfer.reconcile()
  await turn()
}

async function settleWorker(f) {
  const worker = [...f.transfer.running()][0]
  if (worker) await worker
}

export async function runAdapterCases(RustHttpTransfer, io) {
  const { assert, temp, stat, writeFile, join } = io
  // Cancel before initialization and while initialization is pending: the operation must never start.
  {
    const f = fixture(RustHttpTransfer)
    f.transfer.abort('cancel')
    f.transfer.reconcile()
    await settleWorker(f)
    assert.equal(f.events.start, 0)
  }
  {
    const f = fixture(RustHttpTransfer)
    f.pending.init = deferred()
    await start(f)
    f.transfer.abort('cancel')
    f.pending.init.resolve()
    await settleWorker(f)
    assert.equal(f.events.start, 0)
    assert.equal(f.events.poll, 0)
  }
  // Pending pause during initialization must not start native work; a later reset/resume may.
  {
    const f = fixture(RustHttpTransfer)
    f.pending.init = deferred()
    await start(f)
    f.transfer.abort('pause')
    f.pending.init.resolve()
    await settleWorker(f)
    assert.equal(f.events.start, 0)
  }
  // Cancel while native startup is unresolved; operation ID must be stopped before first poll.
  {
    const f = fixture(RustHttpTransfer)
    f.pending.start = deferred()
    await start(f)
    f.transfer.abort('cancel')
    f.pending.start.resolve('native-1')
    await turn()
    assert.equal(f.events.cancel, 1)
    await settleWorker(f)
    assert.equal(f.events.poll, 1) // one terminal confirmation snapshot
  }
  // A rejected pause must not poison the stronger cancel; stop errors are surfaced to manager.
  {
    const f = fixture(RustHttpTransfer)
    f.api.pause = async () => {
      f.events.pause++
      throw new Error('pause failed')
    }
    f.api.cancel = async () => {
      f.events.cancel++
    }
    f.api.snapshot = async () => snapshot(f.events.cancel ? 'cancelled' : 'running')
    await start(f)
    await until(() => f.events.start === 1)
    f.transfer.abort('pause')
    await until(() => f.events.pause === 1)
    await until(() => f.events.failures.length === 1)
    // Cancel should issue the stronger command even though pause failed.
    f.transfer.abort('cancel')
    await settleWorker(f)
    assert.equal(f.events.pause, 1)
    assert.equal(f.events.cancel, 1)
  }
  // Pause during startup then cancel escalates serially; no duplicate stop or stranded promise.
  {
    const f = fixture(RustHttpTransfer)
    f.pending.start = deferred()
    await start(f)
    f.transfer.abort('pause')
    f.pending.start.resolve('native-1')
    await turn()
    assert.equal(f.events.pause, 1)
    f.transfer.abort('cancel')
    await turn()
    assert.equal(f.events.cancel, 1)
    await settleWorker(f)
  }
  // Cancel and pause immediately after operation ID assignment, using an explicit terminal snapshot.
  for (const reason of ['pause', 'cancel']) {
    const f = fixture(RustHttpTransfer)
    f.pending.snapshot = deferred()
    await start(f)
    for (let i = 0; i < 10 && f.events.poll === 0; i++) await turn()
    f.transfer.abort(reason)
    f.pending.snapshot.resolve(snapshot(reason === 'pause' ? 'paused' : 'cancelled'))
    await settleWorker(f)
    assert.equal(f.events.poll, 1)
    assert.equal(f.events[reason], 1)
  }
  // Pause -> manager reset/resume starts exactly one new native operation, then cancellation.
  {
    const f = fixture(RustHttpTransfer)
    let runNumber = 0
    f.api.start = async () => {
      f.events.start++
      return `native-${++runNumber}`
    }
    f.api.snapshot = async () => {
      f.events.poll++
      return snapshot(runNumber === 1 ? 'paused' : 'completed')
    }
    await start(f)
    await settleWorker(f)
    f.transfer.abort('pause')
    f.transfer.reset()
    f.runtime.state.status = 'downloading'
    await start(f)
    await settleWorker(f)
    assert.equal(f.events.start, 2)
    assert.equal(f.runtime.state.status, 'downloading')
  }
  // Active cancel is idempotent and late snapshots cannot mutate progress or emit updates.
  {
    const meta = join(temp, 'cancel.meta.json')
    await writeFile(meta, '{}')
    const f = fixture(RustHttpTransfer, { stagingPath: join(temp, 'cancel') })
    const first = deferred()
    f.pending.cancel = first
    let snapshotGate = deferred()
    f.api.snapshot = async () => {
      f.events.poll++
      return snapshotGate.promise
    }
    await start(f)
    for (let i = 0; i < 10 && f.events.poll === 0; i++) await turn()
    f.transfer.abort('cancel')
    f.transfer.abort('cancel')
    assert.equal(f.events.cancel, 1)
    first.resolve()
    snapshotGate.resolve(snapshot('cancelled'))
    await settleWorker(f)
    const updatesAtTerminal = f.events.updates
    f.transfer['applySnapshot'](snapshot('running', { received: 64 }))
    assert.equal(f.runtime.state.bytesDownloaded, 0)
    assert.equal(f.events.updates, updatesAtTerminal)
    await turn()
    await stat(meta).then(
      () => assert.fail('checkpoint leaked'),
      () => {}
    )
  }
  // Startup failure after cancellation is consumed without fallback or orphan start.
  for (const reason of ['pause', 'cancel']) {
    const f = fixture(RustHttpTransfer)
    f.pending.init = deferred()
    await start(f)
    f.transfer.abort(reason)
    f.pending.init.reject(new Error('initialize failed'))
    await settleWorker(f)
    assert.equal(f.events.start, 0)
    assert.equal(f.fallbacks.length, 0)
  }
  // Interface identity is mapped to the OS device, while missing selected device fails closed.
  {
    const f = fixture(RustHttpTransfer)
    let request
    f.api.start = async (value) => {
      request = value
      return 'native-1'
    }
    f.api.snapshot = async () => snapshot('completed')
    await start(f)
    await settleWorker(f)
    assert.equal(request.networks[0].id, 'app-network')
    assert.equal(request.networks[0].interface, 'OS-Interface-A')
    const usb = fixture(RustHttpTransfer)
    usb.runtime.state.networks[0].id = 'usb:serial-1'
    usb.host.networks.current = [
      {
        id: 'usb:serial-1',
        device: 'enx010203040506',
        addresses: [{ address: '192.0.2.20', family: 4 }]
      }
    ]
    usb.host.networks.find = (id) => usb.host.networks.current.find((entry) => entry.id === id)
    let usbRequest
    usb.api.start = async (value) => {
      usbRequest = value
      return 'native-usb'
    }
    usb.api.snapshot = async () => snapshot('completed')
    await start(usb)
    await settleWorker(usb)
    assert.equal(usbRequest.networks[0].id, 'usb:serial-1')
    assert.equal(usbRequest.networks[0].interface, 'enx010203040506')
  }
  {
    const f = fixture(RustHttpTransfer)
    f.host.networks.current = []
    f.transfer.reconcile()
    await settleWorker(f)
    assert.equal(f.events.start, 0)
    assert.equal(f.fallbacks.length, 0)
    assert.match(String(f.events.failures[0]?.[0]), /ERR_SELECTED_INTERFACE_UNRESOLVED/)
  }
  // Error classes: explicit routing failures never fallback; pre-operation transient startup may.
  for (const [message, shouldFallback] of [
    ['ERR_INTERFACE_BINDING_UNAVAILABLE: denied', false],
    ['ERR_SELECTED_INTERFACE_UNRESOLVED: missing', false],
    ['ERR_PROXY_ROUTE_FAILED: proxy down', false],
    ['ERR_NO_COMPATIBLE_ROUTE: family mismatch', false],
    ['ERR_NATIVE_START_FAILED: temporary', true]
  ]) {
    const f = fixture(RustHttpTransfer)
    f.api.start = async () => {
      throw new Error(message)
    }
    f.transfer.reconcile()
    await settleWorker(f)
    assert.equal(f.fallbacks.length === 1, shouldFallback, message)
    assert.equal(f.events.failures.length === 0, shouldFallback, message)
  }
  // Once an operation ID exists, snapshot failure cancels native ownership and never starts a second backend.
  {
    const f = fixture(RustHttpTransfer)
    let failed = false
    f.api.snapshot = async () => {
      f.events.poll++
      if (!failed) {
        failed = true
        throw new Error('snapshot disconnected')
      }
      return snapshot('cancelled')
    }
    f.transfer.reconcile()
    await settleWorker(f)
    assert.equal(f.events.start, 1)
    assert.equal(f.events.cancel, 1)
    assert.equal(f.fallbacks.length, 0)
    assert.equal(f.transfer.lastNativeError, 'snapshot disconnected')
  }
  // Durable-prefix progress, adjacent/overlapping adapter blocks, retries, and late terminal snapshots.
  {
    const f = fixture(RustHttpTransfer)
    f.runtime.blocks.push({
      rangeStart: 32,
      rangeEnd: 63,
      bytesDownloaded: 0,
      status: 'pending',
      bytesByInterface: {}
    })
    const snapshotValue = snapshot('running', {
      total: 64,
      received: 28,
      segments: [
        {
          index: 0,
          rangeStart: 0,
          rangeEnd: 39,
          bytesDownloaded: 20,
          status: 'downloading',
          attempts: 1,
          interfaceId: 'app-network'
        },
        {
          index: 1,
          rangeStart: 32,
          rangeEnd: 63,
          bytesDownloaded: 8,
          status: 'pending',
          attempts: 2,
          interfaceId: 'app-network'
        }
      ]
    })
    f.transfer['applySnapshot'](snapshotValue)
    assert.deepEqual(
      f.runtime.blocks.map((block) => block.bytesDownloaded),
      [28, 0]
    )
    assert.equal(f.runtime.state.bytesDownloaded, 28)
    assert.ok(f.runtime.state.bytesDownloaded <= f.runtime.state.totalBytes)
    assert.ok(f.runtime.blocks.every((block) => block.bytesDownloaded >= 0))
    assert.ok(
      f.runtime.blocks.reduce((sum, block) => sum + block.bytesDownloaded, 0) <=
        snapshotValue.received
    )
  }
  {
    const f = fixture(RustHttpTransfer)
    f.transfer['applySnapshot'](
      snapshot('running', {
        total: 32,
        received: 15,
        segments: [
          {
            index: 0,
            rangeStart: 0,
            rangeEnd: 63,
            bytesDownloaded: 15,
            status: 'downloading',
            attempts: 2
          }
        ]
      })
    )
    assert.equal(f.runtime.state.blocks[0].bytesDownloaded, 15)
    assert.equal(f.runtime.state.bytesDownloaded, 15)
    f.runtime.state.status = 'cancelled'
    const updatesBeforeLate = f.events.updates
    f.transfer['applySnapshot'](
      snapshot('running', {
        total: 32,
        received: 32,
        segments: [
          {
            index: 0,
            rangeStart: 0,
            rangeEnd: 63,
            bytesDownloaded: 32,
            status: 'completed',
            attempts: 2
          }
        ]
      })
    )
    assert.equal(f.runtime.state.bytesDownloaded, 15)
    assert.equal(f.events.updates, updatesBeforeLate)
  }
  // Finalized data isn't credited from connections: it must be durably present in segment prefixes.
  {
    const f = fixture(RustHttpTransfer)
    f.transfer['applySnapshot'](
      snapshot('running', {
        total: 100,
        received: 100,
        connections: [
          {
            workerId: 1,
            networkId: 'app-network',
            blockIndex: 0,
            rangeStart: 0,
            rangeEnd: 63,
            bytesReceived: 100,
            status: 'downloading'
          }
        ],
        segments: [
          {
            index: 0,
            rangeStart: 0,
            rangeEnd: 63,
            bytesDownloaded: 24,
            status: 'downloading',
            attempts: 1
          }
        ]
      })
    )
    assert.equal(f.runtime.state.bytesDownloaded, 24)
    assert.ok(f.runtime.state.bytesDownloaded <= 64)
  }
  // Selection changes while running restart the native operation from its checkpoint with the
  // new network set instead of failing the download.
  {
    const f = fixture(RustHttpTransfer)
    const second = {
      id: 'second-network',
      status: 'on',
      enabled: true,
      bytesDownloaded: 0,
      retries: 0
    }
    f.runtime.state.networks.push(second)
    f.host.networks.current.push({
      id: 'second-network',
      device: 'OS-Interface-B',
      addresses: [{ address: '192.0.2.30', family: 4 }]
    })
    f.host.networks.find = (id) => f.host.networks.current.find((entry) => entry.id === id)
    const requests = []
    f.api.start = async (request) => {
      eventsStart(f)
      requests.push(request)
      return `native-${requests.length}`
    }
    await start(f)
    for (let i = 0; i < 20 && requests.length === 0; i++) await turn()
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0].networks.map((network) => network.id).sort(), [
      'app-network',
      'second-network'
    ])
    second.enabled = false
    f.transfer.reconcile()
    // The poll loop sleeps 50 ms between snapshots; wait real time for the paused snapshot to
    // settle and the restart to launch.
    for (let i = 0; i < 100 && requests.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(requests.length, 2)
    assert.equal(f.events.failures.length, 0)
    assert.equal(f.events.pause, 1)
    assert.deepEqual(
      requests[1].networks.map((network) => network.id),
      ['app-network']
    )
    await settleWorker(f)
  }
  // Verified relink forwards the flag; forced relink drops the native checkpoint first.
  {
    const f = fixture(RustHttpTransfer)
    let request
    f.api.start = async (value) => {
      request = value
      return 'native-1'
    }
    f.api.snapshot = async () => snapshot('completed')
    f.transfer.relinkChanged(false)
    await start(f)
    await settleWorker(f)
    assert.equal(request.verifiedRelink, true)

    const meta = join(temp, 'forced-relink.meta.json')
    await writeFile(meta, '{}')
    const forced = fixture(RustHttpTransfer, { stagingPath: join(temp, 'forced-relink') })
    let forcedRequest
    forced.api.start = async (value) => {
      forcedRequest = value
      return 'native-2'
    }
    forced.api.snapshot = async () => snapshot('completed')
    forced.transfer.relinkChanged(true)
    await start(forced)
    await settleWorker(forced)
    assert.equal(forcedRequest.verifiedRelink, false)
    await stat(meta).then(
      () => assert.fail('forced relink kept stale native checkpoint'),
      () => {}
    )
  }
  // The manager's verified probe is forwarded for known-size downloads so the engine does not
  // spend single-use links twice; zero/unknown sizes fall back to the native probe.
  {
    const f = fixture(RustHttpTransfer)
    f.runtime.requestPayload = {
      ...f.runtime.requestPayload,
      totalBytes: 4096,
      supportsRanges: true,
      etag: '"probe-etag"',
      lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
      suggestedFileName: 'probe.bin'
    }
    let request
    f.api.start = async (value) => {
      request = value
      return 'native-1'
    }
    f.api.snapshot = async () => snapshot('completed')
    await start(f)
    await settleWorker(f)
    assert.equal(request.probe.finalUrl, 'http://example.test/data')
    assert.equal(request.probe.supportsRanges, true)
    assert.equal(request.probe.totalBytes, 4096)
    assert.equal(request.probe.etag, '"probe-etag"')
    assert.equal(request.probe.status, 206)

    const unknown = fixture(RustHttpTransfer)
    unknown.runtime.requestPayload = { ...unknown.runtime.requestPayload, totalBytes: 0 }
    let unknownRequest
    unknown.api.start = async (value) => {
      unknownRequest = value
      return 'native-2'
    }
    unknown.api.snapshot = async () => snapshot('completed')
    await start(unknown)
    await settleWorker(unknown)
    assert.equal(unknownRequest.probe, undefined)
  }
  // Picked stream counts up to TS's 32 are accepted; completed transfers keep their checkpoint
  // until the manager publishes/removes the download folder.
  {
    const f = fixture(RustHttpTransfer)
    f.runtime.requestPayload.streamsPerNetwork = 24
    let request
    f.api.start = async (value) => {
      request = value
      return 'native-1'
    }
    f.api.snapshot = async () => snapshot('completed')
    await start(f)
    await settleWorker(f)
    assert.equal(request.streamsPerNetwork, 24)
    assert.equal(request.maxConnections, 24)

    const kept = fixture(RustHttpTransfer, { stagingPath: join(temp, 'completed-keep') })
    const meta = join(temp, 'completed-keep.meta.json')
    await writeFile(meta, '{}')
    kept.api.snapshot = async () => snapshot('completed')
    await start(kept)
    await settleWorker(kept)
    await turn()
    assert.equal(
      await stat(meta).then(
        () => true,
        () => false
      ),
      true
    )
  }
}

function eventsStart(f) {
  f.events.start++
}
