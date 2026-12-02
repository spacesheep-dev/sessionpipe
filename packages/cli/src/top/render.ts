// SPDX-License-Identifier: Apache-2.0
// Pure ANSI terminal renderer for `sessionpipe top`, built on style.ts. Respects
// NO_COLOR, FORCE_COLOR, --no-color, ASCII fallback, and dynamic terminal dimensions
// down to narrow viewports (e.g. 40x12) without line wrapping.
import { clean, cols, pad, span, tint, type Ui } from "../style.js";
import { availableHarnesses, safeIso, selectedSession, statusCounts, visibleSessions } from "./state.js";
import type { SessionRow, SessionStatus, TokenUsage, TopState } from "./types.js";

export interface RenderOptions {
  /** Terminal columns (defaults to ui.width when finite, else 100). */
  width?: number;
  /** Terminal rows (only used in interactive mode to fit the screen). */
  height?: number;
  /** Interactive full-screen TTY mode vs one-shot snapshot mode. */
  interactive?: boolean;
}

/** Sanitize untrusted text: strip escape/control/bidi sequences and replace tabs with spaces. */
const safeStr = (text: string): string => clean(text).replace(/\t/g, " ");

/** Truncate cleaned text to at most `max` display columns. */
export function fit(text: string, max: number, unicode: boolean): string {
  const safe = safeStr(text);
  if (max <= 0) return "";
  const chars = [...safe];
  if (chars.length <= max) return safe;
  if (unicode) return `${chars.slice(0, max - 1).join("")}…`;
  if (max <= 3) return chars.slice(0, max).join("");
  return `${chars.slice(0, max - 3).join("")}...`;
}

/** Keep a single rendered line within `width` columns when plain text overflows. */
function fitLine(line: string, width: number, unicode: boolean): string {
  if (cols(line) <= width) return line;
  return fit(line, width, unicode);
}

/** Right-align `right` against `left` within `width` columns, clamping `left` when tight. */
function spread(left: string, right: string, width: number, unicode: boolean): string {
  const gap = width - cols(left) - cols(right);
  if (gap >= 2) return `${left}${" ".repeat(gap)}${right}`;
  return fitLine(left, width, unicode);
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
  const safe = safeStr(model);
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
    const tool = row.attention.tool ? `${safeStr(row.attention.tool)}: ` : "";
    const msg = row.attention.message ? `"${safeStr(row.attention.message)}"` : "approval needed";
    return tint(ui, "yellow", fit(`${tool}${msg}`, max, ui.unicode));
  }
  if (row.status === "attention" && row.attention) {
    const kind = safeStr(row.attention.kind);
    const msg = row.attention.message ? safeStr(row.attention.message) : kind;
    return tint(ui, "yellow", fit(`${kind}: ${msg}`, max, ui.unicode));
  }
  const sub = row.subagents > 0 ? ` (+${row.subagents} sub)` : "";
  if (row.status === "running") {
    if (row.currentTool) {
      const icon = ui.unicode ? "▶" : ">";
      return tint(ui, "green", fit(`${icon} ${safeStr(row.currentTool)}${sub}${suffix}`, max, ui.unicode));
    }
    const base = row.lastPrompt
      ? `turn #${row.turns || 1}: "${safeStr(row.lastPrompt)}"`
      : row.title
        ? safeStr(row.title)
        : `turn #${row.turns || 1}`;
    return fit(`${base}${sub}${suffix}`, max, ui.unicode);
  }
  const info =
    row.title ??
    (row.lastPrompt ? `"${safeStr(row.lastPrompt)}"` : undefined) ??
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
  const titleLeft = `${tint(ui, "bold", "sessionpipe top")} ${tint(ui, "dim", "·")} ${safeStr(state.machine)} ${tint(ui, "dim", "·")} ${daemonBadge}`;

  const badges: string[] = [];
  if (counts.permission > 0) badges.push(tint(ui, "bold", tint(ui, "yellow", `! ${counts.permission} perm`)));
  if (counts.attention > 0) badges.push(tint(ui, "yellow", `! ${counts.attention} wait`));
  if (counts.running > 0) badges.push(tint(ui, "green", `${counts.running} running`));
  if (counts.idle > 0) badges.push(tint(ui, "cyan", `${counts.idle} idle`));
  badges.push(tint(ui, "dim", `${counts.total} total`));
  const summaryRight = badges.join(tint(ui, "dim", " · "));

  const harnesses = availableHarnesses(state).map(safeStr);
  const filterPart = state.harnessFilter
    ? `filter: ${tint(ui, "cyan", safeStr(state.harnessFilter))}`
    : `filter: ${tint(ui, "dim", harnesses.length ? `all (${harnesses.join(", ")})` : "all")}`;
  const metaLeft = `${filterPart} ${tint(ui, "dim", "·")} sort: ${state.sortBy} ${tint(ui, "dim", "·")} ${state.showEnded ? "all" : "active only"}`;
  const clockRight = tint(ui, "dim", safeIso(state.now).slice(11, 19));

  const rule = tint(ui, "dim", (ui.unicode ? "─" : "-").repeat(width));
  return [
    spread(titleLeft, summaryRight, width, ui.unicode),
    spread(fitLine(metaLeft, width, ui.unicode), clockRight, width, ui.unicode),
    rule,
  ];
}

function renderAttentionBanner(sessions: readonly SessionRow[], state: TopState, ui: Ui, width: number): string[] {
  const urgent = sessions.filter((s) => (s.status === "permission" || s.status === "attention") && s.attention);
  if (!urgent.length) return [];
  const compact = width < 52;
  const lines: string[] = [];
  for (const s of urgent.slice(0, 2)) {
    const att = s.attention!;
    const label = compact
      ? s.status === "permission"
        ? "PERM"
        : "WAIT"
      : s.status === "permission"
        ? "PERMISSION"
        : "ATTENTION ";
    const prefix = compact ? `! ${label} ` : `! ${label}  `;
    const tool = att.tool ? ` ${safeStr(att.tool)}` : "";
    const msg = att.message ? `: "${safeStr(att.message)}"` : "";
    const age = span(Math.max(0, state.now - att.at));
    const room = Math.max(4, width - prefix.length);
    const body = fit(`${safeStr(s.harness)} · ${safeStr(s.project)}${tool}${msg} (${age})`, room, ui.unicode);
    lines.push(
      `${tint(ui, "bold", tint(ui, "yellow", `! ${label}`))}${compact ? " " : "  "}${tint(ui, "yellow", body)}`,
    );
  }
  if (urgent.length > 2) {
    lines.push(
      tint(
        ui,
        "yellow",
        `  ${fit(`+${urgent.length - 2} more waiting for input`, Math.max(4, width - 2), ui.unicode)}`,
      ),
    );
  }
  lines.push(tint(ui, "dim", (ui.unicode ? "─" : "-").repeat(width)));
  return lines;
}

function renderEmptyState(state: TopState, ui: Ui, width: number): string[] {
  const room = Math.max(4, width - 2);
  const lines: string[] = [""];
  if (state.harnessFilter) {
    lines.push(
      `  ${fit(`No sessions for "${safeStr(state.harnessFilter)}". Press f or 0 to show all harnesses.`, room, ui.unicode)}`,
    );
    return lines;
  }
  if (!state.showEnded && state.sessions.size > 0) {
    lines.push(
      `  ${fit(`No active sessions (${state.sessions.size} ended hidden). Press a to show all.`, room, ui.unicode)}`,
    );
    return lines;
  }
  const detected = state.harnessesDetected.length
    ? state.harnessesDetected.map(safeStr).join(", ")
    : "none detected yet";
  lines.push(`  ${tint(ui, "bold", fit("No coding-agent sessions found yet.", room, ui.unicode))}`);
  lines.push(`  ${tint(ui, "dim", fit(`Detected harnesses: ${detected}`, room, ui.unicode))}`);
  if (!state.harnessesHooked.length) {
    lines.push(
      `  ${fit("Start an agent, or run `sessionpipe install` to stream live tool & permission hooks.", room, ui.unicode)}`,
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
  const showHarness = width >= 50;
  const gap = width >= 61 ? 2 : 1;
  const colState = 6;
  const colHarness = showHarness ? (width >= 61 ? 11 : 7) : 0;
  const colProject =
    width >= 110 ? 20 : width >= 78 ? 14 : width >= 61 ? 12 : width >= 50 ? 10 : Math.max(6, Math.min(10, width - 26));
  const colModel = showModel ? (width >= 110 ? 16 : 12) : 0;
  const colAge = 6;
  const fixed =
    2 +
    colState +
    gap +
    (showHarness ? colHarness + gap : 0) +
    colProject +
    gap +
    (showModel ? colModel + gap : 0) +
    gap +
    colAge;
  const colActivity = Math.max(4, width - fixed);

  const headerParts = [
    "  ",
    pad("STATE", colState + gap),
    ...(showHarness ? [pad(fit("HARNESS", colHarness, ui.unicode), colHarness + gap)] : []),
    pad(fit("PROJECT", colProject, ui.unicode), colProject + gap),
    ...(showModel ? [pad("MODEL", colModel + gap)] : []),
    pad(fit("ACTIVITY", colActivity, ui.unicode), colActivity + gap),
    "AGE".padStart(colAge),
  ];
  const lines: string[] = [tint(ui, "dim", fitLine(headerParts.join(""), width, ui.unicode))];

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
    const badge = pad(stateBadge(ui, row.status), colState + gap);
    const harnessCell = showHarness ? pad(fit(row.harness, colHarness, ui.unicode), colHarness + gap) : "";
    const projRaw =
      row.branch && colProject >= 18 ? `${safeStr(row.project)} (${safeStr(row.branch)})` : safeStr(row.project);
    const projectCell = pad(fit(projRaw, colProject, ui.unicode), colProject + gap);
    const modelCell = showModel
      ? pad(row.model ? shortModel(row.model, colModel, ui.unicode) : tint(ui, "dim", "—"), colModel + gap)
      : "";
    const activityCell = pad(sessionActivity(row, ui, colActivity), colActivity + gap);
    const ageText = fit(sessionTime(row, state.now), colAge, ui.unicode).padStart(colAge);
    const ageCell = row.status === "running" ? tint(ui, "green", ageText) : tint(ui, "dim", ageText);
    const body = `${badge}${isSelected && showHarness ? tint(ui, "bold", harnessCell) : harnessCell}${isSelected ? tint(ui, "bold", projectCell) : projectCell}${modelCell}${activityCell}${ageCell}`;
    lines.push(fitLine(`${lead}${body}`, width, ui.unicode));
  }

  if (interactive && sessions.length > maxRows) {
    lines.push(
      tint(
        ui,
        "dim",
        `  ${fit(`showing ${start + 1}-${end} of ${sessions.length}`, Math.max(4, width - 2), ui.unicode)}`,
      ),
    );
  }
  return lines;
}

function renderDetail(row: SessionRow, state: TopState, ui: Ui, width: number, maxLines: number): string[] {
  const rule = tint(ui, "dim", (ui.unicode ? "─" : "-").repeat(width));
  const valRoom = Math.max(4, width - 11);
  const titleLine = fitLine(
    `${tint(ui, "bold", "SESSION DETAIL")} ${tint(ui, "dim", "·")} ${safeStr(row.harness)}:${fit(row.id, 18, ui.unicode)} ${tint(ui, "dim", "·")} ${stateBadge(ui, row.status)}${row.pid ? tint(ui, "dim", ` · pid ${row.pid}`) : ""}`,
    width,
    ui.unicode,
  );
  const lines: string[] = [rule, titleLine];

  const loc = [
    row.cwd ? safeStr(row.cwd) : safeStr(row.project),
    row.branch ? `branch ${safeStr(row.branch)}` : "",
    row.repo ? safeStr(row.repo) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  lines.push(`  ${tint(ui, "dim", "folder")}   ${fit(loc, valRoom, ui.unicode)}`);

  const meta = [
    row.model ? safeStr(row.model) : "model unknown",
    row.effort ? `effort ${safeStr(row.effort)}` : "",
    `${row.turns} turn${row.turns === 1 ? "" : "s"}`,
    `${row.toolCount} tool${row.toolCount === 1 ? "" : "s"}`,
    row.subagents > 0 ? `${row.subagents} subagent${row.subagents === 1 ? "" : "s"}` : "",
    `started ${span(Math.max(0, state.now - row.startedAt))} ago`,
  ]
    .filter(Boolean)
    .join(" · ");
  lines.push(`  ${tint(ui, "dim", "session")}  ${fit(meta, valRoom, ui.unicode)}`);

  if (row.title) {
    lines.push(`  ${tint(ui, "dim", "title")}    ${fit(row.title, valRoom, ui.unicode)}`);
  }
  if (row.attention) {
    const tool = row.attention.tool ? `${safeStr(row.attention.tool)} — ` : "";
    const msg = row.attention.message ? safeStr(row.attention.message) : "waiting for response";
    lines.push(
      `  ${tint(ui, "bold", tint(ui, "yellow", "waiting"))}  ${tint(ui, "yellow", fit(`${safeStr(row.attention.kind)}: ${tool}${msg}`, valRoom, ui.unicode))}`,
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
    lines.push(`  ${tint(ui, "dim", "usage")}    ${fit(parts.join(" · "), valRoom, ui.unicode)}`);
  }
  if (row.limits?.length) {
    const winText = row.limits.map((w) => `${safeStr(w.id)} ${Math.round(w.used_percent)}%`).join(" · ");
    lines.push(`  ${tint(ui, "dim", "limits")}   ${fit(winText, valRoom, ui.unicode)}`);
  }
  if (row.lastPrompt) {
    lines.push(`  ${tint(ui, "dim", "prompt")}   ${fit(row.lastPrompt, valRoom, ui.unicode)}`);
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
        return `${mark} ${safeStr(t.tool)}${t.ms !== undefined ? ` (${Math.round(t.ms)}ms)` : ""}`;
      })
      .join(", ");
    lines.push(`  ${tint(ui, "dim", "tools")}    ${fit(chips, valRoom, ui.unicode)}`);
  }
  if (row.filesChanged.length) {
    lines.push(`  ${tint(ui, "dim", "files")}    ${fit(row.filesChanged.slice(-4).join(", "), valRoom, ui.unicode)}`);
  }

  const remaining = Math.max(0, maxLines - lines.length);
  if (remaining >= 2 && row.recentEvents.length) {
    lines.push(`  ${tint(ui, "dim", fit("recent events:", Math.max(4, width - 2), ui.unicode))}`);
    const take = row.recentEvents.slice(-(remaining - 1)).reverse();
    for (const ev of take) {
      const time = fit(ev.time, 8, ui.unicode);
      lines.push(
        `    ${tint(ui, "dim", time)}  ${fit(`${safeStr(ev.type)}  ${safeStr(ev.summary)}`, Math.max(4, width - 14), ui.unicode)}`,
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
          `${safeStr(sel.harness)} · ${safeStr(sel.project)}${sel.title ? ` · ${safeStr(sel.title)}` : ""}`,
          Math.max(4, width - 14),
          ui.unicode,
        ),
      )
    : "";
  const lines: string[] = [rule, spread(tint(ui, "bold", "LIVE EVENTS"), selNote, width, ui.unicode)];

  const filtered = state.ticker.filter((e) => !state.harnessFilter || e.harness === state.harnessFilter);
  const room = Math.max(1, maxLines - 2);
  if (!filtered.length) {
    lines.push(
      tint(
        ui,
        "dim",
        `  ${fit("No live events yet — events stream here automatically as agents run.", Math.max(4, width - 2), ui.unicode)}`,
      ),
    );
    return lines.slice(0, maxLines);
  }
  const wide = width >= 56;
  for (const ev of filtered.slice(-room).reverse()) {
    const time = fit(ev.time, 8, ui.unicode);
    if (wide) {
      const harness = pad(fit(ev.harness, 11, ui.unicode), 13);
      const sid = pad(fit(ev.session, 8, ui.unicode), 10);
      const summaryMax = Math.max(4, width - 35);
      const summary =
        ev.type === "attention.needed"
          ? tint(ui, "yellow", fit(ev.summary, summaryMax, ui.unicode))
          : fit(ev.summary, summaryMax, ui.unicode);
      lines.push(`  ${tint(ui, "dim", time)}  ${tint(ui, "cyan", harness)}${tint(ui, "dim", sid)}${summary}`);
    } else {
      const harness = pad(fit(ev.harness, 7, ui.unicode), 8);
      const summaryMax = Math.max(4, width - 19);
      const summary =
        ev.type === "attention.needed"
          ? tint(ui, "yellow", fit(ev.summary, summaryMax, ui.unicode))
          : fit(ev.summary, summaryMax, ui.unicode);
      lines.push(`  ${tint(ui, "dim", time)} ${tint(ui, "cyan", harness)}${summary}`);
    }
  }
  return lines.slice(0, maxLines);
}

function renderHelp(ui: Ui, width: number): string[] {
  const keyW = width >= 56 ? 24 : 16;
  const descW = Math.max(4, width - keyW - 2);
  const rows: readonly [string, string][] = [
    [ui.unicode ? "↑ / ↓  or  j / k" : "j / k", "Move session selection"],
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
    `  ${tint(ui, "bold", fit("Keyboard shortcuts", Math.max(4, width - 2), ui.unicode))}`,
    "",
    ...rows.map(
      ([k, desc]) => `  ${tint(ui, "cyan", pad(fit(k, keyW - 1, ui.unicode), keyW))}${fit(desc, descW, ui.unicode)}`,
    ),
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
  const width = Math.max(30, opts.width ?? (Number.isFinite(ui.width) ? ui.width : 100));
  const interactive = opts.interactive ?? false;
  const height = Math.max(10, opts.height ?? 28);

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
  const available = Math.max(4, height - fixedTop - footerLines);
  const lowerBudget = state.expanded
    ? Math.max(4, Math.floor(available * 0.55))
    : Math.max(3, Math.min(8, Math.floor(available * 0.35)));
  const tableBudget = Math.max(2, available - lowerBudget);
  const maxSessionRows = Math.max(1, tableBudget - 2);

  const tableLines = renderTable(sessions, state, ui, width, maxSessionRows, true);
  const sel = selectedSession(state);
  const lowerRoom = Math.max(0, available - tableLines.length);
  const lowerLines =
    lowerRoom < 3
      ? []
      : state.expanded && sel
        ? renderDetail(sel, state, ui, width, lowerRoom)
        : renderTicker(state, ui, width, lowerRoom);

  const body = padHeight([...header, ...banner, ...tableLines, ...lowerLines], height - 1);
  body.push(renderFooter(state, ui, width));
  return body.join("\n");
}

function padHeight(lines: string[], target: number): string[] {
  if (lines.length >= target) return lines.slice(0, target);
  return [...lines, ...Array.from({ length: target - lines.length }, () => "")];
}
