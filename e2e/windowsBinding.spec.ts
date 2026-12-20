import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { expect, test } from '@playwright/test'
import {
  connectFrom,
  connectRoute,
  deviceBindingSupported,
  InterfaceBindingUnavailableError,
  setBindingFactoryForTest
} from '../src/main/network/deviceBinding'

const host = '1.1.1.1'
const port = 80

// Binding factory injection changes module state for one test; serialize all cases in this file.
test.describe.configure({ mode: 'serial' })

test.describe('Windows adapter pinning', () => {
  test.skip(process.platform !== 'win32', 'Winsock only')

  let loopback: string
  let defaultDevice: string
  const dial = (device: string): Socket =>
    connectRoute({ device, family: 4, remoteAddress: host, localAddress: '0.0.0.0' }, port)

  test.beforeAll(async () => {
    // The test requires the Winsock binder; a failed probe would invalidate its egress checks.
    expect(await deviceBindingSupported()).toBe(true)

    const interfaces = Object.entries(networkInterfaces())
    const alias = (address: string): string => {
      const match = interfaces.find(([, addresses]) =>
        addresses?.some((ip) => ip.address === address)
      )
      if (!match) throw new Error(`No adapter owns ${address}`)
      return match[0]
    }
    // Ask the kernel which source it would use for this destination without sending a packet.
    const udp = createSocket('udp4')
    try {
      udp.connect(port, host)
      await once(udp, 'connect')
      defaultDevice = alias(udp.address().address)
    } finally {
      udp.close()
    }
    loopback = alias('127.0.0.1')
  })

  test('a connection pinned to loopback cannot reach the internet', async () => {
    const [error] = await once(dial(loopback), 'error')
    expect(error).toMatchObject({ code: 'ENETUNREACH' })
  })

  test('the same connection pinned to the default adapter gets through', async () => {
    const socket = dial(defaultDevice)
    try {
      await once(socket, 'connect')
    } finally {
      socket.destroy()
    }
  })

  test('an adapter that does not exist fails the connection, not the caller', async () => {
    const socket = connectFrom(undefined, host, port, 'Plexo nonexistent test adapter')
    const [error] = await once(socket, 'error')
    expect(error.message).toContain('Plexo nonexistent test adapter')
  })

  test('a pinned connection cancelled mid-connect closes cleanly', async () => {
    const socket = dial(defaultDevice)
    expect(socket.connecting).toBe(true)
    const closed = once(socket, 'close')
    socket.destroy()
    expect(await closed).toEqual([false])
  })

  test('failed and cancelled connections leave pinning working', async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      await once(dial(loopback), 'error')
      const pending = dial(defaultDevice)
      const closed = once(pending, 'close')
      pending.destroy()
      await closed
    }
    const socket = dial(defaultDevice)
    try {
      await once(socket, 'connect')
    } finally {
      socket.destroy()
    }
  })
})

test('an explicitly selected interface fails closed when binding is unavailable', async () => {
  const restore = setBindingFactoryForTest(null)
  try {
    const socket = connectRoute(
      {
        device: 'Plexo unsupported binding test adapter',
        family: 4,
        remoteAddress: '198.51.100.10',
        localAddress: '192.0.2.10'
      },
      443
    )
    const [error] = await once(socket, 'error')
    expect(error).toBeInstanceOf(InterfaceBindingUnavailableError)
    expect(error).toMatchObject({
      code: 'ERR_INTERFACE_BINDING_UNAVAILABLE',
      device: 'Plexo unsupported binding test adapter'
    })
  } finally {
    restore()
  }
})

test('Linux loopback binding cannot escape through the default route', async () => {
  test.skip(process.platform !== 'linux', 'Linux only')
  const supported = await deviceBindingSupported()
  if (!supported) {
    const socket = connectRoute(
      {
        device: 'lo',
        family: 4,
        remoteAddress: '198.51.100.10',
        localAddress: '127.0.0.1'
      },
      443
    )
    const [error] = await once(socket, 'error')
    expect(error).toBeInstanceOf(InterfaceBindingUnavailableError)
    return
  }
  const socket = connectRoute(
    { device: 'lo', family: 4, remoteAddress: '198.51.100.10', localAddress: '127.0.0.1' },
    443
  )
  const [error] = await once(socket, 'error')
  expect(['ENETUNREACH', 'EHOSTUNREACH']).toContain((error as NodeJS.ErrnoException).code)
})
