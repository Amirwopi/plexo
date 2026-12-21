import '../assets/main.css'
import './debug.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { DebugApp } from './DebugApp'
import { installRendererDebugLogging } from './rendererLogging'

installRendererDebugLogging()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DebugApp />
  </StrictMode>
)
