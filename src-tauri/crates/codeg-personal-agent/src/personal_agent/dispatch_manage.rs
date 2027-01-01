//! `dispatch_list` and `dispatch_read`: an assistant's own workers at a glance
//! and one worker in detail, matching Orca's worker list/read management.

use serde_json::{json, Value};

use super::dispatch::{mode_label, state_sentence};
use super::engine::{enum_str, PersonalAgentEngine};
use super::tools::ToolOutcome;
use crate::db::entities::personal_agent_dispatch::{DispatchMode, DispatchState};
use crate::db::service::personal_agent_service as svc;

fn stamp(t: &chrono::DateTime<chrono::Utc>) -> String {
    t.format("%Y-%m-%d %H:%M UTC").to_string()
}

fn clip(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max).collect();
    out.push('…');
    out
}

impl PersonalAgentEngine {
    /// `dispatch_list`: this assistant's own dispatches, newest first,
    /// filterable by state group and/or mode.
    pub(super) async fn dispatch_list_call(&self, args: &Value) -> ToolOutcome {
        let bot = self.bot().await;
        let limit = args
            .get("limit")
            .and_then(|v| v.as_i64())
            .unwrap_or(20)
            .clamp(1, 100) as u64;
        let state_filter = args.get("state").and_then(|v| v.as_str()).unwrap_or("all");
        let states: Vec<DispatchState> = match state_filter {
            "all" => Vec::new(),
            "active" => vec![
                DispatchState::Queued,
                DispatchState::Running,
                DispatchState::WaitingInput,
                DispatchState::Review,
            ],
            "queued" => vec![DispatchState::Queued],
            "running" => vec![DispatchState::Running, DispatchState::WaitingInput],
            "review" => vec![DispatchState::Review],
            "done" => vec![DispatchState::Completed],
            "failed" => vec![DispatchState::Failed, DispatchState::Interrupted],
            "canceled" => vec![DispatchState::Canceled],
            _ => {
                return ToolOutcome::refused(
                    "`state` must be all, active, queued, running, review, done, failed or canceled",
                )
            }
        };
        let mode = match args.get("mode").and_then(|v| v.as_str()) {
            None | Some("all") => None,
            Some("task") => Some(DispatchMode::Task),
            Some("chat") => Some(DispatchMode::Chat),
            Some("session") => Some(DispatchMode::Session),
            Some(_) => return ToolOutcome::refused("`mode` must be task, chat, session or all"),
        };
        let rows = match svc::list_dispatches(&self.db.conn, bot, &states, mode, limit).await {
            Ok(rows) => rows,
            Err(e) => return ToolOutcome::refused(e.to_string()),
        };
        if rows.is_empty() {
            return ToolOutcome::ok("No dispatches matched.", json!({ "dispatches": [] }));
        }
        let mut lines = Vec::new();
        let mut items = Vec::new();
        for d in &rows {
            let state = enum_str(&d.state);
            let mut line = format!(
                "d{} [{} · {}] {} · updated {}",
                d.id,
                state,
                mode_label(d.mode),
                clip(&d.title, 120),
                stamp(&d.updated_at)
            );
            if let Some(task) = d.work_task_id {
                line.push_str(&format!(" · task #{task}"));
            }
            if let Some(err) = d.error.as_deref().filter(|s| !s.trim().is_empty()) {
                line.push_str(&format!(" · error: {}", clip(err, 120).replace('\n', " ")));
            }
            lines.push(line);
            items.push(json!({
                "dispatch_id": d.id,
                "state": state,
                "mode": enum_str(&d.mode),
                "title": d.title,
                "work_task_id": d.work_task_id,
                "conversation_id": d.conversation_id,
                "updated_at": stamp(&d.updated_at),
                "has_error": d.error.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false),
            }));
        }
        ToolOutcome::ok(
            lines.join("\n"),
            json!({ "dispatches": items, "shown": items.len() }),
        )
    }

    /// `dispatch_read`: one of this assistant's dispatches in detail.
    pub(super) async fn dispatch_read_call(&self, args: &Value) -> ToolOutcome {
        let Some(id) = args
            .get("dispatch_id")
            .and_then(|v| super::marked_id(v, 'd'))
        else {
            return ToolOutcome::refused("`dispatch_id` is required");
        };
        let d = match svc::get_dispatch_of(&self.db.conn, self.bot().await, id).await {
            Ok(Some(d)) => d,
            Ok(None) => {
                return ToolOutcome::refused(format!(
                    "dispatch d{id} does not exist or belongs to another assistant"
                ))
            }
            Err(e) => return ToolOutcome::refused(e.to_string()),
        };
        let state = enum_str(&d.state);
        let mut lines = vec![format!(
            "d{} — {} ({}) · {} · {}",
            d.id,
            clip(&d.title, 120),
            mode_label(d.mode),
            state,
            state_sentence(d.state)
        )];
        if let Some(task) = d.work_task_id {
            lines.push(format!("task: #{task}"));
        }
        if let Some(conv) = d.conversation_id {
            lines.push(format!("conversation: #{conv}"));
        }
        if let Some(folder) = d.folder_id {
            lines.push(format!("project: #{folder}"));
        }
        lines.push(format!("created: {}", stamp(&d.created_at)));
        lines.push(format!("updated: {}", stamp(&d.updated_at)));
        if let Some(done) = d.finished_at {
            lines.push(format!("finished: {}", stamp(&done)));
        }
        lines.push(format!("turns: {}", d.turns));
        if let Some(deliverable) = d.deliverable.as_deref().filter(|s| !s.trim().is_empty()) {
            lines.push(format!("deliverable: {}", clip(deliverable, 300)));
        }
        let mut prompt = d.prompt.clone();
        if let Some(follow) = d.followup.as_deref().filter(|s| !s.trim().is_empty()) {
            lines.push(format!("queued follow-up: {}", clip(follow, 300)));
        }
        if let Some(result) = d
            .result_excerpt
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            lines.push(format!("result: {}", clip(result, 600)));
        }
        if let Some(err) = d.error.as_deref().filter(|s| !s.trim().is_empty()) {
            lines.push(format!("error: {}", clip(err, 600)));
        }
        lines.push(format!("prompt: {}", clip(&prompt, 500)));
        prompt.clear();
        let data = json!({
            "dispatch_id": d.id,
            "state": state,
            "mode": enum_str(&d.mode),
            "title": d.title,
            "work_task_id": d.work_task_id,
            "conversation_id": d.conversation_id,
            "folder_id": d.folder_id,
            "deliverable": d.deliverable,
            "result_excerpt": d.result_excerpt,
            "error": d.error,
            "turns": d.turns,
            "created_at": stamp(&d.created_at),
            "updated_at": stamp(&d.updated_at),
            "finished_at": d.finished_at.as_ref().map(stamp),
        });
        ToolOutcome::ok(lines.join("\n"), data)
    }
}
