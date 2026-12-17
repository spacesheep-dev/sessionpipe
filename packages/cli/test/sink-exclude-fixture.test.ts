// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Cursors,
  type Event,
  expandFolder,
  isFolderWithin,
  makeEvent,
  Outbox,
  type SinkConfig,
} from "@sessionpipe/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "../src/run.js";

interface FixtureSink {
  name: string;
  tier: 0 | 1 | 2 | 3;
  pii: boolean;
  exclude_folders?: string[];
}

interface FixtureEvent {
  session: string;
  seq: number;
  type: string;
  cwd?: string;
  parent_id?: string;
}

interface FixtureStep {
  name: string;
  append?: FixtureEvent[];
  set_exclude_folders?: Record<string, string[]>;
  reset_cursors?: string[];
  expect: Record<string, string[]>;
}

interface SinkExcludeFixture {
  spec: string;
  dirs: string[];
  symlinks: { link: string; target: string }[];
  sinks: FixtureSink[];
  steps: FixtureStep[];
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const fixturePath = path.join(repoRoot, "conformance/sender-sink-exclude-folder.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as SinkExcludeFixture;
const linkType = process.platform === "win32" ? "junction" : "dir";

function readIds(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const e = JSON.parse(l) as Event;
      return `${e.session.id}:${e.session.seq}`;
    });
}

describe("conformance/sender-sink-exclude-folder.json", () => {
  let root: string;
  let home: string;
  let state: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sp-ex-fx-")));
    home = path.join(root, "home");
    state = path.join(root, "state");
    mkdirSync(home, { recursive: true });
    mkdirSync(state, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SESSIONPIPE_STATE", state);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("matches every step end-to-end against real Outbox, flush(), and FileSink", async () => {
    const containedPath = (raw: string): string => {
      const resolved = path.resolve(expandFolder(raw, home, process.platform));
      expect(isFolderWithin(resolved, root, process.platform), `fixture path escapes temp root: ${raw}`).toBe(true);
      return resolved;
    };

    for (const dir of fixture.dirs) {
      mkdirSync(containedPath(dir), { recursive: true });
    }
    for (const { link, target } of fixture.symlinks) {
      symlinkSync(containedPath(target), containedPath(link), linkType);
    }

    const outbox = new Outbox(state);
    const sinkFiles = new Map<string, string>();
    const declaredNames = new Set<string>();
    const sinkConfigs: SinkConfig[] = fixture.sinks.map((s) => {
      expect(/^[A-Za-z0-9_.-]+$/.test(s.name), `unsafe fixture sink name: ${s.name}`).toBe(true);
      expect(declaredNames.has(s.name), `duplicate fixture sink name: ${s.name}`).toBe(false);
      declaredNames.add(s.name);
      const file = path.join(root, `${s.name}.jsonl`);
      expect(isFolderWithin(file, root, process.platform)).toBe(true);
      sinkFiles.set(s.name, file);
      return {
        name: s.name,
        url: `file:${file}`,
        tier: s.tier,
        pii: s.pii,
        ...(s.exclude_folders ? { exclude_folders: [...s.exclude_folders] } : {}),
      };
    });

    const seenCount = new Map<string, number>(fixture.sinks.map((s) => [s.name, 0]));
    let ts = Date.parse("2026-11-15T12:00:00.000Z");

    for (const step of fixture.steps) {
      if (step.set_exclude_folders) {
        for (const [name, folders] of Object.entries(step.set_exclude_folders)) {
          const target = sinkConfigs.find((s) => s.name === name);
          expect(target, `unknown sink ${name} in step "${step.name}"`).toBeDefined();
          target!.exclude_folders = [...folders];
        }
      }
      if (step.reset_cursors) {
        for (const name of step.reset_cursors) {
          expect(declaredNames.has(name), `unknown sink ${name} in reset_cursors of "${step.name}"`).toBe(true);
          new Cursors(state, name).write({});
        }
      }
      if (step.append) {
        for (const item of step.append) {
          ts += 1000;
          const ev = makeEvent(
            {
              type: item.type,
              harnessEvent: item.type,
              data:
                item.type === "session.started"
                  ? { source: "startup" }
                  : item.type === "turn.ended"
                    ? { reason: "stop" }
                    : {},
            },
            {
              harness: { name: "codex" },
              session: {
                id: item.session,
                seq: item.seq,
                machine: "fixture-host",
                ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
                ...(item.parent_id !== undefined ? { parent_id: item.parent_id } : {}),
              },
              now: ts,
            },
          );
          outbox.append({ harness: "codex", session: item.session }, [ev]);
        }
      }

      await flush(state, sinkConfigs, outbox);

      for (const s of sinkConfigs) {
        const allIds = readIds(sinkFiles.get(s.name)!);
        const prev = seenCount.get(s.name) ?? 0;
        const delta = allIds.slice(prev);
        seenCount.set(s.name, allIds.length);
        const key = `${s.name}_${process.platform}`;
        const expected = step.expect[key] ?? step.expect[s.name] ?? [];
        expect([...delta].sort(), `step "${step.name}" sink "${s.name}"`).toEqual([...expected].sort());
      }
    }
  });
});
