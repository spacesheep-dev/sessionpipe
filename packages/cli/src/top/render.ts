// SPDX-License-Identifier: Apache-2.0
// Pure ANSI terminal renderer for `sessionpipe top`, built on style.ts. Respects
// NO_COLOR, FORCE_COLOR, --no-color, ASCII fallback, and dynamic terminal dimensions.
import { clean, cols, pad, span, tint, type Ui } from "../style.js";
import { availableHarnesses, selectedSession, statusCounts, visibleSessions } from "./state.js";
import type { SessionRow, SessionStatus, TokenUsage, TopState } from "./types.js";

export interface RenderOptions {
  /** Terminal columns (defaults to ui.width when finite, else 100). */
  width?: number;
  /** Terminal rows (only used in interactive mode to fit the screen). */
  height?: number;
  /** Interactive full-screen TTY mode vs one-shot snapshot mode. */
  interactive?: boolean;
}

/** Truncate cleaned text to at most `max` display columns. */
export function fit(text: string, max: number, unicode: boolean): string {
  const safe = clean(text);
  if (max <= 0) return "";
  const chars = [...safe];
  if (chars.length <= max) return safe;
  if (unicode) return `${chars.slice(0, max - 1).join("")}…`;
  if (max <= 3) return chars.slice(0, max).join("");
  return `${chars.slice(0, max - 3).join("")}...`;
}

/** Right-align `right` against `left` within `width` columns. */
function spread(left: string, right: string, width: number): string {
  const gap = width - cols(left) - cols(right);
  if (gap >= 2) return `${left}${" ".repeat(gap)}${right}`;
  return left;
}

/** Format a token count compactly (e.g. `420`, `12.4k`, `1.2M`). */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** Format USD cost compactly (e.g. `$0.004`, `$0.12`, `$4.50`). */
export function formatCost(usd: number): string {
  if (usd < 0.01 && usd > 0) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

/** Format optional token & cost counters as a compact badge. */
export function formatUsage(u: TokenUsage): string {
  const parts: string[] = [];
  if (u.total > 0) parts.push(`${formatTokens(u.total)} tok`);
  if (u.costUsd !== undefined) parts.push(formatCost(u.costUsd));
  return parts.join(" ");
}

/** Shorten verbose model IDs gracefully when column width is tight. */
export function shortModel(model: string, max: number, unicode: boolean): string {
  const safe = clean(model);
  if ([...safe].length <= max) return safe;
  const trimmed = safe.replace(/^claude-/, "").replace(/-\d{8}$/, "");
  return fit(trimmed, max, unicode);
}

function stateBadge(ui: Ui, status: SessionStatus): string {
  switch (status) {
    case "permission":
      return tint(ui, "bold", tint(ui, "yellow", "! PERM"));
    case "attention":
      return tint(ui, "bold", tint(ui, "yellow", "! WAIT"));
    case "running":
      return tint(ui, "green", ui.unicode ? "● RUN " : "* RUN ");
    case "idle":
      return tint(ui, "cyan", "· IDLE");
    case "ended":
      return tint(ui, "dim", ui.unicode ? "✓ DONE" : "√ DONE");
  }
}

function sessionActivity(row: SessionRow, ui: Ui, max: number): string {
  const usageTag = row.usage ? formatUsage(row.usage) : "";
  const suffix = usageTag ? ` · ${usageTag}` : "";
  if (row.status === "permission" && row.attention) {
    const tool = row.attention.tool ? `${clean(row.attention.tool)}: ` : "";
    const msg = row.attention.message ? `"${clean(row.attention.message)}"` : "approval needed";
    return tint(ui, "yellow", fit(`${tool}${msg}`, max, ui.unicode));
  }
  if (row.status === "attention" && row.attention) {
    const msg = row.attention.message ? clean(row.attention.message) : row.attention.kind;
    return tint(ui, "yellow", fit(`${row.attention.kind}: ${msg}`, max, ui.unicode));
  }
  const sub = row.subagents > 0 ? ` (+${row.subagents} sub)` : "";
  if (row.status === "running") {
    if (row.currentTool) {
      const icon = ui.unicode ? "▶" : ">";
      return tint(ui, "green", fit(`${icon} ${clean(row.currentTool)}${sub}${suffix}`, max, ui.unicode));
    }
    const base = row.lastPrompt
      ? `turn #${row.turns || 1}: "${clean(row.lastPrompt)}"`
      : row.title
        ? clean(row.title)
        : `turn #${row.turns || 1}`;
    return fit(`${base}${sub}${suffix}`, max, ui.unicode);
  }
  const info =
    row.title ??
    (row.lastPrompt ? `"${clean(row.lastPrompt)}"` : undefined) ??
    (row.turns > 0 ? `${row.turns} turn${row.turns === 1 ? "" : "s"}` : undefined) ??
    (row.toolCount > 0 ? `${row.toolCount} tool${row.toolCount === 1 ? "" : "s"}` : "ready");
  const text = fit(`${info}${suffix}`, max, ui.unicode);
  return row.status === "ended" ? tint(ui, "dim", text) : text;
}

function sessionTime(row: SessionRow, now: number): string {
  const ms = row.status === "running" && row.turnStartedAt !== undefined ? now - row.turnStartedAt : now - row.lastAt;
  return span(Math.max(0, ms));
}

function renderHeader(state: TopState, ui: Ui, width: number): string[] {
  const counts = statusCounts(state);
  const daemonBadge = state.daemon?.running ? tint(ui, "green", "daemon on") : tint(ui, "dim", "local");
  const titleLeft = `${tint(ui, "bold", "sessionpipe top")} ${tint(ui, "dim", "·")} ${clean(state.machine)} ${tint(ui, "dim", "·")} ${daemonBadge}`;

  const badges: string[] = [];
  if (counts.permission > 0) badges.push(tint(ui, "bold", tint(ui, "yellow", `! ${counts.permission} perm`)));
  if (counts.attention > 0) badges.push(tint(ui, "yellow", `! ${counts.attention} wait`));
  if (counts.running > 0) badges.push(tint(ui, "green", `${counts.running} running`));
  if (counts.idle > 0) badges.push(tint(ui, "cyan", `${counts.idle} idle`));
  badges.push(tint(ui, "dim", `${counts.total} total`));
  const summaryRight = badges.join(tint(ui, "dim", " · "));

  const harnesses = availableHarnesses(state);
  const filterPart = state.harnessFilter
    ? `filter: ${tint(ui, "cyan", clean(state.harnessFilter))}`
    : `filter: ${tint(ui, "dim", harnesses.length ? `all (${harnesses.join(", ")})` : "all")}`;
  const metaLeft = `${filterPart} ${tint(ui, "dim", "·")} sort: ${state.sortBy} ${tint(ui, "dim", "·")} ${state.showEnded ? "all" : "active only"}`;
  const clockRight = tint(ui, "dim", new Date(state.now).toISOString().slice(11, 19));

  const rule = tint(ui, "dim", (ui.unicode ? "─" : "-").repeat(width));
  return [
    spread(titleLeft, summaryRight, width),
    spread(fitLine(metaLeft, width, ui.unicode), clockRight, width),
    rule,
  ];
}

/** Keep a single rendered line within `width` columns when plain text overflows. */
function fitLine(line: string, width: number, unicode: boolean): string {
  if (cols(line) <= width) return line;
  return fit(line, width, unicode);
}

function renderAttentionBanner(sessions: readonly SessionRow[], state: TopState, ui: Ui, width: number): string[] {
  const urgent = sessions.filter((s) => s.status === "permission" || s.status === "attention");
  if (!urgent.length) return [];
  const lines: string[] = [];
  for (const s of urgent.slice(0, 2)) {
    const att = s.attention!;
    const label = s.status === "permission" ? "PERMISSION" : "ATTENTION ";
    const tool = att.tool ? ` ${clean(att.tool)}` : "";
    const msg = att.message ? `: "${clean(att.message)}"` : "";
    const age = span(Math.max(0, state.now - att.at));
    const body = fit(`${s.harness} · ${s.project}${tool}${msg} (${age})`, Math.max(10, width - 14), ui.unicode);
    lines.push(`${tint(ui, "bold", tint(ui, "yellow", `! ${label}`))}  ${tint(ui, "yellow", body)}`);
  }
  if (urgent.length > 2) {
    lines.push(tint(ui, "yellow", `  +${urgent.length - 2} more waiting for input`));
  }
  lines.push(tint(ui, "dim", (ui.unicode ? "─" : "-").repeat(width)));
  return lines;
}

function renderEmptyState(state: TopState, ui: Ui, width: number): string[] {
  const lines: string[] = [""];
  if (state.harnessFilter) {
    lines.push(
      `  ${fit(`No sessions for "${clean(state.harnessFilter)}". Press f or 0 to show all harnesses.`, width - 2, ui.unicode)}`,
    );
    return lines;
  }
  if (!state.showEnded && state.sessions.size > 0) {
    lines.push(
      `  ${fit(`No active sessions (${state.sessions.size} ended hidden). Press a to show all.`, width - 2, ui.unicode)}`,
    );
    return lines;
  }
  const detected = state.harnessesDetected.length ? state.harnessesDetected.join(", ") : "none detected yet";
  lines.push(`  ${tint(ui, "bold", "No coding-agent sessions found yet.")}`);
  lines.push(`  ${tint(ui, "dim", fit(`Detected harnesses: ${detected}`, width - 2, ui.unicode))}`);
  if (!state.harnessesHooked.length) {
    lines.push(
      `  ${fit("Start an agent, or run `sessionpipe install` to stream live tool & permission hooks.", width - 2, ui.unicode)}`,
    );
  }
  return lines;
}

function renderTable(
  sessions: readonly SessionRow[],
  state: TopState,
  ui: Ui,
  width: number,
  maxRows: number,
  interactive: boolean,
): string[] {
  if (!sessions.length) return renderEmptyState(state, ui, width);

  const showModel = width >= 78;
  const colState = 7;
  const colHarness = 11;
  const colProject = width >= 110 ? 20 : 14;
  const colModel = showModel ? (width >= 110 ? 16 : 12) : 0;
  const colAge = 7;
  const gaps = showModel ? 10 : 8; // 2-space gaps between columns + 2-char lead
  const colActivity = Math.max(12, width - 2 - colState - colHarness - colProject - colModel - colAge - gaps);

  const headerParts = [
    "  ",
    pad("STATE", colState + 2),
    pad("HARNESS", colHarness + 2),
    pad("PROJECT", colProject + 2),
    ...(showModel ? [pad("MODEL", colModel + 2)] : []),
    pad("ACTIVITY", colActivity + 2),
    "AGE".padStart(colAge),
  ];
  const lines: string[] = [tint(ui, "dim", headerParts.join(""))];

  const selectedIdx = sessions.findIndex((s) => s.key === state.selectedKey);
  const effectiveIdx = selectedIdx >= 0 ? selectedIdx : 0;

  let start = 0;
  let end = sessions.length;
  if (interactive && sessions.length > maxRows) {
    const half = Math.floor(maxRows / 2);
    start = Math.max(0, Math.min(sessions.length - maxRows, effectiveIdx - half));
    end = Math.min(sessions.length, start + maxRows);
  }

  const pointer = ui.unicode ? "▸ " : "> ";
  for (let i = start; i < end; i++) {
    const row = sessions[i]!;
    const isSelected = interactive && i === effectiveIdx;
    const lead = isSelected ? tint(ui, "cyan", pointer) : "  ";
    const badge = pad(stateBadge(ui, row.status), colState + 2);
    const harnessCell = pad(fit(row.harness, colHarness, ui.unicode), colHarness + 2);
    const projRaw = row.branch && colProject >= 18 ? `${row.project} (${row.branch})` : row.project;
    const projectCell = pad(fit(projRaw, colProject, ui.unicode), colProject + 2);
    const modelCell = showModel
      ? pad(row.model ? shortModel(row.model, colModel, ui.unicode) : tint(ui, "dim", "—"), colModel + 2)
      : "";
    const activityCell = pad(sessionActivity(row, ui, colActivity), colActivity + 2);
    const ageText = sessionTime(row, state.now).padStart(colAge);
    const ageCell = row.status === "running" ? tint(ui, "green", ageText) : tint(ui, "dim", ageText);
    const body = `${badge}${isSelected ? tint(ui, "bold", harnessCell) : harnessCell}${isSelected ? tint(ui, "bold", projectCell) : projectCell}${modelCell}${activityCell}${ageCell}`;
    lines.push(`${lead}${body}`);
  }

  if (interactive && sessions.length > maxRows) {
    lines.push(tint(ui, "dim", `  showing ${start + 1}-${end} of ${sessions.length}`));
  }
  return lines;
}

function renderDetail(row: SessionRow, state: TopState, ui: Ui, width: number, maxLines: number): string[] {
  const rule = tint(ui, "dim", (ui.unicode ? "─" : "-").repeat(width));
  const title = `${tint(ui, "bold", "SESSION DETAIL")} ${tint(ui, "dim", "·")} ${clean(row.harness)}:${fit(row.id, 18, ui.unicode)} ${tint(ui, "dim", "·")} ${stateBadge(ui, row.status)}${row.pid ? tint(ui, "dim", ` · pid ${row.pid}`) : ""}`;
  const lines: string[] = [rule, title];

  const loc = [
    row.cwd ? clean(row.cwd) : row.project,
    row.branch ? `branch ${clean(row.branch)}` : "",
    row.repo ? clean(row.repo) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  lines.push(`  ${tint(ui, "dim", "folder")}   ${fit(loc, Math.max(10, width - 11), ui.unicode)}`);

  const meta = [
    row.model ? clean(row.model) : "model unknown",
    row.effort ? `effort ${clean(row.effort)}` : "",
    `${row.turns} turn${row.turns === 1 ? "" : "s"}`,
    `${row.toolCount} tool${row.toolCount === 1 ? "" : "s"}`,
    row.subagents > 0 ? `${row.subagents} subagent${row.subagents === 1 ? "" : "s"}` : "",
    `started ${span(Math.max(0, state.now - row.startedAt))} ago`,
  ]
    .filter(Boolean)
    .join(" · ");
  lines.push(`  ${tint(ui, "dim", "session")}  ${fit(meta, Math.max(10, width - 11), ui.unicode)}`);

  if (row.title) {
    lines.push(`  ${tint(ui, "dim", "title")}    ${fit(row.title, Math.max(10, width - 11), ui.unicode)}`);
  }
  if (row.attention) {
    const tool = row.attention.tool ? `${clean(row.attention.tool)} — ` : "";
    const msg = row.attention.message ? clean(row.attention.message) : "waiting for response";
    lines.push(
      `  ${tint(ui, "bold", tint(ui, "yellow", "waiting"))}  ${tint(ui, "yellow", fit(`${row.attention.kind}: ${tool}${msg}`, Math.max(10, width - 11), ui.unicode))}`,
    );
  }
  if (row.usage) {
    const u = row.usage;
    const parts = [
      `in ${formatTokens(u.input)}`,
      `out ${formatTokens(u.output)}`,
      ...(u.cacheRead ? [`cache ${formatTokens(u.cacheRead)}`] : []),
      ...(u.costUsd !== undefined ? [formatCost(u.costUsd)] : []),
    ];
    lines.push(`  ${tint(ui, "dim", "usage")}    ${fit(parts.join(" · "), Math.max(10, width - 11), ui.unicode)}`);
  }
  if (row.limits?.length) {
    const winText = row.limits.map((w) => `${clean(w.id)} ${Math.round(w.used_percent)}%`).join(" · ");
    lines.push(`  ${tint(ui, "dim", "limits")}   ${fit(winText, Math.max(10, width - 11), ui.unicode)}`);
  }
  if (row.lastPrompt) {
    lines.push(`  ${tint(ui, "dim", "prompt")}   ${fit(row.lastPrompt, Math.max(10, width - 11), ui.unicode)}`);
  }
  if (row.recentTools.length) {
    const chips = row.recentTools
      .slice(-5)
      .map((t) => {
        const mark = t.active
          ? ui.unicode
            ? "▶"
            : ">"
          : t.ok === false
            ? ui.unicode
              ? "✗"
              : "x"
            : ui.unicode
              ? "✓"
              : "+";
        return `${mark} ${clean(t.tool)}${t.ms !== undefined ? ` (${Math.round(t.ms)}ms)` : ""}`;
      })
      .join(", ");
    lines.push(`  ${tint(ui, "dim", "tools")}    ${fit(chips, Math.max(10, width - 11), ui.unicode)}`);
  }
  if (row.filesChanged.length) {
    lines.push(
      `  ${tint(ui, "dim", "files")}    ${fit(row.filesChanged.slice(-4).join(", "), Math.max(10, width - 11), ui.unicode)}`,
    );
  }

  const remaining = Math.max(0, maxLines - lines.length);
  if (remaining >= 2 && row.recentEvents.length) {
    lines.push(`  ${tint(ui, "dim", "recent events:")}`);
    const take = row.recentEvents.slice(-(remaining - 1)).reverse();
    for (const ev of take) {
      lines.push(
        `    ${tint(ui, "dim", ev.time)}  ${fit(`${ev.type}  ${ev.summary}`, Math.max(10, width - 14), ui.unicode)}`,
      );
    }
  }
  return lines.slice(0, maxLines);
}

function renderTicker(state: TopState, ui: Ui, width: number, maxLines: number): string[] {
  const rule = tint(ui, "dim", (ui.unicode ? "─" : "-").repeat(width));
  const sel = selectedSession(state);
  const selNote = sel
    ? tint(
        ui,
        "dim",
        fit(
          `${sel.harness} · ${sel.project}${sel.title ? ` · ${sel.title}` : ""}`,
          Math.max(10, width - 18),
          ui.unicode,
        ),
      )
    : "";
  const lines: string[] = [rule, spread(tint(ui, "bold", "LIVE EVENTS"), selNote, width)];

  const filtered = state.ticker.filter((e) => !state.harnessFilter || e.harness === state.harnessFilter);
  const room = Math.max(1, maxLines - 2);
  if (!filtered.length) {
    lines.push(tint(ui, "dim", "  No live events yet — events stream here automatically as agents run."));
    return lines;
  }
  for (const ev of filtered.slice(-room).reverse()) {
    const sid = fit(ev.session, 8, ui.unicode);
    const harness = pad(fit(ev.harness, 11, ui.unicode), 13);
    const summaryMax = Math.max(10, width - 35);
    const summary =
      ev.type === "attention.needed"
        ? tint(ui, "yellow", fit(ev.summary, summaryMax, ui.unicode))
        : fit(ev.summary, summaryMax, ui.unicode);
    lines.push(`  ${tint(ui, "dim", ev.time)}  ${tint(ui, "cyan", harness)}${tint(ui, "dim", pad(sid, 10))}${summary}`);
  }
  return lines;
}

function renderHelp(ui: Ui, width: number): string[] {
  const rows: readonly [string, string][] = [
    ["↑ / ↓  or  j / k", "Move session selection"],
    ["g / G  or  Home / End", "Jump to first / last session"],
    ["Enter / Space / d", "Toggle session detail view"],
    ["f / Tab  (0 to reset)", "Cycle harness filter"],
    ["s", "Cycle sort order (status / recent / harness)"],
    ["a", "Toggle showing ended sessions"],
    ["? / Esc", "Toggle help / close overlay"],
    ["q / Ctrl-C", "Quit sessionpipe top"],
  ];
  return [
    "",
    `  ${tint(ui, "bold", "Keyboard shortcuts")}`,
    "",
    ...rows.map(([k, desc]) => `  ${tint(ui, "cyan", pad(k, 24))}${fit(desc, Math.max(10, width - 26), ui.unicode)}`),
  ];
}

function renderFooter(state: TopState, ui: Ui, width: number): string {
  const nav = ui.unicode ? "↑/↓ j/k" : "j/k";
  const keys = state.expanded
    ? `${nav} move · enter/esc back · f filter · s sort · a ended · ? help · q quit`
    : `${nav} move · enter detail · f filter · s sort · a ended · ? help · q quit`;
  return tint(ui, "dim", fit(keys, width, ui.unicode));
}

/** Render one full frame of `sessionpipe top`. Pure function: no I/O. */
export function renderTop(state: TopState, ui: Ui, opts: RenderOptions = {}): string {
  const width = Math.max(48, opts.width ?? (Number.isFinite(ui.width) ? ui.width : 100));
  const interactive = opts.interactive ?? false;
  const height = Math.max(12, opts.height ?? 28);

  const sessions = visibleSessions(state);
  const header = renderHeader(state, ui, width);
  const banner = renderAttentionBanner(sessions, state, ui, width);

  if (state.showHelp) {
    const body = [...header, ...renderHelp(ui, width)];
    if (!interactive) return body.join("\n");
    const padded = padHeight(body, height - 1);
    padded.push(renderFooter(state, ui, width));
    return padded.join("\n");
  }

  if (!interactive) {
    const tableLines = renderTable(sessions, state, ui, width, sessions.length, false);
    const sel = selectedSession(state);
    const lower =
      state.expanded && sel
        ? renderDetail(sel, state, ui, width, 16)
        : state.ticker.length > 0
          ? renderTicker(state, ui, width, 8)
          : [];
    return [...header, ...banner, ...tableLines, ...lower].join("\n");
  }

  const fixedTop = header.length + banner.length;
  const footerLines = 1;
  const available = Math.max(6, height - fixedTop - footerLines);
  const lowerBudget = state.expanded
    ? Math.max(8, Math.floor(available * 0.55))
    : Math.max(4, Math.min(8, Math.floor(available * 0.35)));
  const tableBudget = Math.max(3, available - lowerBudget);
  const maxSessionRows = Math.max(1, tableBudget - 2);

  const tableLines = renderTable(sessions, state, ui, width, maxSessionRows, true);
  const sel = selectedSession(state);
  const lowerLines =
    state.expanded && sel
      ? renderDetail(sel, state, ui, width, Math.max(4, available - tableLines.length))
      : renderTicker(state, ui, width, Math.max(3, available - tableLines.length));

  const body = padHeight([...header, ...banner, ...tableLines, ...lowerLines], height - 1);
  body.push(renderFooter(state, ui, width));
  return body.join("\n");
}

function padHeight(lines: string[], target: number): string[] {
  if (lines.length >= target) return lines.slice(0, target);
  return [...lines, ...Array.from({ length: target - lines.length }, () => "")];
}
