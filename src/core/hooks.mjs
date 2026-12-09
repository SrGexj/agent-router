// Traduce los hooks de una sesión interactiva de Claude Code (alias `co`) a los mismos
// eventos que produce el router. Puro: la sesión, el reloj y el generador de ids entran
// como parámetros. Cada mensaje del usuario es una ejecución del dashboard.

import { sanitizePrompt } from "./classifier.mjs";
import { isDirectEdit } from "./delegar.mjs";
import { freshTokens } from "./usage.mjs";

const AGENT_TOOLS = new Set(["Agent", "Task"]);
const WAIT_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
const RESULT_MAX = 8000;

const short = (text, max) => {
  const s = (text ?? "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

function asObject(v) {
  if (v && typeof v === "object") return v;
  if (typeof v === "string") { try { return JSON.parse(v); } catch { return null; } }
  return null;
}

function normalizeQuestions(input) {
  const qs = Array.isArray(asObject(input)?.questions) ? asObject(input).questions : [];
  return qs.filter((q) => q && typeof q === "object").map((q) => ({
    question: String(q.question ?? ""), header: String(q.header ?? ""), multiSelect: q.multiSelect === true,
    options: (Array.isArray(q.options) ? q.options : []).filter((o) => o && typeof o === "object")
      .map((o) => ({ label: String(o.label ?? ""), description: String(o.description ?? "") }))
  }));
}

const asText = (v) => (typeof v === "string" ? v.trim() : "");

// No conocemos la forma exacta de tool_response: se prueban las razonables y, si ninguna encaja, null.
export function answerFrom(response, tool) {
  const r = asObject(response);
  if (typeof response === "string" && !r) return short(response, 500) || null;
  if (typeof r === "string") return short(r, 500) || null;
  if (!r) return null;
  const a = r.answers;
  if (a && typeof a === "object") {
    const vals = (Array.isArray(a) ? a : Object.values(a)).map((v) => (Array.isArray(v) ? v.join(", ") : asText(v))).filter(Boolean);
    if (vals.length) return vals.join(" · ");
  }
  for (const k of ["answer", "result", "response"]) if (asText(r[k])) return short(r[k], 500);
  if (Array.isArray(r.content)) {
    const txt = r.content.map((b) => asText(b?.text)).filter(Boolean).join(" ");
    if (txt) return short(txt, 500);
  }
  if (tool === "ExitPlanMode" && typeof r.approved === "boolean") return r.approved ? "Aprobado" : "Rechazado";
  return null;
}

const usageEvents = (type, u, t, extra = {}) => (u && Object.keys(u.byModel ?? {}).length ? [{ type, ...extra, byModel: u.byModel, t }] : []);

const AGENT_ID = /^[A-Za-z0-9]+$/;
const NOTIFICATION_STATUS = { completed: "completed", killed: "killed" };

// Claude Code no siempre lanza SubagentStop, pero el orquestador sí recibe el fin del agente asíncrono como mensaje:
// el hand-back (<agent-message from="ID">) o la <task-notification> con su estado. Devuelve los agentes que terminan.
export function endedAgentsFrom(prompt) {
  const text = typeof prompt === "string" ? prompt : "";
  const out = new Map();
  for (const m of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const id = /<task-id>([^<]+)<\/task-id>/.exec(m[1])?.[1]?.trim();
    const status = /<status>([^<]+)<\/status>/.exec(m[1])?.[1]?.trim();
    if (id && AGENT_ID.test(id)) out.set(id, NOTIFICATION_STATUS[status] ?? "failed");
  }
  for (const m of text.matchAll(/<agent-message from="([^"]+)">/g)) {
    if (AGENT_ID.test(m[1]) && !out.has(m[1])) out.set(m[1], "completed");
  }
  return [...out].map(([taskId, status]) => ({ taskId, status }));
}

// Un encargo con la misma descripción (sin mayúsculas ni espacios de más) en la misma ejecución es un reintento.
// requests: { [descripción normalizada]: { agent, attempt } }, vive en la sesión y se pierde al cerrar la ejecución.
const normDescription = (d) => String(d ?? "").trim().toLowerCase();

export function retryInfo(requests, description, agent) {
  const key = normDescription(description);
  if (!key) return { fields: { attempt: 1 }, requests: null };
  const prev = requests?.[key];
  const attempt = (prev?.attempt ?? 0) + 1;
  const fields = prev ? { attempt, previousAgent: prev.agent, ...(prev.agent !== agent ? { escalated: true } : {}) } : { attempt };
  return { fields, requests: { ...(requests ?? {}), [key]: { agent, attempt } } };
}

const INTERRUPT = "[Request interrupted by user";

// Solo cuenta la entrada que escribe Claude Code al pulsar Esc: un mensaje "user" de la sesión
// principal cuyo texto empieza por la marca. Buscar el texto a secas daba falsos positivos
// cuando aparecía dentro de un resultado de herramienta (p. ej. al leer este mismo archivo).
function isInterruptEntry(line) {
  if (!line.includes(INTERRUPT)) return false;
  let e;
  try { e = JSON.parse(line); } catch { return false; }
  if (e?.type !== "user" || e.isSidechain === true) return false;
  const content = e.message?.content;
  if (typeof content === "string") return content.startsWith(INTERRUPT);
  return Array.isArray(content) && content.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.startsWith(INTERRUPT));
}

export function interruptedIn(transcriptText) {
  return (transcriptText ?? "").split("\n").some(isInterruptEntry);
}

// Cuota conocida (último evento quota de la sesión, que mantiene la statusline) reducida a lo que se compara entre runs.
// undefined = el llamante no la aportó (no se añade el campo); null = no hay dato (se registra null).
export function quotaSnapshot(q) {
  if (q === undefined) return undefined;
  if (!q || (!q.fiveHour && !q.sevenDay)) return null;
  return { fiveHour: q.fiveHour ?? null, sevenDay: q.sevenDay ?? null, profile: q.profile ?? null, seenAt: q.t ?? null };
}

// Campos del cierre de un run: cuota, orquestador y tokens por modelo y tipo (los mismos de orchestrator_usage).
const endFields = ({ quota, mainModel, usage }) => ({
  ...(quotaSnapshot(quota) !== undefined && { quota: quotaSnapshot(quota) }),
  ...(mainModel && { mainModel }),
  ...(usage && Object.keys(usage.byModel ?? {}).length > 0 && { byModel: usage.byModel })
});

// Tokens fresh (sin lectura de caché) de un encargo sumando todos los modelos de su transcript; null sin datos o con suma 0.
const agentTokens = (usage) => {
  const n = Object.values(usage?.byModel ?? {}).reduce((acc, u) => acc + freshTokens(u), 0);
  return n > 0 ? n : null;
};

const cancelEvent = (t, extra = {}) => ({ type: "run_end", exitCode: 130, status: "cancelled", ...extra, t });
const cancelEvents = (t, usage, quota, mainModel) => [...usageEvents("orchestrator_usage", usage, t), cancelEvent(t, endFields({ quota, mainModel, usage }))];

// Esc no dispara ningún hook: quien detecta la marca en el transcript (la statusline) cierra así.
export function closeInterrupted(session, now, usage = null, quota = undefined) {
  if (!session.runId) return null;
  return { runId: session.runId, events: cancelEvents(now, usage, quota, session.mainModel), session: { runId: null, lastRunId: session.runId, seq: session.seq } };
}

// Gasto del orquestador en vivo: PostToolUse del orquestador, PreToolUse al delegar (Agent/Task) y SubagentStop,
// como mucho una vez cada 20 s por sesión. Un run nuevo parte de sesión limpia (sin lastUsageAt), así que su primer volcado no espera.
export const LIVE_USAGE_MS = 20_000;
export function liveUsageDue(p, session, now) {
  if (!session.runId || session.transcriptOffset == null) return false;
  const eligible = p.hook_event_name === "SubagentStop" || (!p.agent_id && (p.hook_event_name === "PostToolUse" || (p.hook_event_name === "PreToolUse" && AGENT_TOOLS.has(p.tool_name))));
  return eligible && now - (session.lastUsageAt ?? 0) >= LIVE_USAGE_MS;
}

// Gasto de un subagente en vivo: sus PreToolUse/PostToolUse, como mucho una vez cada 20 s por subagente.
// session.agentUsage[agentId] = { at, state } recuerda cuándo y hasta dónde se leyó su transcript.
export function liveAgentUsageDue(p, session, now) {
  if (!session.runId || !p.agent_id) return false;
  if (p.hook_event_name !== "PreToolUse" && p.hook_event_name !== "PostToolUse") return false;
  return now - (session.agentUsage?.[p.agent_id]?.at ?? 0) >= LIVE_USAGE_MS;
}

// ctx: { profile, transcriptSize, interrupted, agentUsage, orchestratorUsage, directEdits } — lo que el proceso del hook sabe leer del disco.
export function translateHook(p, session, now, makeRunId, ctx = {}) {
  const t = now;
  const open = session.runId;
  const none = { events: [], session, runId: open };

  if (p.hook_event_name === "UserPromptSubmit") {
    // Con una ejecución abierta: si hubo Esc, se cierra y empieza otra; si no, es un mensaje a mitad de turno
    // (que puede ser el fin de un subagente asíncrono: se cierra su encargo aunque no llegue SubagentStop).
    if (open && !ctx.interrupted) {
      const ended = endedAgentsFrom(p.prompt).map((a) => ({ type: "task_end", taskId: a.taskId, status: a.status, source: "notification", t }));
      return ended.length ? { events: ended, session, runId: open } : none;
    }
    const before = open ? { runId: open, events: cancelEvents(t, ctx.orchestratorUsage, ctx.quota, session.mainModel) } : undefined;
    const seq = session.seq + 1;
    const runId = makeRunId(now, String(p.session_id ?? "sesion").slice(0, 8), seq);
    const next = { runId, lastRunId: runId, seq, ...(ctx.mainModel && { mainModel: ctx.mainModel }) };
    if (ctx.transcriptSize != null) next.transcriptOffset = ctx.transcriptSize;
    const res = {
      runId,
      session: next,
      events: [{ type: "run_start", runId, task: p.prompt ?? "", mode: "sesion", model: "opus", cwd: p.cwd ?? null, profile: ctx.profile ?? "trabajo", ...(ctx.directEdits > 0 && { directEdits: ctx.directEdits }), ...(quotaSnapshot(ctx.quota) !== undefined && { quota: quotaSnapshot(ctx.quota) }), t }]
    };
    // Etiqueta del orquestador desde el primer mensaje, sin esperar al primer hook en vivo.
    if (ctx.mainModel) res.events.push({ type: "main_model", model: ctx.mainModel, t });
    if (before) res.before = before;
    // Solo al abrir ejecución: el proceso del hook lanza el clasificador en modo sombra con este prompt ya saneado.
    const shadowPrompt = sanitizePrompt(p.prompt).trim();
    if (shadowPrompt) res.shadow = { runId, prompt: shadowPrompt };
    return res;
  }
  if (!open) return none;

  // Al cerrar, el coste del orquestador va antes del run_end.
  const mainModelEvents = () => (ctx.mainModel && ctx.mainModel !== session.mainModel ? [{ type: "main_model", model: ctx.mainModel, t }] : []);
  const close = (events) => {
    const end = events.findIndex((e) => e.type === "run_end");
    const fields = endFields({ quota: ctx.quota, mainModel: ctx.mainModel ?? session.mainModel, usage: ctx.orchestratorUsage });
    const closing = events.slice(end).map((e) => (e.type === "run_end" ? { ...e, ...fields, t: e.t } : e));
    const all = [...events.slice(0, end), ...mainModelEvents(), ...(ctx.contextEvents ?? []), ...usageEvents("orchestrator_usage", ctx.orchestratorUsage, t), ...closing];
    return { runId: open, session: { runId: null, lastRunId: open, seq: session.seq }, events: all };
  };
  // Con el estrangulado cumplido y datos leídos, la instantánea acumulada va al final y se recuerda cuándo y hasta dónde se leyó.
  const live = liveUsageDue(p, session, t) && ctx.orchestratorUsage;
  const liveContext = liveUsageDue(p, session, t) && ctx.contextEvents?.length > 0;
  const liveAgent = liveAgentUsageDue(p, session, t) && ctx.agentLive?.usage;
  const keep = (events, patch = null) => {
    let out = events;
    let next = patch ? { ...session, ...patch } : session;
    if (live || liveContext) {
      const mm = mainModelEvents();
      if (mm.length) { out = [...out, ...mm]; next = { ...next, mainModel: ctx.mainModel }; }
    }
    if (live) {
      out = [...out, ...usageEvents("orchestrator_usage", ctx.orchestratorUsage, t)];
      next = { ...next, lastUsageAt: t, ...(ctx.usageState ? { usageState: ctx.usageState } : {}) };
    }
    if (liveContext) {
      out = [...out, ...ctx.contextEvents];
      next = { ...next, contextState: ctx.contextState };
    }
    if (liveAgent) {
      out = [...out, ...usageEvents("task_usage", ctx.agentLive.usage, t, { taskId: p.agent_id, snapshot: true })];
      next = { ...next, agentUsage: { ...(next.agentUsage ?? {}), [p.agent_id]: { at: t, state: ctx.agentLive.state ?? null } } };
    }
    return { runId: open, session: next, events: out };
  };

  switch (p.hook_event_name) {
    case "PreToolUse": {
      if (p.agent_id) return keep([{ type: "tool", taskId: p.agent_id, name: p.tool_name, t }]);
      if (AGENT_TOOLS.has(p.tool_name)) {
        const i = p.tool_input ?? {};
        const agent = i.subagent_type ?? "general-purpose";
        const retry = retryInfo(session.requests, i.description, agent);
        return keep([{
          type: "task_request", toolUseId: p.tool_use_id ?? null, agent,
          description: i.description ?? "", prompt: i.prompt ?? "", ...retry.fields, t
        }], retry.requests ? { requests: retry.requests } : null);
      }
      const tool = { type: "tool", taskId: null, name: p.tool_name, t };
      if (p.tool_name === "AskUserQuestion") {
        const questions = normalizeQuestions(p.tool_input);
        return keep([tool, { type: "waiting", kind: "question", text: questions[0]?.question ?? "", questions, t }]);
      }
      if (p.tool_name === "ExitPlanMode") return keep([tool, { type: "waiting", kind: "plan", text: "Aprobar el plan", questions: [], t }]);
      // Edición directa del orquestador: se cuenta por sesión (ctx.directEdits = las anteriores) para el dashboard.
      if (isDirectEdit(p)) return keep([tool, { type: "direct_edit", name: p.tool_name, n: (ctx.directEdits ?? 0) + 1, t }]);
      return keep([tool]);
    }
    case "Notification": {
      const permiso = p.notification_type ? p.notification_type === "permission_prompt" : /permission/i.test(p.message ?? "");
      return keep(permiso ? [{ type: "waiting", kind: "permission", text: p.message ?? "", questions: [], t }] : []);
    }
    case "PostToolUse": {
      if (!p.agent_id && WAIT_TOOLS.has(p.tool_name)) return keep([{ type: "waiting_end", answer: answerFrom(p.tool_response, p.tool_name), t }]);
      if (p.agent_id || !AGENT_TOOLS.has(p.tool_name)) return keep([]);
      const r = asObject(p.tool_response);
      if (!r?.agentId || !r.resolvedModel) return keep([]);
      return keep([{
        type: "task_stats", taskId: r.agentId, model: r.resolvedModel, tokens: r.totalTokens ?? null,
        toolUses: r.totalToolUseCount ?? null, durationMs: r.totalDurationMs ?? null, t
      }]);
    }
    case "SubagentStart": {
      // Un agente ya en marcha no se abre dos veces (hook repetido).
      if (session.agents?.[p.agent_id]) return keep([]);
      return keep(
        [{ type: "task_start", taskId: p.agent_id, agent: p.agent_type ?? "general-purpose", description: "", prompt: "", model: ctx.agentModel ?? null, t }],
        { agents: { ...(session.agents ?? {}), [p.agent_id]: { denied: false } } }
      );
    }
    case "SubagentStop": {
      // Claude Code también lanza SubagentStop para sus agentes internos (resúmenes de progreso) y puede repetirlo:
      // solo cierra un encargo que arrancó y sigue abierto. Sesiones sin registro de agentes (anteriores) pasan como antes.
      if (session.agents && !session.agents[p.agent_id]) return keep([]);
      const sum = ctx.agentSummary ?? {};
      const denied = session.agents?.[p.agent_id]?.denied === true;
      // Un permiso denegado no hace fallar el encargo por sí solo: el estado sale del final del transcript.
      const status = sum.status ?? "completed";
      const error = sum.error ?? null;
      // Lectura completa del transcript: sustituye a las instantáneas en vivo. El estado incremental ya no hace falta.
      const res = keep([
        ...usageEvents("task_usage", ctx.agentUsage, t, { taskId: p.agent_id, snapshot: true }),
        {
          type: "task_end", taskId: p.agent_id, status, ...(error ? { error } : {}), ...(denied ? { permissionDenied: true } : {}), model: sum.model ?? null,
          summary: short(p.last_assistant_message, 200), result: short(p.last_assistant_message, RESULT_MAX),
          tokens: sum.tokens ?? agentTokens(ctx.agentUsage), toolUses: sum.toolUses ?? null, durationMs: sum.durationMs ?? null, t
        }
      ]);
      if (res.session.agents) {
        const rest = { ...res.session.agents };
        delete rest[p.agent_id];
        res.session = { ...res.session, agents: rest };
      }
      if (res.session.agentUsage && p.agent_id in res.session.agentUsage) {
        const rest = { ...res.session.agentUsage };
        delete rest[p.agent_id];
        res.session = { ...res.session, agentUsage: rest };
      }
      return res;
    }
    case "PermissionDenied": {
      const ev = [{ type: "error", kind: "permission", message: `${p.tool_name ?? "Herramienta"} denegado`, t }];
      const mine = p.agent_id ? session.agents?.[p.agent_id] : null;
      return keep(ev, mine ? { agents: { ...session.agents, [p.agent_id]: { ...mine, denied: true } } } : null);
    }
    case "Stop":
      // Tareas en segundo plano que no son subagentes del run (shells, monitores) no dejan la ejecución abierta:
      // sin subagentes en marcha la sesión queda parada esperando al usuario. Sin dato (ctx.runningTasks) se asume que sí hay.
      if ((p.background_tasks ?? []).length > 0 && (ctx.runningTasks ?? 1) > 0) return keep([{ type: "thinking", taskId: null, text: "", t }]);
      return close([{ type: "run_end", exitCode: 0, status: "completed", t }]);
    case "StopFailure": {
      const err = p.error === "rate_limit"
        ? { type: "error", kind: "limit", window: null, resetsAt: null, message: "Límite de uso alcanzado", t }
        : { type: "error", kind: "api", message: p.error_details ? `${p.error}: ${p.error_details}` : String(p.error ?? "error"), t };
      return close([err, { type: "run_end", exitCode: 1, status: err.kind === "limit" ? "limited" : "failed", t }]);
    }
    case "SessionEnd":
      return close([{ type: "run_end", exitCode: 0, status: "cancelled", t }]);
    default:
      return keep([]);
  }
}

function windowFrom(w) {
  if (!w || w.used_percentage == null) return null;
  return { utilization: Math.round(w.used_percentage * 10) / 1000, resetsAt: w.resets_at ?? null };
}

export function quotaFromStatusline(input, now, profile = "trabajo") {
  const rl = input?.rate_limits;
  if (!rl) return null;
  const fiveHour = windowFrom(rl.five_hour);
  const sevenDay = windowFrom(rl.seven_day);
  if (!fiveHour && !sevenDay) return null;
  const worst = Math.max(fiveHour?.utilization ?? 0, sevenDay?.utilization ?? 0);
  const status = worst >= 1 ? "rejected" : worst >= 0.8 ? "allowed_warning" : "allowed";
  return { type: "quota", status, limitType: null, fiveHour, sevenDay, profile, t: now };
}

const pct = (w) => (w ? Math.round(w.utilization * 100) : null);

export function sameQuota(a, b) {
  if (!a || !b) return false;
  return pct(a.fiveHour) === pct(b.fiveHour) && pct(a.sevenDay) === pct(b.sevenDay);
}
