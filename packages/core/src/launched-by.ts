// SPDX-License-Identifier: Apache-2.0
// The session fields every harness shares and no hook payload carries: who started this
// session on purpose, which session it answers, and which of the person's rules ran it.
// All three come from the environment the session was started in, and the hook carries
// them along (PROTOCOL.md §3).
import type { Adapter, HookInput, HookResult } from "./adapters/types.js";

/** PROTOCOL.md §3 `launched_by`: a launcher that starts a session for another one (a
 *  script running `claude -p`) names itself here as `<harness>:<id>`, and the hook
 *  carries it along. */
export const LAUNCHED_BY_ENV = "SESSIONPIPE_LAUNCHED_BY";
/** PROTOCOL.md §3 `delegated_by`: the control daemon that starts or resumes a session
 *  for another session's ask (CONTROL.md §13) or a handoff (§6) names that session
 *  here, and the child's hooks stamp it on every event. */
export const DELEGATED_BY_ENV = "SESSIONPIPE_ASKED_BY";
/** CONTROL.md §13: the asks a session is nested in, comma-joined, read by the next ask. */
export const ASK_CHAIN_ENV = "SESSIONPIPE_ASK_CHAIN";
/** PROTOCOL.md §3 `triggered_by`: the control daemon that starts or resumes a session for
 *  one of the person's rules (CONTROL.md §14) names the rule here, and the run's hooks
 *  stamp it on every event. */
export const TRIGGERED_BY_ENV = "SESSIONPIPE_TRIGGERED_BY";
/** PROTOCOL.md §3 `agent_id`: the owning agent that the control daemon started or resumed
 *  this session for (and every ask-delegated child in its tree). */
export const AGENT_ID_ENV = "SESSIONPIPE_AGENT_ID";
/** The lineage variables. They are inherited like any environment, so anything that
 *  starts a further session resets them (PROTOCOL.md §3, CONTROL.md §13, §14); the
 *  daemon most of all, which starts sessions for receivers, askers and rules alike and
 *  must not stamp its own shell's lineage on them. */
export const LINEAGE_ENV = [LAUNCHED_BY_ENV, DELEGATED_BY_ENV, ASK_CHAIN_ENV, TRIGGERED_BY_ENV, AGENT_ID_ENV] as const;
const SESSION_REF = /^[a-z][a-z0-9-]{0,39}:[A-Za-z0-9._:-]{1,128}$/;
/** A rule's name (CONTROL.md §14), the one pattern every place that names a rule uses:
 *  the rules file, `triggered_by`, the variable. Never a session ref: it has no colon. */
export const RULE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** An owning agent's id: supports bare slugs (`chief-of-staff`) and lowercase ULID ids
 *  (`agt_01j...`). Never a session ref: it has no colon. */
export const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** `env` without the lineage variables: what a child that is nobody's gets. */
export function withoutLineage(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const e = { ...env };
  for (const k of LINEAGE_ENV) delete e[k];
  return e;
}

/** The value a variable holds when it fits `shape`, or nothing when it is absent or malformed. */
function readIn(env: Record<string, string | undefined>, name: string, shape: RegExp): string | undefined {
  const v = env[name]?.trim();
  return v && shape.test(v) ? v : undefined;
}

/** The launcher the environment names, or nothing when it is absent or malformed. */
export function launchedBy(env: Record<string, string | undefined>): string | undefined {
  return readIn(env, LAUNCHED_BY_ENV, SESSION_REF);
}

/** The session this one was started or resumed for, or nothing when the environment
 *  doesn't say or says it badly. */
export function delegatedBy(env: Record<string, string | undefined>): string | undefined {
  return readIn(env, DELEGATED_BY_ENV, SESSION_REF);
}

/** The rule this run was started or resumed for, or nothing when the environment doesn't
 *  say or says it badly. Lineage, never authority (PROTOCOL.md §3): a name to show, and
 *  nothing reads it to allow anything. */
export function triggeredBy(env: Record<string, string | undefined>): string | undefined {
  return readIn(env, TRIGGERED_BY_ENV, RULE_NAME_RE);
}

/** The owning agent this run was started or resumed for, or nothing when the environment
 *  doesn't say or says it badly. */
export function agentId(env: Record<string, string | undefined>): string | undefined {
  return readIn(env, AGENT_ID_ENV, AGENT_ID_RE);
}

/** An adapter's reading of a hook, plus what every harness shares: the launcher, the
 *  asker, the rule, and the owning agent, unless the harness gave the session a parent of
 *  its own (a subagent's lineage is its parent, which carries them) or the value names the
 *  session itself (a launcher that forgot to reset it). */
export function readHook(adapter: Adapter, input: HookInput): HookResult | null {
  const r = adapter.fromHook(input);
  if (r && !r.session.parent_id) {
    const self = `${adapter.name}:${r.session.id}`;
    const launcher = launchedBy(input.env);
    if (launcher && launcher !== self) r.session.launched_by = launcher;
    const asker = delegatedBy(input.env);
    if (asker && asker !== self) r.session.delegated_by = asker;
    const rule = triggeredBy(input.env);
    if (rule) r.session.triggered_by = rule;
    const agent = agentId(input.env);
    if (agent) r.session.agent_id = agent;
  }
  return r;
}
