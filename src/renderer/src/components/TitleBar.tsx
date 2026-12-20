import { TITLE_BAR_HEIGHT } from '../theme'

/** Window title strip above the Windows and Linux native controls. */
export function TitleBar(): React.JSX.Element {
  return (
    <div
      style={{ height: TITLE_BAR_HEIGHT }}
      className="flex shrink-0 items-center justify-center border-b-[0.5px] border-border bg-card px-[140px] [-webkit-app-region:drag]"
    >
      <div className="truncate font-sans text-[13px] leading-none font-semibold text-[var(--text-secondary)]">
        Plexo
      </div>
    </div>
  )
}
