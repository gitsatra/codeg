/** SCode's icon (`/icon-192x192.png`), from the app's own icon so it is on
 *  screen before anything else could be fetched. */
export function CodegMark({ className }: { className?: string }) {
  return (
    // The icon is a local, already-sized asset drawn before hydration.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/icon-192x192.png"
      className={className}
      alt=""
      aria-hidden="true"
    />
  )
}
