import './assets/main.css'

import { installRendererDebugLogging } from './debug/rendererLogging'
import { useAppStore } from './store/useAppStore'

async function enableRendererReporting(): Promise<void> {
  try {
    const { init, globalHandlersIntegration } = await import('@sentry/electron/renderer')
    init({
      defaultIntegrations: false,
      integrations: [globalHandlersIntegration()],
      maxBreadcrumbs: 0,
      dataCollection: { userInfo: false },
      beforeSend: (event) => (useAppStore.getState().v1ErrorReporting === true ? event : null)
    })
  } catch {
    console.error('Could not initialize renderer error reporting')
  }
}

async function start(): Promise<void> {
  if (window.plexo.initialState.reportingAvailability === 'configured') {
    // No renderer client until the first consent. Main checks again at the transport boundary.
    if (useAppStore.getState().v1ErrorReporting) await enableRendererReporting()
    else {
      const unsubscribe = useAppStore.subscribe((state) => {
        if (state.v1ErrorReporting) {
          unsubscribe()
          void enableRendererReporting()
        }
      })
    }
  }

  await import('./renderApp')
}

// Mirror renderer console output and uncaught errors into the main-process debug ring. Installed
// before startup so early failures are captured too.
installRendererDebugLogging()

void start()
