import { useEffect } from 'react'

/** Global ⌘⇧D / Ctrl+Shift+D shortcut to open (or focus) the Advanced Debug window. */
export function useDebugShortcut(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((!event.ctrlKey && !event.metaKey) || !event.shiftKey || event.altKey) return
      if (event.key.toLowerCase() !== 'd') return
      event.preventDefault()
      void window.plexo.openDebugWindow().catch(() => {})
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
