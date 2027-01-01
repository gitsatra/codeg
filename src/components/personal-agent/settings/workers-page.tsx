"use client"

/**
 * An assistant's "Workers" page: the live runs it has handed out right now,
 * the worker assistants it can reuse, the reusable worker categories
 * (instructions, skills, MCP servers, plugins, per-category cap of at most
 * five, effort and a dedicated worker) and the dispatch concurrency shortcut
 * (4–8). Categories are saved item by item through the settings patch so
 * two windows never overwrite each other.
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { Bot, Plus, Square, Trash2, Users } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { usePersonalAgent } from "@/contexts/personal-agent-context"
import {
  personalAgentDispatchStop,
  personalAgentDispatches,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import type {
  DispatchInfo,
  DispatchState,
  PersonalAgentInfo,
  WorkerCategory,
} from "@/lib/types"
import { useRoster } from "@/stores/personal-agent-roster-store"
import { usePersonalAgentUi } from "@/stores/personal-agent-ui-store"

import {
  canOpenWork,
  StateChip,
  useOpenWork,
  workTargetOf,
} from "../shared"
import { useSettingsPatch } from "./use-settings"

const ACTIVE: ReadonlySet<DispatchState> = new Set<DispatchState>([
  "queued",
  "running",
  "waiting_input",
])

const CONCURRENCY_CHOICES = [4, 5, 6, 7, 8] as const

function splitList(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function CategoryCard({
  cat,
  workers,
  disabled,
  onSave,
  onDelete,
}: {
  cat: WorkerCategory
  workers: { uid?: string | null; name?: string; id: number }[]
  disabled: boolean
  onSave: (next: WorkerCategory) => void
  onDelete: () => void
}) {
  const t = useTranslations("PersonalAgent.settings.workers")
  const [name, setName] = useState(cat.name)
  const [instructions, setInstructions] = useState(cat.instructions)
  const [skills, setSkills] = useState(cat.skills.join(", "))
  const [mcp, setMcp] = useState(cat.mcp_servers.join(", "))
  const [plugins, setPlugins] = useState(cat.plugins.join(", "))
  const [maxWorkers, setMaxWorkers] = useState(String(cat.max_workers))

  const commitText = () => {
    onSave({
      ...cat,
      name: name.trim() || cat.name,
      instructions: instructions.trim(),
      skills: splitList(skills),
      mcp_servers: splitList(mcp),
      plugins: splitList(plugins),
    })
  }
  const commitMax = () => {
    const n = Number(maxWorkers)
    const next = Number.isFinite(n) ? Math.min(5, Math.max(1, Math.round(n))) : cat.max_workers
    setMaxWorkers(String(next))
    if (next !== cat.max_workers) onSave({ ...cat, max_workers: next })
  }

  return (
    <div
      className="flex flex-col gap-2.5 rounded-lg border border-border/60 p-3"
      data-pa-worker-category={cat.id}
    >
      <div className="flex items-center gap-2">
        <Input
          value={name}
          disabled={disabled}
          onChange={(e) => setName(e.target.value)}
          onBlur={commitText}
          aria-label={t("categoryName")}
          className="h-8 flex-1 bg-background text-sm font-medium"
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          disabled={disabled}
          onClick={onDelete}
          aria-label={t("deleteCategory")}
          title={t("deleteCategory")}
          className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
        >
          <Trash2 className="size-3.5" aria-hidden />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="flex items-center gap-1.5">
          <span className="text-muted-foreground">{t("maxWorkers")}</span>
          <Input
            type="number"
            min={1}
            max={5}
            value={maxWorkers}
            disabled={disabled}
            onChange={(e) => setMaxWorkers(e.target.value)}
            onBlur={commitMax}
            aria-label={t("maxWorkers")}
            className="h-7 w-14 bg-background text-center"
          />
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-muted-foreground">{t("effort")}</span>
          <select
            value={cat.effort ?? ""}
            disabled={disabled}
            onChange={(e) =>
              onSave({
                ...cat,
                effort: (e.target.value || null) as WorkerCategory["effort"],
              })
            }
            aria-label={t("effort")}
            className="h-7 rounded-md border border-border bg-background px-1.5 text-xs"
          >
            <option value="">{t("effortDefault")}</option>
            <option value="low">low</option>
            <option value="high">high</option>
            <option value="ultra">ultra</option>
          </select>
        </label>
        <label className="flex min-w-[10rem] flex-1 items-center gap-1.5">
          <span className="text-muted-foreground">{t("dedicatedWorker")}</span>
          <select
            value={cat.bot_uid ?? ""}
            disabled={disabled}
            onChange={(e) =>
              onSave({ ...cat, bot_uid: e.target.value || null })
            }
            aria-label={t("dedicatedWorker")}
            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-1.5 text-xs"
          >
            <option value="">{t("noDedicatedWorker")}</option>
            {workers.map((w) => (
              <option key={w.id} value={w.uid ?? ""}>
                {w.name || `#${w.id}`}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        <Input
          value={skills}
          disabled={disabled}
          onChange={(e) => setSkills(e.target.value)}
          onBlur={commitText}
          placeholder={t("skillsPlaceholder")}
          aria-label={t("skills")}
          className="h-8 bg-background text-xs"
        />
        <Input
          value={mcp}
          disabled={disabled}
          onChange={(e) => setMcp(e.target.value)}
          onBlur={commitText}
          placeholder={t("mcpPlaceholder")}
          aria-label={t("mcpServers")}
          className="h-8 bg-background text-xs"
        />
        <Input
          value={plugins}
          disabled={disabled}
          onChange={(e) => setPlugins(e.target.value)}
          onBlur={commitText}
          placeholder={t("pluginsPlaceholder")}
          aria-label={t("plugins")}
          className="h-8 bg-background text-xs"
        />
      </div>
      <Textarea
        value={instructions}
        disabled={disabled}
        onChange={(e) => setInstructions(e.target.value)}
        onBlur={commitText}
        placeholder={t("instructionsPlaceholder")}
        aria-label={t("instructions")}
        rows={2}
        className="min-h-16 bg-background text-xs"
      />
    </div>
  )
}

export function WorkersPage({
  agent,
  bot,
  disabled,
}: {
  agent: PersonalAgentInfo
  bot: number | null
  disabled: boolean
}) {
  const t = useTranslations("PersonalAgent.settings.workers")
  const { dispatchVersion } = usePersonalAgent()
  const roster = useRoster() ?? []
  const openBotPage = usePersonalAgentUi((s) => s.openBotPage)
  const openWork = useOpenWork()
  const { patch } = useSettingsPatch(bot)
  const workers = roster.filter((e) => e.kind === "worker")
  const categories = agent.settings.worker_categories ?? []
  const [runs, setRuns] = useState<DispatchInfo[]>([])
  const [busy, setBusy] = useState<number | null>(null)

  const refresh = useCallback(async () => {
    try {
      const list = await personalAgentDispatches(null, 100, null, agent.id)
      setRuns(list.filter((d) => ACTIVE.has(d.state)))
    } catch {
      // Keep last known rows.
    }
  }, [agent.id])

  useEffect(() => {
    void refresh()
  }, [refresh, dispatchVersion])

  const saveCategories = (next: WorkerCategory[]) =>
    void patch([{ key: "own.worker_categories", value: next }])

  const addCategory = () => {
    let n = categories.length + 1
    const ids = new Set(categories.map((c) => c.id))
    let id = `workers-${n}`
    while (ids.has(id)) {
      n += 1
      id = `workers-${n}`
    }
    saveCategories([
      ...categories,
      {
        id,
        name: t("newCategory"),
        instructions: "",
        skills: [],
        mcp_servers: [],
        plugins: [],
        max_workers: 5,
        effort: null,
        bot_uid: null,
      },
    ])
  }

  const stop = async (d: DispatchInfo) => {
    setBusy(d.id)
    try {
      await personalAgentDispatchStop(agent.id, d.id, {
        updatedAt: d.updated_at,
      })
      await refresh()
    } catch (e) {
      toast.error(toErrorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const assignWorker = (workerUid: string, categoryId: string) => {
    const next = categories.map((c) => {
      if (c.id === categoryId) return { ...c, bot_uid: workerUid || null }
      if (c.bot_uid === workerUid) return { ...c, bot_uid: null }
      return c
    })
    saveCategories(next)
  }

  return (
    <div
      className="flex flex-col gap-4"
      data-pa-settings-page="workers"
    >
      <section className="flex flex-col gap-2" data-pa-workers-runs>
        <h3 className="text-xs font-medium text-muted-foreground">
          {t("activeRuns")}
        </h3>
        {runs.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border/60 p-3 text-xs text-muted-foreground">
            {t("noActiveRuns")}
          </p>
        ) : (
          <div className="flex flex-col rounded-lg border border-border/60">
            {runs.map((d) => {
              const target = workTargetOf(d)
              const effort = d.work.agent_options?.config_values?.effort ?? null
              return (
                <div
                  key={d.id}
                  data-pa-worker-run={d.id}
                  className="flex items-center gap-2 border-b border-border/40 px-3 py-2 text-xs last:border-b-0"
                >
                  <StateChip state={d.state}>
                    {t(`runState.${d.state}` as "runState.running")}
                  </StateChip>
                  <button
                    type="button"
                    disabled={!canOpenWork(target)}
                    onClick={() => openWork(target)}
                    className="min-w-0 flex-1 truncate text-left text-foreground hover:underline"
                  >
                    {d.title}
                  </button>
                  {d.work.category ? (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {d.work.category}
                    </span>
                  ) : null}
                  {effort ? (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {effort}
                    </span>
                  ) : null}
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    disabled={disabled || busy === d.id}
                    onClick={() => void stop(d)}
                    aria-label={t("stopRun")}
                    title={t("stopRun")}
                    className="size-6 shrink-0 text-muted-foreground hover:text-destructive"
                  >
                    <Square className="size-3" fill="currentColor" aria-hidden />
                  </Button>
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2" data-pa-workers-list>
        <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Users className="size-3.5" aria-hidden />
          {t("workersTitle")}
        </h3>
        {workers.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border/60 p-3 text-xs text-muted-foreground">
            {t("noWorkers")}
          </p>
        ) : (
          <div className="flex flex-col rounded-lg border border-border/60">
            {workers.map((w) => {
              const owned = categories.find(
                (c) => w.uid != null && c.bot_uid === w.uid
              )
              return (
                <div
                  key={w.id}
                  data-pa-worker-entry={w.id}
                  className="flex flex-wrap items-center gap-2 border-b border-border/40 px-3 py-2 text-xs last:border-b-0"
                >
                  <Bot className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-foreground">
                    {w.name || `#${w.id}`}
                  </span>
                  <select
                    value={owned?.id ?? ""}
                    disabled={disabled}
                    aria-label={t("workerCategory", { name: w.name || `#${w.id}` })}
                    onChange={(e) => assignWorker(w.uid ?? "", e.target.value)}
                    className="h-7 max-w-40 rounded-md border border-border bg-background px-1.5 text-xs"
                  >
                    <option value="">{t("unassigned")}</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name || c.id}
                      </option>
                    ))}
                  </select>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => openBotPage("identity", { bot: w.id })}
                  >
                    {t("openWorker")}
                  </Button>
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2" data-pa-worker-categories>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            {t("categoriesTitle")}
          </h3>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={disabled}
            onClick={addCategory}
            data-pa-add-category
          >
            <Plus className="size-3" aria-hidden />
            {t("addCategory")}
          </Button>
        </div>
        {categories.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border/60 p-3 text-xs text-muted-foreground">
            {t("noCategories")}
          </p>
        ) : (
          categories.map((cat) => (
            <CategoryCard
              key={cat.id}
              cat={cat}
              workers={workers}
              disabled={disabled}
              onSave={(next) =>
                saveCategories(
                  categories.map((c) => (c.id === cat.id ? next : c))
                )
              }
              onDelete={() =>
                saveCategories(categories.filter((c) => c.id !== cat.id))
              }
            />
          ))
        )}
      </section>

      <section className="flex flex-col gap-2" data-pa-worker-concurrency>
        <h3 className="text-xs font-medium text-muted-foreground">
          {t("concurrency")}
        </h3>
        <div className="flex flex-wrap items-center gap-1.5">
          {CONCURRENCY_CHOICES.map((n) => (
            <Button
              key={n}
              type="button"
              size="xs"
              variant={
                agent.settings.dispatch_concurrency === n
                  ? "default"
                  : "outline"
              }
              disabled={disabled}
              data-pa-concurrency-choice={n}
              onClick={() =>
                void patch([{ key: "own.dispatch_concurrency", value: n }])
              }
            >
              {n}
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{t("concurrencyHint")}</p>
      </section>
    </div>
  )
}
