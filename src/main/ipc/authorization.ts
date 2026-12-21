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

/** A window trusted for IPC, paired with the exact renderer URL its main frame must be showing. */
export interface TrustedIpcTarget {
  window: IpcWindowLike | null
  trustedUrl: string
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

/**
 * True only when the event comes from one of the explicitly listed windows' main frames at that
 * window's own trusted URL. Callers pass the primary window and (for the small set of debug
 * channels) the live debug window; any other window, subframe or URL is rejected.
 */
export function isAuthorizedIpcFrameForAny(
  event: IpcEventLike,
  targets: readonly TrustedIpcTarget[]
): boolean {
  return targets.some((target) => isAuthorizedIpcFrame(event, target.window, target.trustedUrl))
}
