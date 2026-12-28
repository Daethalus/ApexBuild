import { cn } from "cn"

/** A bar that says how much of something is used up. */
function Meter({
  label,
  percent,
  className,
  fillClassName,
}: {
  label: string
  percent: number
  className?: string
  fillClassName?: string
}) {
  const value = Math.min(100, Math.max(0, percent))
  return (
    <div
      aria-label={label}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={value}
      className={cn("h-1.5 overflow-hidden rounded-full bg-muted", className)}
      data-slot="meter"
      role="meter"
    >
      <div className={cn("h-full rounded-full", fillClassName)} style={{ width: `${value}%` }} />
    </div>
  )
}

export { Meter }
