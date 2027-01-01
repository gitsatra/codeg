import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { PersonalAgentInfo } from "@/lib/types"

const api = vi.hoisted(() => ({
  personalAgentDispatches: vi.fn(async () => []),
  personalAgentDispatchStop: vi.fn(async () => ({ ok: true })),
  personalAgentSettingsPatch: vi.fn(async () => []),
}))
vi.mock("@/lib/api", () => api)
vi.mock("sonner", () => ({ toast: { error: vi.fn(), message: vi.fn() } }))
vi.mock("@/contexts/personal-agent-context", () => ({
  usePersonalAgent: () => ({ dispatchVersion: 0 }),
}))
vi.mock("@/stores/personal-agent-roster-store", () => ({
  useRoster: () => [
    {
      id: 7,
      uid: "u7",
      name: "Reviewer",
      kind: "worker",
    },
  ],
}))
vi.mock("../shared", () => ({
  StateChip: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
  canOpenWork: () => true,
  useOpenWork: () => () => {},
  workTargetOf: (d: { id: number; title: string }) => d,
}))

import { WorkersPage } from "./workers-page"

function agent(over: Partial<PersonalAgentInfo> = {}): PersonalAgentInfo {
  return {
    id: 1,
    name: "Nova",
    kind: "primary",
    settings: {
      auto_compact_percent: 50,
      compact_command: null,
      compact_command_agent: null,
      handoff_budget_chars: 32000,
      dispatch_concurrency: 4,
      skill_enabled: true,
      worker_categories: [
        {
          id: "backend",
          name: "Backend",
          instructions: "Keep tests green.",
          skills: ["scope-guard"],
          mcp_servers: ["browser"],
          plugins: [],
          max_workers: 5,
          effort: "high",
          bot_uid: null,
        },
      ],
    },
    ...over,
  } as unknown as PersonalAgentInfo
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe("WorkersPage", () => {
  it("shows workers, assigns a category and adds a new category", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WorkersPage agent={agent()} bot={null} disabled={false} />
      </NextIntlClientProvider>
    )
    expect(screen.getAllByText("Reviewer").length).toBeGreaterThan(0)
    const select = screen.getByLabelText("Category for Reviewer")
    fireEvent.change(select, { target: { value: "backend" } })
    await waitFor(() =>
      expect(api.personalAgentSettingsPatch).toHaveBeenCalledWith(
        [
          {
            key: "own.worker_categories",
            value: [
              expect.objectContaining({ id: "backend", bot_uid: "u7" }),
            ],
          },
        ],
        null
      )
    )

    fireEvent.click(screen.getByText("Add category"))
    await waitFor(() =>
      expect(api.personalAgentSettingsPatch).toHaveBeenLastCalledWith(
        [
          {
            key: "own.worker_categories",
            value: expect.arrayContaining([
              expect.objectContaining({ id: "backend" }),
              expect.objectContaining({ name: "New category", max_workers: 5 }),
            ]),
          },
        ],
        null
      )
    )
  })

  it("sets concurrency from the 4–8 shortcuts and saves category instructions on blur", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WorkersPage agent={agent()} bot={null} disabled={false} />
      </NextIntlClientProvider>
    )
    fireEvent.click(screen.getByText("6"))
    await waitFor(() =>
      expect(api.personalAgentSettingsPatch).toHaveBeenCalledWith(
        [{ key: "own.dispatch_concurrency", value: 6 }],
        null
      )
    )
    const name = screen.getByLabelText("Category name")
    fireEvent.change(name, { target: { value: "Core" } })
    fireEvent.blur(name)
    await waitFor(() =>
      expect(api.personalAgentSettingsPatch).toHaveBeenLastCalledWith(
        [
          {
            key: "own.worker_categories",
            value: [expect.objectContaining({ id: "backend", name: "Core" })],
          },
        ],
        null
      )
    )
  })
})
