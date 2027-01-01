"use client"

/**
 * Live workers of the assistant shown, docked at the bottom of the page
 * above the composer: only the dispatches this assistant is running now
 * (queued, running, waiting for input). Each row shows its state, title,
 * frozen category/effort and lets the owner open the work or stop it.
 * Reads the dispatch list cheaply (local command, no model call) and
 * refreshes on dispatch pushes with a slow fallback poll.
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { Square, ChevronRight } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { usePersonalAgent } from "@/contexts/personal-agent-context"
import {
  personalAgentDispatchStop,
  personalAgentDispatches,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import type { DispatchInfo, DispatchState } from "@/lib/types"
import { cn } from "@/lib/utils"

import { canOpenWork, StateChip, useOpenWork, workTargetOf } from "./shared"

const ACTIVE: ReadonlySet<DispatchState> = new Set<DispatchState>([
  "queued",
  "running",
  "waiting_input",
])

/** How often the list is read again where no push arrives. */
const FALLBACK_POLL_MS = 10_000

export function WorkerDock({ botId }: { botId: number | null }) {
  const t = useTranslations("PersonalAgent.workerDock")
  const { dispatchVersion } = usePersonalAgent()
  const openWork = useOpenWork()
  const [items, setItems] = useState<DispatchInfo[]>([])
  const [busy, setBusy] = useState<number | null>(null)

  const refresh = useCallback(async () => {
    try {
      const list = await personalAgentDispatches(null, 100, null, botId)
      setItems(list.filter((d) => ACTIVE.has(d.state)))
    } catch {
      // A read that failed leaves the last known rows; the page still works.
    }
  }, [botId])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), FALLBACK_POLL_MS)
    return () => window.clearInterval(timer)
  }, [refresh, dispatchVersion])

  if (items.length === 0) return null

  const stop = async (d: DispatchInfo) => {
    setBusy(d.id)
    try {
      await personalAgentDispatchStop(botId, d.id, { updatedAt: d.updated_at })
      await refresh()
    } catch (e) {
      toast.error(toErrorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div
      className="mx-auto w-full chat-content-w shrink-0 px-4 pb-1"
      data-pa-worker-dock
    >
      <div className="flex max-h-40 flex-col overflow-y-auto rounded-lg border border-border/60 bg-muted/30">
        {items.map((d) => {
          const target = workTargetOf(d)
          const openable = canOpenWork(target)
          const effort =
            d.work.agent_options?.config_values?.effort ?? null
          return (
            <div
              key={d.id}
              data-pa-worker-row={d.id}
              className="flex items-center gap-2 border-b border-border/40 px-2.5 py-1.5 text-xs last:border-b-0"
            >
              <StateChip state={d.state} className="shrink-0">
                {t(`state.${d.state === "waiting_input" ? "waiting_input" : d.state}` as "state.running")}
              </StateChip>
              <button
                type="button"
                disabled={!openable}
                onClick={() => openWork(target)}
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-1.5 text-left text-foreground",
                  openable ? "hover:underline" : "cursor-default"
                )}
                title={d.title}
              >
                <span className="truncate">{d.title}</span>
                <ChevronRight className="size-3 shrink-0 opacity-50 rtl:rotate-180" aria-hidden />
              </button>
              {d.work.category ? (
                <span className="hidden shrink-0 rounded bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline">
                  {d.work.category}
                </span>
              ) : null}
              {effort ? (
                <span
                  className={cn(
                    "hidden shrink-0 rounded px-1.5 py-0.5 text-[10px] sm:inline",
                    effort === "ultra"
                      ? "bg-violet-500/15 text-violet-700 dark:text-violet-300"
                      : "bg-muted text-muted-foreground"
                  )}
                >
                  {effort}
                </span>
              ) : null}
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-6 shrink-0 text-muted-foreground hover:text-destructive"
                disabled={busy === d.id}
                onClick={() => void stop(d)}
                aria-label={t("stop")}
                title={t("stop")}
              >
                <Square className="size-3" fill="currentColor" aria-hidden />
              </Button>
            </div>
          )
        })}
      </div>
    </div>
  )
}
