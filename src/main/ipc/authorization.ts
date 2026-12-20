export interface IpcFrameLike {
  url: string
}
export interface IpcContentsLike {
  mainFrame: IpcFrameLike
}
export interface IpcWindowLike {
  webContents: IpcContentsLike
  isDestroyed(): boolean
}
export interface IpcEventLike {
  sender: IpcContentsLike
  senderFrame: IpcFrameLike | null
}

/** Only the live primary application window's main frame may invoke privileged handlers. */
export function isAuthorizedIpcFrame(
  event: IpcEventLike,
  window: IpcWindowLike | null,
  trustedUrl: string
): boolean {
  if (
    !window ||
    window.isDestroyed() ||
    event.sender !== window.webContents ||
    !event.senderFrame ||
    event.senderFrame !== window.webContents.mainFrame
  )
    return false
  try {
    const actual = new URL(event.senderFrame.url)
    const expected = new URL(trustedUrl)
    return (
      actual.protocol === expected.protocol &&
      actual.host === expected.host &&
      actual.pathname === expected.pathname
    )
  } catch {
    return false
  }
}
