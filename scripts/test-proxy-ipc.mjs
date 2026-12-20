import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isAuthorizedIpcFrame } from '../src/main/ipc/authorization.ts'

await test('only live trusted primary main frame is authorized', () => {
  const mainFrame = { url: 'app://plexo/index.html' }
  const childFrame = { url: 'https://untrusted.example/frame' }
  const contents = { mainFrame }
  const window = { webContents: contents, isDestroyed: () => false }
  assert.equal(
    isAuthorizedIpcFrame(
      { sender: contents, senderFrame: mainFrame },
      window,
      'app://plexo/index.html'
    ),
    true
  )
  assert.equal(
    isAuthorizedIpcFrame(
      { sender: contents, senderFrame: childFrame },
      window,
      'app://plexo/index.html'
    ),
    false
  )
  assert.equal(
    isAuthorizedIpcFrame({ sender: {}, senderFrame: mainFrame }, window, 'app://plexo/index.html'),
    false
  )
  assert.equal(
    isAuthorizedIpcFrame({ sender: contents, senderFrame: null }, window, 'app://plexo/index.html'),
    false
  )
  assert.equal(
    isAuthorizedIpcFrame(
      { sender: contents, senderFrame: mainFrame },
      { ...window, isDestroyed: () => true },
      'app://plexo/index.html'
    ),
    false
  )
  assert.equal(
    isAuthorizedIpcFrame(
      { sender: contents, senderFrame: mainFrame },
      null,
      'app://plexo/index.html'
    ),
    false
  )
  assert.equal(
    isAuthorizedIpcFrame(
      { sender: contents, senderFrame: { url: 'https://other.example/index.html' } },
      window,
      'app://plexo/index.html'
    ),
    false
  )
})
