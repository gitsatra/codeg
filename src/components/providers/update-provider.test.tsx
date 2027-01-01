import { act, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AppUpdateState } from "@/lib/updater"

// SatraCode fork: upstream Codeg updates are disabled. These tests pin that the
// provider never polls the release manifest, never starts a download, and
// exposes no available update even when the backend would answer with one.

let snapshot: AppUpdateState = { seq: 0, status: "idle" }
const call = vi.fn(async (endpoint: string) => {
  if (endpoint === "app_update_state") return snapshot
  if (endpoint === "check_app_update") {
    return {
      currentVersion: "0.21.7",
      update: { version: "9.9.9", body: "new", date: null },
      selfUpdateSupported: true,
      liveProgress: true,
      runtime: "standalone",
      rollbackAvailable: false,
    }
  }
  if (endpoint === "app_update_status") {
    return {
      currentVersion: "0.21.7",
      selfUpdateSupported: false,
      capability: "supervised",
      runtime: "standalone",
      restartDelayMs: 2000,
      rollbackAvailable: false,
      liveProgress: true,
    }
  }
  throw new Error(`unexpected endpoint: ${endpoint}`)
})
const subscribe = vi.fn(async () => () => {})
const onReconnect = vi.fn(() => () => {})

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call, subscribe, onReconnect }),
  isDesktop: () => false,
  isRemoteDesktopMode: () => false,
  getActiveRemoteConnectionId: () => null,
}))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { UpdateProvider, useAppUpdate } from "./update-provider"
import enMessages from "@/i18n/messages/en.json"

function Probe() {
  const u = useAppUpdate()
  return (
    <div>
      <span data-testid="state">
        {u?.state.status} #{u?.state.seq}
      </span>
      <span data-testid="available">{u?.available?.version ?? "none"}</span>
      <span data-testid="checking">{String(u?.checking)}</span>
      <span data-testid="can-install">{String(u?.canInstallInPlace)}</span>
      <button onClick={() => void u?.checkNow({ silent: false })}>check</button>
      <button onClick={() => void u?.startUpdate()}>update</button>
    </div>
  )
}

const renderProvider = () =>
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <UpdateProvider>
        <Probe />
      </UpdateProvider>
    </NextIntlClientProvider>
  )

const checkCalls = () =>
  call.mock.calls.filter(([endpoint]) => endpoint === "check_app_update").length
const startCalls = () =>
  call.mock.calls.filter(([endpoint]) => endpoint === "perform_app_update")
    .length

beforeEach(() => {
  vi.useFakeTimers()
  call.mockClear()
  subscribe.mockClear()
  onReconnect.mockClear()
  snapshot = { seq: 0, status: "idle" }
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("UpdateProvider — upstream updates disabled", () => {
  it("never polls the release manifest on mount or over a day", async () => {
    renderProvider()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    })
    expect(checkCalls()).toBe(0)
    expect(screen.getByTestId("available").textContent).toBe("none")
    expect(screen.getByTestId("can-install").textContent).toBe("false")
  })

  it("keeps manual check as a no-op with no backend call", async () => {
    renderProvider()
    await act(async () => {
      screen.getByText("check").click()
      await Promise.resolve()
    })
    expect(checkCalls()).toBe(0)
    expect(screen.getByTestId("checking").textContent).toBe("false")
    expect(screen.getByTestId("available").textContent).toBe("none")
  })

  it("never starts a download when startUpdate is invoked", async () => {
    renderProvider()
    await act(async () => {
      screen.getByText("update").click()
      await Promise.resolve()
    })
    expect(startCalls()).toBe(0)
  })

  it("still hydrates the local lifecycle state", async () => {
    snapshot = { seq: 3, status: "ready_to_restart" }
    await act(async () => {
      renderProvider()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId("state").textContent).toBe("ready_to_restart #3")
  })
})
