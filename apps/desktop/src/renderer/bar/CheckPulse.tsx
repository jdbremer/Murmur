import { useEffect, useRef } from 'react'

import { checkPulseScale } from './level'

/**
 * The ✓ pulse (PLAN §2.1 "Inserted"). Small enough to be an SVG with an
 * animated transform rather than another canvas. Tinted the same green as the
 * capsule's success glow, with a soft halo of its own.
 */
export function CheckPulse({ reducedMotion }: { reducedMotion: boolean }): React.JSX.Element {
  const ref = useRef<SVGSVGElement | null>(null)

  useEffect(() => {
    const element = ref.current
    if (!element || reducedMotion) return
    let frame = 0
    let start = 0
    const step = (timestamp: number): void => {
      if (start === 0) start = timestamp
      const scale = checkPulseScale(timestamp - start)
      element.style.transform = `scale(${scale.toFixed(3)})`
      if (timestamp - start < 340) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [reducedMotion])

  return (
    <svg
      ref={ref}
      viewBox="0 0 24 24"
      aria-hidden="true"
      width={14}
      height={14}
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{
        transformOrigin: 'center',
        color: '#86efac',
        filter: 'drop-shadow(0 0 5px rgba(110,231,168,0.55))',
      }}
    >
      {/* pathLength=1 normalises the dash space so the draw-on keyframes in
          bar.css can speak in fractions instead of measured pixels. */}
      <path d="m5 12.5 4.5 4.5L19 7" pathLength={1} className="bar-check-draw" />
    </svg>
  )
}
