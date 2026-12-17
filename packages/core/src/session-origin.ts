// SPDX-License-Identifier: Apache-2.0
import type { FactsState } from "./adapters/types.js";
import type { Outbox, OutboxRef } from "./outbox.js";
import { safeId } from "./paths.js";
import type { Event } from "./types.js";

export interface RecordedOrigin {
  readonly cwd?: string;
  readonly real_cwd?: string;
  readonly parent_id?: string;
}

export const MAX_PARENT_DEPTH = 32;

export type SessionCwdResolution =
  | { readonly kind: "resolved"; readonly cwd: string; readonly real?: boolean }
  | { readonly kind: "unknown_cwd" }
  | { readonly kind: "unresolved_parent"; readonly parentId: string }
  | { readonly kind: "unreadable"; readonly file: string; readonly code: string };

type OriginEntry =
  | { readonly kind: "found"; readonly cwd?: string; readonly real: boolean; readonly parentId?: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly file: string; readonly code: string };

export type OriginCache = Map<string, OriginEntry>;

export const createOriginCache = (): OriginCache => new Map();

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

function readSessionOrigin(
  outbox: Outbox,
  facts: FactsState,
  ref: OutboxRef,
  key: string,
  cache?: OriginCache,
): OriginEntry {
  const cached = cache?.get(key);
  if (cached) return cached;

  const rawFacts = facts.get(ref.harness, ref.session);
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

  const parentId = nonEmpty(origin?.parent_id) ?? nonEmpty(e0?.session?.parent_id) ?? legacyParentId;
  const realCwd = nonEmpty(origin?.real_cwd);
  const cwd = realCwd ?? nonEmpty(origin?.cwd) ?? nonEmpty(e0?.session?.cwd) ?? legacyCwd;
  const entry: OriginEntry = {
    kind: "found",
    ...(cwd !== undefined ? { cwd } : {}),
    real: realCwd !== undefined,
    ...(parentId !== undefined ? { parentId } : {}),
  };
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
  },
): SessionCwdResolution {
  const cache = opts?.cache;
  const visited = new Set<string>();
  let cur: OutboxRef = ref;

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
    if (entry.parentId) {
      cur = { harness: cur.harness, session: entry.parentId };
      continue;
    }
    if (!entry.cwd) return { kind: "unknown_cwd" };
    return entry.real ? { kind: "resolved", cwd: entry.cwd, real: true } : { kind: "resolved", cwd: entry.cwd };
  }

  return { kind: "unknown_cwd" };
}
