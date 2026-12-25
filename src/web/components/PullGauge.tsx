import { useId } from 'preact/hooks';
import { computeNeedleAngle, type PullState } from '../lib/pull-to-refresh.ts';

export interface PullGaugeProps {
  /** Pull progress in [0, 1]. */
  progress: number;
  state: PullState;
  /** Override for reduced-motion rendering (useful for tests/harnesses; CSS media query also applies). */
  reducedMotion?: boolean;
}

/** Semicircle arc length for r = 27 (pi * 27). */
const ARC_RADIUS = 27;
const ARC_LENGTH = Number((Math.PI * ARC_RADIUS).toFixed(3));

/** Tick angles across the semicircular dial (-90 deg left to +90 deg right). */
const TICK_ANGLES = [-90, -45, 0, 45, 90] as const;

/**
 * Pure presentational semicircular speedometer gauge for pull-to-refresh.
 * Uses CSS custom properties (`--ptr-progress`, `--ptr-angle`) so live touch updates
 * can drive needle rotation and arc fill without re-rendering the Preact subtree,
 * while standalone renders (tests / screenshot harness) work directly from props.
 */
export function PullGauge({ progress, state, reducedMotion = false }: PullGaugeProps) {
  const glowId = useId();
  const clamped = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  const displayProgress = state === 'ready' || state === 'loading' ? 1 : clamped;
  const angle = computeNeedleAngle(displayProgress, state, reducedMotion);

  const classes = ['ptr-gauge', `ptr-gauge--${state}`, reducedMotion ? 'ptr-gauge--reduced' : '']
    .filter(Boolean)
    .join(' ');

  const style = `--ptr-gauge-progress:${displayProgress};--ptr-gauge-angle:${angle}deg`;

  return (
    <div class={classes} style={style} aria-hidden="true">
      <svg
        class="ptr-gauge__svg"
        width="72"
        height="40"
        viewBox="0 0 72 40"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        <defs>
          <radialGradient id={glowId} cx="50%" cy="88%" r="60%">
            <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.34" />
            <stop offset="100%" stop-color="var(--accent)" stop-opacity="0" />
          </radialGradient>
        </defs>

        {/* Soft glow shown in ready/loading states via opacity only */}
        <circle class="ptr-gauge__glow" cx="36" cy="35" r="32" fill={`url(#${glowId})`} />

        {/* Subtle dial ticks */}
        <g class="ptr-gauge__ticks">
          {TICK_ANGLES.map((deg) => {
            const rad = ((deg - 90) * Math.PI) / 180;
            const x1 = 36 + Math.cos(rad) * 21.5;
            const y1 = 35 + Math.sin(rad) * 21.5;
            const x2 = 36 + Math.cos(rad) * 24;
            const y2 = 35 + Math.sin(rad) * 24;
            return (
              <line
                key={deg}
                x1={x1.toFixed(2)}
                y1={y1.toFixed(2)}
                x2={x2.toFixed(2)}
                y2={y2.toFixed(2)}
                stroke="currentColor"
                stroke-width="1.35"
                stroke-linecap="round"
              />
            );
          })}
        </g>

        {/* Background semicircular track */}
        <path
          class="ptr-gauge__track"
          d="M 9 35 A 27 27 0 0 1 63 35"
          stroke="currentColor"
          stroke-width="3.75"
          stroke-linecap="round"
        />

        {/* Active teal arc following the needle */}
        <path
          class="ptr-gauge__arc"
          d="M 9 35 A 27 27 0 0 1 63 35"
          stroke="var(--accent)"
          stroke-width="3.75"
          stroke-linecap="round"
          stroke-dasharray={ARC_LENGTH}
        />

        {/* Rotating needle (transform-only GPU composited) */}
        <g class="ptr-gauge__needle">
          <line x1="36" y1="35" x2="36" y2="12.5" stroke="var(--accent)" stroke-width="2.2" stroke-linecap="round" />
          <circle cx="36" cy="35" r="3.2" fill="currentColor" />
          <circle cx="36" cy="35" r="1.5" fill="var(--accent)" />
        </g>
      </svg>
    </div>
  );
}
