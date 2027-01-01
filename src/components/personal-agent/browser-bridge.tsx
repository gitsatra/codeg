"use client"

import { useEffect } from "react"

import { useSessionViewerHost } from "@/components/message/session-viewer-host-context"
import { BLANK_PAGE_URL } from "@/lib/browser/browser-url"
import { PERSONAL_AGENT_EVENTS } from "@/stores/personal-agent-ui-store"

/** Opens the built-in browser in the assistants page's side panel, on the
 *  window event the chrome button sends. Lives inside the page's
 *  SessionViewerHost so the browser drawer is the same one links use (and
 *  shows beside the conversation rather than in the hidden file column). */
export function PersonalAgentBrowserBridge() {
  const host = useSessionViewerHost()
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: string } | undefined>).detail
      const url = detail?.url || BLANK_PAGE_URL
      host?.open({ kind: "browser", url })
    }
    window.addEventListener(PERSONAL_AGENT_EVENTS.openBrowser, onOpen)
    return () =>
      window.removeEventListener(PERSONAL_AGENT_EVENTS.openBrowser, onOpen)
  }, [host])
  return null
}
