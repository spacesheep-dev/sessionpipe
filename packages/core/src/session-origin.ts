// SPDX-License-Identifier: Apache-2.0
import type { FactsState } from "./adapters/types.js";
import { expandFolder, type FolderEnv, isFolderPathShape } from "./folders.js";
import type { Outbox, OutboxRef } from "./outbox.js";
import { safeId } from "./paths.js";
import type { Event } from "./types.js";

export type RecordedOrigin =
  | {
      readonly status: "resolved";
      readonly raw_id?: string;
      readonly cwd: string;
      readonly real_cwd: string;
      readonly parent_id?: string;
      readonly confirmed_root?: boolean;
    }
  | {
      readonly status: "failed";
      readonly raw_id?: string;
      readonly cwd?: string;
      readonly reason: string;
      readonly parent_id?: string;
      readonly confirmed_root?: boolean;
    }
  | {
      readonly status: "unknown";
      readonly raw_id?: string;
      readonly parent_id?: string;
      readonly confirmed_root?: boolean;
    };

export interface CaptureSessionOriginInput {
  readonly rawId: string;
  readonly cwd?: string;
  readonly parentId?: string;
  readonly isOpener: boolean;
  readonly confirmRoot?: boolean;
  readonly mayHaveLateParent?: boolean;
  readonly existingOpener?: Event;
  readonly env: FolderEnv;
}

export const MAX_PARENT_DEPTH = 32;

export type SessionCwdResolution =
  | { readonly kind: "resolved"; readonly cwd: string; readonly real?: boolean; readonly rawId?: string }
  | { readonly kind: "unknown_cwd" }
  | { readonly kind: "unresolved_parent"; readonly parentId: string }
  | { readonly kind: "unreadable"; readonly file: string; readonly code: string };

type OriginEntry =
  | {
      readonly kind: "found";
      readonly cwd?: string;
      readonly real: boolean;
      readonly parentId?: string;
      readonly rawId?: string;
      readonly unconfirmedRoot?: boolean;
      readonly collided?: boolean;
    }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly file: string; readonly code: string };

export type OriginCache = Map<string, OriginEntry>;

export const createOriginCache = (): OriginCache => new Map();

const REDACTED_MARKER_RE = /\[(?:redacted|email|phone)\]/;
const hasRedactedMarker = (s: string): boolean => REDACTED_MARKER_RE.test(s);

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

function parseStatusOrigin(rec: Record<string, unknown>): RecordedOrigin {
  const raw_id = nonEmpty(rec.raw_id);
  const parent_id = nonEmpty(rec.parent_id);
  const confirmed_root = typeof rec.confirmed_root === "boolean" ? rec.confirmed_root : undefined;
  const meta = {
    ...(raw_id !== undefined ? { raw_id } : {}),
    ...(parent_id !== undefined ? { parent_id } : {}),
    ...(confirmed_root !== undefined ? { confirmed_root } : {}),
  };
  if (rec.status === "resolved") {
    const cwd = nonEmpty(rec.cwd);
    const real_cwd = nonEmpty(rec.real_cwd);
    if (cwd !== undefined && real_cwd !== undefined) {
      return { status: "resolved", cwd, real_cwd, ...meta };
    }
    return { status: "failed", reason: "malformed_origin", ...meta };
  }
  if (rec.status === "failed") {
    const cwd = nonEmpty(rec.cwd);
    return {
      status: "failed",
      ...(cwd !== undefined ? { cwd } : {}),
      reason: nonEmpty(rec.reason) ?? "unknown",
      ...meta,
    };
  }
  if (rec.status === "unknown") {
    return { status: "unknown", ...meta };
  }
  return { status: "failed", reason: "malformed_origin", ...meta };
}

function resolvedCwdOf(parsed: RecordedOrigin): { readonly cwd?: string; readonly real: boolean } {
  switch (parsed.status) {
    case "resolved":
      return hasRedactedMarker(parsed.real_cwd) ? { real: false } : { cwd: parsed.real_cwd, real: true };
    case "failed":
    case "unknown":
      return { real: false };
  }
}

function buildOrigin(
  rawId: string,
  cwd: string | undefined,
  ancestry: { readonly parent_id?: string; readonly confirmed_root?: boolean },
  env: FolderEnv,
): RecordedOrigin {
  if (!cwd) {
    return { status: "unknown", raw_id: rawId, ...ancestry };
  }
  if (!isFolderPathShape(cwd, env.platform) || hasRedactedMarker(cwd)) {
    return { status: "failed", raw_id: rawId, cwd, reason: "invalid_cwd", ...ancestry };
  }
  const expanded = expandFolder(cwd, env.home, env.platform);
  let realCwd = expanded;
  if (env.resolveRealPath) {
    const r = env.resolveRealPath(expanded);
    if (!r.ok) {
      return { status: "failed", raw_id: rawId, cwd, reason: `unresolvable_${r.code}`, ...ancestry };
    }
    realCwd = r.path;
  }
  return { status: "resolved", raw_id: rawId, cwd, real_cwd: realCwd, ...ancestry };
}

const isOpenerEventType = (type: string | undefined): boolean =>
  type === "session.started" || type === "session.backfill";

export function captureSessionOrigin(prev: unknown, input: CaptureSessionOriginInput): RecordedOrigin | null {
  const rec = asRecord(prev);
  if (rec && rec.status !== undefined) {
    const existing = parseStatusOrigin(rec);
    if (existing.status === "failed" && existing.reason === "session_id_collision") return null;
    if (existing.raw_id !== undefined && existing.raw_id !== input.rawId) {
      return { status: "failed", raw_id: existing.raw_id, reason: "session_id_collision" };
    }
    if (existing.confirmed_root === false && !existing.parent_id) {
      if (input.parentId) {
        const { confirmed_root: _, ...rest } = existing;
        return { ...rest, parent_id: input.parentId };
      }
      if (input.isOpener) {
        return buildOrigin(existing.raw_id ?? input.rawId, nonEmpty(input.cwd), { confirmed_root: true }, input.env);
      }
      if (input.confirmRoot) {
        return { ...existing, confirmed_root: true };
      }
    }
    return null;
  }

  const openerId = nonEmpty(input.existingOpener?.session?.id);
  if (openerId !== undefined && openerId !== input.rawId) {
    return { status: "failed", raw_id: openerId, reason: "session_id_collision" };
  }

  // Legacy pre-upgrade origin without a status discriminant stays immutable.
  if (
    rec &&
    (nonEmpty(rec.real_cwd) !== undefined || nonEmpty(rec.cwd) !== undefined || nonEmpty(rec.parent_id) !== undefined)
  ) {
    return null;
  }

  const rawId = openerId ?? input.rawId;
  const existingIsOpener = isOpenerEventType(input.existingOpener?.type);
  const parentId = nonEmpty(input.existingOpener?.session?.parent_id) ?? nonEmpty(input.parentId);
  const useIncomingOpenerCwd =
    !!input.existingOpener && !existingIsOpener && !!input.mayHaveLateParent && input.isOpener && !parentId;
  const cwd =
    input.existingOpener && !useIncomingOpenerCwd ? nonEmpty(input.existingOpener.session?.cwd) : nonEmpty(input.cwd);
  const rootConfirmed = input.existingOpener
    ? !input.mayHaveLateParent || existingIsOpener || input.isOpener || !!input.confirmRoot
    : !(input.mayHaveLateParent && !input.isOpener);
  const ancestry: { readonly parent_id?: string; readonly confirmed_root?: boolean } = parentId
    ? { parent_id: parentId }
    : { confirmed_root: rootConfirmed };

  return buildOrigin(rawId, cwd, ancestry, input.env);
}

function readSessionOrigin(
  outbox: Outbox,
  facts: FactsState,
  ref: OutboxRef,
  key: string,
  cache?: OriginCache,
): OriginEntry {
  const cached = cache?.get(key);
  if (cached) return cached;

  let rawFacts: Record<string, unknown>;
  if (facts.readChecked) {
    const res = facts.readChecked(ref.harness, ref.session);
    if (!res.ok) {
      const entry: OriginEntry = { kind: "unreadable", file: res.file, code: res.code };
      cache?.set(key, entry);
      return entry;
    }
    rawFacts = res.data;
  } else {
    rawFacts = facts.get(ref.harness, ref.session);
  }
  const hasFacts = Object.keys(rawFacts).length > 0;
  const origin = asRecord(rawFacts.origin);
  const legacySession = asRecord(rawFacts.session);
  const legacyCwd = nonEmpty(legacySession?.cwd) ?? nonEmpty(rawFacts.cwd);
  const legacyParentId = nonEmpty(legacySession?.parent_id);

  let e0: Event | undefined;
  try {
    e0 = outbox.readHead(ref, 1)[0];
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "UNKNOWN";
    const entry: OriginEntry = { kind: "unreadable", file: outbox.file(ref), code };
    cache?.set(key, entry);
    return entry;
  }

  if (!e0 && !hasFacts) {
    const entry: OriginEntry = { kind: "missing" };
    cache?.set(key, entry);
    return entry;
  }

  const e0RawId = nonEmpty(e0?.session?.id);
  const e0ParentId = nonEmpty(e0?.session?.parent_id);

  let entry: OriginEntry;
  if (origin && origin.status !== undefined) {
    const parsed = parseStatusOrigin(origin);
    const rawId = parsed.raw_id ?? e0RawId;
    const collided =
      (parsed.status === "failed" && parsed.reason === "session_id_collision") ||
      (parsed.raw_id !== undefined && e0RawId !== undefined && parsed.raw_id !== e0RawId);
    if (collided) {
      entry = { kind: "found", real: false, collided: true, ...(rawId !== undefined ? { rawId } : {}) };
    } else {
      const parentId = parsed.parent_id ?? e0ParentId ?? legacyParentId;
      const malformed = parsed.status === "failed" && parsed.reason === "malformed_origin";
      const unconfirmedRoot = !malformed && !parentId && parsed.confirmed_root === false;
      const { cwd, real } = resolvedCwdOf(parsed);
      entry = {
        kind: "found",
        ...(cwd !== undefined ? { cwd } : {}),
        real,
        ...(parentId !== undefined ? { parentId } : {}),
        ...(rawId !== undefined ? { rawId } : {}),
        ...(unconfirmedRoot ? { unconfirmedRoot: true } : {}),
      };
    }
  } else {
    const originRawId = nonEmpty(origin?.raw_id);
    const rawId = originRawId ?? e0RawId;
    if (originRawId !== undefined && e0RawId !== undefined && originRawId !== e0RawId) {
      entry = { kind: "found", real: false, collided: true, rawId: originRawId };
    } else {
      const parentId = nonEmpty(origin?.parent_id) ?? e0ParentId ?? legacyParentId;
      const realCwd = nonEmpty(origin?.real_cwd);
      const rawCwd = realCwd ?? nonEmpty(origin?.cwd) ?? (e0 ? nonEmpty(e0.session?.cwd) : legacyCwd);
      const usableCwd = rawCwd !== undefined && !hasRedactedMarker(rawCwd) ? rawCwd : undefined;
      entry = {
        kind: "found",
        ...(usableCwd !== undefined ? { cwd: usableCwd } : {}),
        real: usableCwd !== undefined && realCwd !== undefined,
        ...(parentId !== undefined ? { parentId } : {}),
        ...(rawId !== undefined ? { rawId } : {}),
      };
    }
  }

  cache?.set(key, entry);
  return entry;
}

export function resolveSessionRootCwd(
  outbox: Outbox,
  facts: FactsState,
  ref: OutboxRef,
  opts?: {
    readonly cache?: OriginCache;
    readonly resolveAlias?: (harness: string, session: string) => string | undefined;
    readonly expectedRawId?: string;
  },
): SessionCwdResolution {
  const cache = opts?.cache;
  const visited = new Set<string>();
  let cur: OutboxRef = ref;
  let leafRawId: string | undefined;

  for (let depth = 0; depth <= MAX_PARENT_DEPTH; depth++) {
    const aliased = opts?.resolveAlias?.(cur.harness, cur.session);
    if (aliased) cur = { harness: cur.harness, session: aliased };

    const key = `${cur.harness}/${safeId(cur.session)}`;
    if (visited.has(key)) return { kind: "unknown_cwd" };
    visited.add(key);

    const entry = readSessionOrigin(outbox, facts, cur, key, cache);
    if (entry.kind === "unreadable") {
      return { kind: "unreadable", file: entry.file, code: entry.code };
    }
    if (entry.kind === "missing") {
      return depth > 0 ? { kind: "unresolved_parent", parentId: cur.session } : { kind: "unknown_cwd" };
    }
    if (entry.collided) {
      return { kind: "unknown_cwd" };
    }
    if (depth === 0) {
      if (
        opts?.expectedRawId !== undefined &&
        (entry.rawId !== undefined
          ? entry.rawId !== opts.expectedRawId
          : safeId(opts.expectedRawId) !== opts.expectedRawId)
      ) {
        return { kind: "unknown_cwd" };
      }
      leafRawId = entry.rawId;
    } else if (entry.rawId !== undefined ? entry.rawId !== cur.session : safeId(cur.session) !== cur.session) {
      return { kind: "unknown_cwd" };
    }
    if (entry.parentId) {
      cur = { harness: cur.harness, session: entry.parentId };
      continue;
    }
    if (entry.unconfirmedRoot) {
      return { kind: "unresolved_parent", parentId: "" };
    }
    if (!entry.cwd) return { kind: "unknown_cwd" };
    return {
      kind: "resolved",
      cwd: entry.cwd,
      ...(entry.real ? { real: true } : {}),
      ...(leafRawId !== undefined ? { rawId: leafRawId } : {}),
    };
  }

  return { kind: "unknown_cwd" };
}
