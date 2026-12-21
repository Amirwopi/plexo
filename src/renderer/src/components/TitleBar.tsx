import { Bug } from 'lucide-react'
import { TITLE_BAR_HEIGHT } from '../theme'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

/** Window title strip above the Windows and Linux native controls. */
export function TitleBar(): React.JSX.Element {
  return (
    <div
      style={{ height: TITLE_BAR_HEIGHT }}
      className="relative flex shrink-0 items-center justify-center border-b-[0.5px] border-border bg-card px-[140px] [-webkit-app-region:drag]"
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label="Open Advanced Debug"
              onClick={() => void window.plexo.openDebugWindow().catch(() => {})}
              className="absolute top-1/2 left-2.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-[var(--text-tertiary)] outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [-webkit-app-region:no-drag]"
            >
              <Bug className="size-3.5" />
            </button>
          }
        />
        <TooltipContent>Advanced Debug (Ctrl+Shift+D)</TooltipContent>
      </Tooltip>
      <div className="truncate font-sans text-[13px] leading-none font-semibold text-[var(--text-secondary)]">
        Plexo
      </div>
    </div>
  )
}
