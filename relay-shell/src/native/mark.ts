/**
 * SCode's icon, drawn inline so it is there with the first paint. The same
 * drawing, with the name under it, is in the launcher's `index.html` (before this script runs), on
 * the app's enter page (`codeg-mobile-core`, `proxy/native.rs`) and on the
 * computer's page while it starts (`src/components/layout/codeg-mark.tsx`):
 * opening a computer shows it in one place all along.
 */
export function codegMark(className: string): HTMLImageElement {
  const icon = document.createElement("img")
  icon.src = "/logo.png"
  icon.alt = ""
  icon.setAttribute("aria-hidden", "true")
  icon.className = className
  return icon
}
