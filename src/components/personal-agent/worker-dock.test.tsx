import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { DispatchInfo } from "@/lib/types"

const api = vi.hoisted(() => ({
  personalAgentDispatches: vi.fn(),
  personalAgentDispatchStop: vi.fn(async () => ({ ok: true })),
}))
vi.mock("@/lib/api", () => api)
vi.mock("sonner", () => ({ toast: { error: vi.fn(), message: vi.fn() } }))
const opened = vi.hoisted(() => ({ targets: [] as unknown[] }))
vi.mock("@/contexts/personal-agent-context", () => ({
  usePersonalAgent: () => ({ dispatchVersion: 0 }),
}))
vi.mock("./shared", () => ({
  StateChip: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
  canOpenWork: () => true,
  useOpenWork: () => (target: unknown) => opened.targets.push(target),
  workTargetOf: (d: { title: string; id: number }) => ({
    dispatchId: d.id,
    title: d.title,
  }),
}))

import { WorkerDock } from "./worker-dock"

function dispatch(
  id: number,
  state: DispatchInfo["state"],
  over: Partial<DispatchInfo> = {}
): DispatchInfo {
  return {
    id,
    mode: "session",
    title: `Task ${id}`,
    state,
    updated_at: "2027-01-01T00:00:00Z",
    work: {
      name: "Nova",
      agent_type: "pi",
      agent_options: { mode_id: null, config_values: { effort: "ultra" } },
      label_snapshot: null,
      instructions: "",
      category: "backend",
    },
  } as unknown as DispatchInfo
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  opened.targets = []
})

describe("WorkerDock", () => {
  it("lists only live workers for the assistant and opens or stops one", async () => {
    api.personalAgentDispatches.mockResolvedValue([
      dispatch(1, "running"),
      dispatch(2, "completed"),
      dispatch(3, "queued"),
    ])
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WorkerDock botId={7} />
      </NextIntlClientProvider>
    )
    const row = await screen.findByText("Task 1")
    expect(api.personalAgentDispatches).toHaveBeenCalledWith(null, 100, null, 7)
    expect(screen.getByText("Task 3")).toBeInTheDocument()
    expect(screen.queryByText("Task 2")).toBeNull()
    expect(screen.getAllByText("backend").length).toBeGreaterThan(0)
    expect(screen.getAllByText("ultra").length).toBeGreaterThan(0)

    fireEvent.click(row)
    expect(opened.targets).toHaveLength(1)

    const stopButtons = screen.getAllByRole("button", { name: "Stop worker" })
    fireEvent.click(stopButtons[0])
    await waitFor(() =>
      expect(api.personalAgentDispatchStop).toHaveBeenCalledWith(7, 1, {
        updatedAt: "2027-01-01T00:00:00Z",
      })
    )
  })

  it("renders nothing when no worker is live", async () => {
    api.personalAgentDispatches.mockResolvedValue([dispatch(2, "completed")])
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WorkerDock botId={7} />
      </NextIntlClientProvider>
    )
    await waitFor(() => expect(api.personalAgentDispatches).toHaveBeenCalled())
    expect(container.querySelector("[data-pa-worker-dock]")).toBeNull()
  })
})
