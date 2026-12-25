/** The Vroom mark: the slanted v of the wordmark, white on trail red. Same drawing as public/icons/icon.svg. */
export function AppMark({ size = 48 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" aria-hidden="true">
      <rect width="512" height="512" rx="114" fill="#f0431f" />
      <path
        fill="#fff"
        transform="translate(91.5 141.3) scale(2.294)"
        d="M30.4 100 9.2 0H44.5L53.3 58.3L55 72.4H56.5L63.5 58.4L96.6 0H134.2L72 100Z"
      />
    </svg>
  );
}
