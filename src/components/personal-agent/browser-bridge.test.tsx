import { act, render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { SessionViewerHostContext } from "@/components/message/session-viewer-host-context"
import { PERSONAL_AGENT_EVENTS } from "@/stores/personal-agent-ui-store"

import { PersonalAgentBrowserBridge } from "./browser-bridge"

describe("the assistant page's browser side panel", () => {
  it("opens the built-in browser beside the conversation on the chrome button's event", () => {
    const open = vi.fn()
    render(
      <SessionViewerHostContext.Provider value={{ open }}>
        <PersonalAgentBrowserBridge />
      </SessionViewerHostContext.Provider>
    )
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PERSONAL_AGENT_EVENTS.openBrowser)
      )
    })
    expect(open).toHaveBeenCalledWith({ kind: "browser", url: "about:blank" })
  })
})
