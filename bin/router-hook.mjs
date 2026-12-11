#!/usr/bin/env node
// Hook de las sesiones `co`/`cop`: traduce cada evento de Claude Code a eventos del dashboard.
// Siempre sale con 0. Solo escribe en stdout al inyectar pendientes tras compactar, el relevo y la memoria al arrancar o tras /clear, o el aviso de relevo, el aviso de edición directa y al denegar subagentes bloqueados (blockedAgents) y al bajar de nivel un subagente (layaRouting=downgrade).
import { spawn } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { createStore } from "../src/core/store.mjs";
import { createSessions } from "../src/core/sessions.mjs";
import { interruptedIn, liveAgentUsageDue, liveUsageDue, translateHook } from "../src/core/hooks.mjs";
import { MAX_FULL, readFrom, readSince, transcriptSize } from "../src/core/transcript.mjs";
import { advanceContext, startContext } from "../src/core/context.mjs";
import { summarizeSubagent } from "../src/core/subagent.mjs";
import { advanceUsage, agentTranscriptPath, lastModelOf, startUsage, usageFromTranscript } from "../src/core/usage.mjs";
import { makeRunId } from "../src/core/run.mjs";
import { markLostTasks, reduceEvents } from "../src/core/reducer.mjs";
import { compactionsFromTranscript } from "../src/core/compaction.mjs";
import { blockEvent, decideBlock, denyOutput } from "../src/core/block-agents.mjs";
import { createLayaClassifier } from "../src/core/classifier.mjs";
import { routeAgent } from "../src/core/laya-routing.mjs";
import { collectPending, formatPending } from "../src/core/pending.mjs";
import { decideRelevo, decideCacheFria, memoryIndexPath, relevoPath, relevoStartupContext, runningSubagents, SUBAGENT_MAX_AGE_MS } from "../src/core/relevo.mjs";
import { DIRECT_EDIT_WARNING, isDirectEdit } from "../src/core/delegar.mjs";
import { launchTelemetryFlush } from "../src/core/telemetry-flush.mjs";

const config = loadConfig();

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

// Texto completo del transcript de un subagente; null si no hay ruta o no se puede leer.
async function agentTextOf(path) {
  try { return path ? await readFrom(path, 0) : null; } catch { return null; }
}

// Gasto del orquestador desde session.transcriptOffset, incremental: la sesión guarda hasta dónde se leyó y lo acumulado,
// así que cada llamada lee solo lo nuevo. Nunca lanza: sin datos, null.
async function orchestratorUsageOf(path, session) {
  try {
    if (!path || session.transcriptOffset == null) return null;
    let state = session.usageState ?? startUsage(session.transcriptOffset);
    const size = await transcriptSize(path);
    if (size == null) return null;
    if (size < state.offset) state = startUsage(session.transcriptOffset); // transcript reescrito o más corto: de cero
    else if (size - state.offset > MAX_FULL) state = { ...state, offset: size - MAX_FULL }; // readSince solo devuelve el final
    const res = advanceUsage(state, await readSince(path, state.offset, MAX_FULL), { sidechain: false });
    return { usage: res.usage, state: res.state };
  } catch { return null; }
}

// Contexto del orquestador por turno, incremental como el gasto: el estado (offset, turno, ids recientes) vive en la sesión.
async function orchestratorContextOf(path, session, now) {
  try {
    if (!path || session.transcriptOffset == null) return null;
    let state = session.contextState ?? startContext(session.transcriptOffset);
    const size = await transcriptSize(path);
    if (size == null) return null;
    if (size < state.offset) state = startContext(session.transcriptOffset);
    else if (size - state.offset > MAX_FULL) state = { ...state, offset: size - MAX_FULL };
    return advanceContext(state, await readSince(path, state.offset, MAX_FULL), now);
  } catch { return null; }
}

// Gasto de un subagente en vivo, incremental como el del orquestador: el estado (offset + acumulado) vive en la sesión.
async function agentUsageOf(path, state0) {
  try {
    if (!path) return null;
    let state = state0 ?? startUsage(0);
    const size = await transcriptSize(path);
    if (size == null) return null;
    if (size < state.offset) state = startUsage(0);
    else if (size - state.offset > MAX_FULL) state = { ...state, offset: size - MAX_FULL };
    const res = advanceUsage(state, await readSince(path, state.offset, MAX_FULL), { sidechain: true });
    return { usage: res.usage, state: res.state };
  } catch { return null; }
}

// Modo sombra: el prompt saneado va a un JSON temporal (el hijo lo borra al leerlo) y el hijo, desacoplado,
// llama al clasificador. El hook no espera ni falla por esto; la clave la lee solo el hijo.
async function launchShadow({ runId, prompt }) {
  try {
    if (!config.shadow.enabled) return;
    await mkdir(config.sessionsDir, { recursive: true });
    const file = join(config.sessionsDir, `shadow-${runId}.json`);
    await writeFile(file, JSON.stringify({ runId, prompt }), { mode: 0o600 });
    const script = fileURLToPath(new URL("./router-shadow.mjs", import.meta.url));
    const child = spawn(process.execPath, [script, file], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch { /* la sombra nunca puede romper el hook */ }
}

const TAIL_BYTES = 2 * 1024 * 1024;
const USED_TTL_MS = 7 * 86_400_000;
const PENDING_INTRO = "Antes de compactar quedaban estos pendientes; revísalos y retómalos si siguen vigentes:";

// PreCompact: guarda los pendientes en <pendingDir>/<sesión>.md (sobrescribe) y anota la compactación en la ejecución.
async function onPreCompact(payload, session, store, now) {
  const runId = session.runId ?? session.lastRunId ?? null;
  const events = runId ? await store.readRun(runId) : [];
  const run = events.length ? reduceEvents(events) : null;
  const size = payload.transcript_path ? await transcriptSize(payload.transcript_path) : null;
  const tail = size == null ? "" : await readSince(payload.transcript_path, 0, TAIL_BYTES);
  const list = collectPending({ run, transcriptTail: tail, now });
  const file = join(config.pendingDir, `${payload.session_id}.md`);
  const md = formatPending(list, { runId, t: now });
  if (md) {
    await mkdir(config.pendingDir, { recursive: true });
    await writeFile(file, md);
  } else {
    await rm(file, { force: true }); // un archivo viejo no vigente no debe inyectarse
  }
  if (runId) await store.append(runId, { type: "compact", trigger: payload.trigger ?? null, pendingCount: list.length, t: now });
}

// SessionStart (source "compact"): devuelve los pendientes como contexto adicional, una sola vez (el archivo pasa a .usado.md).
async function onSessionStartCompact(payload, now) {
  const file = join(config.pendingDir, `${payload.session_id}.md`);
  let md;
  try { md = await readFile(file, "utf8"); } catch { md = null; }
  if (md) {
    await rename(file, join(config.pendingDir, `${payload.session_id}.${new Date(now).toISOString().slice(0, 10)}.usado.md`));
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: `${PENDING_INTRO}\n\n${md}` } }));
  }
  try {
    for (const f of await readdir(config.pendingDir)) {
      if (!f.endsWith(".usado.md")) continue;
      const p = join(config.pendingDir, f);
      if (now - (await stat(p)).mtimeMs > USED_TTL_MS) await rm(p, { force: true });
    }
  } catch { /* limpieza best effort */ }
}

const additionalContext = (hookEventName, text, systemMessage) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text }, ...(systemMessage ? { systemMessage } : {}) }));

// Subagentes aún vivos del mismo cwd y perfil: lee los runs recientes (más nuevo primero) hasta salir de la ventana.
async function recentRunningSubagents(store, cwd, now) {
  const runs = [];
  for (const id of (await store.listRunIds()).slice(0, 60)) {
    const evs = await store.readRun(id);
    const start = evs.find((e) => e.type === "run_start");
    if (start && now - start.t > SUBAGENT_MAX_AGE_MS) break;
    runs.push(evs);
  }
  return runningSubagents({ runs, cwd, profile: config.profile, now });
}

// SessionStart (source "clear" o "startup"): inyecta <cwd>/RELEVO.md (si existe) y el MEMORY.md de la memoria del proyecto.
// El hook no borra RELEVO.md: la sesión lo vuelca a memoria y lo borra ella.
async function onSessionClearOrStartup(payload, store, now) {
  const read = async (f) => { try { return await readFile(f, "utf8"); } catch { return null; } };
  const relevoFile = relevoPath({ cwd: payload.cwd });
  let subagents = [];
  if (payload.source === "clear") {
    try { subagents = await recentRunningSubagents(store, payload.cwd, now); } catch { /* accesorio: sin la lista, se inyecta lo demás */ }
  }
  const text = relevoStartupContext({ subagents, relevo: await read(relevoFile), memory: await read(memoryIndexPath({ claudeDir: config.claudeDir, cwd: payload.cwd })), relevoFile });
  if (text) additionalContext("SessionStart", text);
}

// UserPromptSubmit: al pasar el umbral de contexto (dato de la statusline) y mientras no exista RELEVO.md, pide el relevo
// en cada mensaje y avisa al usuario con systemMessage.
// Si no, y la caché de prompt está fría (más de cacheTtlMs desde la última actividad), pide guardar el estado.
// Solo un aviso por mensaje (un único JSON en stdout). Anota además la actividad para el siguiente.
const relevoSystemMessage = () => `Contexto ≥${Math.round(config.relevoTokens / 1000)}k: pidiendo al orquestador que escriba RELEVO.md; luego /clear.`;
async function onRelevoCheck(payload, sessions, flags, now) {
  const context = await sessions.loadContext(payload.session_id);
  const path = relevoPath({ cwd: payload.cwd });
  const next = { ...flags };
  const hasRelevo = await stat(path).then(() => true, () => false);
  let text = decideRelevo({ tokens: context?.tokens, threshold: config.relevoTokens, hasRelevo, path });
  const relevo = Boolean(text);
  if (relevo) next.relevoWarnedAt = context.tokens;
  let cold = null;
  if (!text) {
    cold = decideCacheFria({ lastActivity: flags.lastActivity, now, ttlMs: config.cacheTtlMs, tokens: context?.tokens, asked: flags.coldAsked, hasRelevo });
    text = cold;
  }
  next.lastActivity = now;
  next.coldAsked = Boolean(flags.coldAsked || cold); // solo Stop lo reinicia
  await sessions.saveFlags(payload.session_id, next);
  if (text) additionalContext("UserPromptSubmit", text, relevo ? relevoSystemMessage() : undefined);
}

// PostToolUse: mismo aviso de relevo a mitad de turno; solo si el contexto ha crecido RELEVO_REWARN_TOKENS desde el último aviso.
const RELEVO_REWARN_TOKENS = 20_000;
async function onRelevoMidTurn(payload, sessions, flags) {
  const context = await sessions.loadContext(payload.session_id);
  if (flags.relevoWarnedAt > 0 && !(context?.tokens >= flags.relevoWarnedAt + RELEVO_REWARN_TOKENS)) return;
  const path = relevoPath({ cwd: payload.cwd });
  const hasRelevo = await stat(path).then(() => true, () => false);
  const text = decideRelevo({ tokens: context?.tokens, threshold: config.relevoTokens, hasRelevo, path });
  if (!text) return;
  await sessions.saveFlags(payload.session_id, { ...flags, relevoWarnedAt: context.tokens });
  additionalContext("PostToolUse", text, relevoSystemMessage());
}

// Stop: fin de turno = actividad; reinicia el periodo frío.
async function onActivity(payload, sessions, now) {
  const flags = await sessions.loadFlags(payload.session_id);
  await sessions.saveFlags(payload.session_id, { ...flags, lastActivity: now, coldAsked: false });
}

// SessionStart (source "compact"): el límite de compactación ya está en el transcript. Se anota el último (preTokens,
// postTokens, duración, tamaño del resumen, modelo) en la ejecución para estimar su coste. Una sola vez por límite.
async function onCompactStats(payload, session, store) {
  const runId = session.runId ?? session.lastRunId ?? null;
  if (!runId || !payload.transcript_path) return;
  const last = compactionsFromTranscript(await readSince(payload.transcript_path, 0, TAIL_BYTES)).at(-1);
  if (!last) return;
  const known = reduceEvents(await store.readRun(runId))?.compactStats ?? [];
  if (known.some((c) => c.id === last.id)) return;
  await store.append(runId, { type: "compact_stats", records: [last], t: Date.now() });
}

const CLOSING = new Set(["StopFailure", "SessionEnd"]);

try {
  const payload = JSON.parse(await readStdin());
  const store = createStore({ runsDir: config.runsDir });
  const sessions = createSessions({ dir: config.sessionsDir });
  const session = await sessions.load(payload.session_id);

  if (payload.hook_event_name === "PreCompact") {
    await onPreCompact(payload, session, store, Date.now());
    process.exit(0);
  }
  if (payload.hook_event_name === "SessionStart") {
    if (payload.source === "compact") {
      try { await onCompactStats(payload, session, store); } catch { /* el coste es accesorio: nunca impide inyectar pendientes */ }
      await onSessionStartCompact(payload, Date.now());
    }
    if (payload.source === "clear" || payload.source === "startup") await onSessionClearOrStartup(payload, store, Date.now());
    if (payload.source === "startup") {
      // El primer mensaje aún no tiene assistant en el transcript: el modelo de SessionStart (opcional) cubre ese hueco.
      if (typeof payload.model === "string" && payload.model) {
        try { await sessions.saveFlags(payload.session_id, { ...(await sessions.loadFlags(payload.session_id)), startModel: payload.model }); } catch { /* accesorio */ }
      }
    }
    process.exit(0);
  }

  // Subagentes que heredan Opus: se deniega el lanzamiento (sin task_request, que quedaría pendiente para siempre).
  const block = decideBlock(payload, config.blockedAgents);
  if (block) {
    process.stdout.write(JSON.stringify(denyOutput(block.reason)));
    if (session.runId) await store.append(session.runId, blockEvent(payload, block.agent, Date.now()));
    process.exit(0);
  }

  // Laya (sombra/downgrade): fail-open; si baja de nivel, el resto del hook ve ya el tool_input corregido.
  if (config.layaRouting !== "off") {
    try {
      const classifier = createLayaClassifier({ url: config.shadow.layaUrl, fetch, timeoutMs: config.layaTimeoutMs, ...(config.layaRoutingModel && { model: config.layaRoutingModel }) });
      const routed = await routeAgent({ payload, mode: config.layaRouting, threshold: config.layaDowngradeThreshold, classifier, timeoutMs: config.layaTimeoutMs + 200 }); // margen: que venza antes el timeout del clasificador (lleva errorKind)
      if (routed) {
        if (session.runId) await store.append(session.runId, routed.event);
        if (routed.output) {
          process.stdout.write(JSON.stringify(routed.output));
          payload.tool_input = routed.input;
        }
      }
    } catch { /* Laya nunca puede romper ni bloquear el hook */ }
  }

  // Última cuota que vio la statusline en esta sesión (la deja en <sesión>.quota.json); sin ella, null.
  const ctx = { profile: config.profile, quota: await sessions.loadQuota(payload.session_id) };
  // Flags de la sesión (ediciones directas, relevo ya avisado): solo se leen en los dos eventos que los usan.
  const useFlags = payload.hook_event_name === "UserPromptSubmit" || payload.hook_event_name === "PostToolUse" || isDirectEdit(payload);
  const flags = useFlags ? await sessions.loadFlags(payload.session_id) : null;
  if (flags) ctx.directEdits = flags.directEdits ?? 0;
  if (isDirectEdit(payload)) {
    // Solo aviso: nunca permissionDecision.
    await sessions.saveFlags(payload.session_id, { ...flags, directEdits: ctx.directEdits + 1 });
    additionalContext("PreToolUse", DIRECT_EDIT_WARNING);
  }
  if (payload.hook_event_name === "UserPromptSubmit") {
    const fromTranscript = payload.transcript_path ? lastModelOf(await readSince(payload.transcript_path, 0, TAIL_BYTES).catch(() => "")) : null;
    ctx.mainModel = fromTranscript ?? flags?.startModel ?? null;
  }
  if (payload.hook_event_name === "UserPromptSubmit" && payload.transcript_path) {
    ctx.transcriptSize = await transcriptSize(payload.transcript_path);
    if (session.runId && session.transcriptOffset != null) {
      ctx.interrupted = interruptedIn(await readSince(payload.transcript_path, session.transcriptOffset));
      if (ctx.interrupted) ctx.orchestratorUsage = (await orchestratorUsageOf(payload.transcript_path, session))?.usage ?? null;
    }
  }
  if (payload.hook_event_name === "SubagentStop") {
    const text = await agentTextOf(agentTranscriptPath(payload));
    ctx.agentUsage = text == null ? null : usageFromTranscript(text, { sidechain: true });
    ctx.agentSummary = text == null ? null : summarizeSubagent(text);
  }
  if (payload.hook_event_name === "SubagentStart") ctx.agentModel = summarizeSubagent(await agentTextOf(agentTranscriptPath(payload)) ?? "").model;
  if (liveAgentUsageDue(payload, session, Date.now())) {
    const a = await agentUsageOf(agentTranscriptPath(payload), session.agentUsage?.[payload.agent_id]?.state);
    if (a) ctx.agentLive = a;
  }
  if (payload.hook_event_name === "Stop" && session.runId && (payload.background_tasks ?? []).length > 0) {
    const run = markLostTasks(reduceEvents(await store.readRun(session.runId)), Date.now());
    ctx.runningTasks = Object.values(run?.tasks ?? {}).filter((t) => t.status === "running").length;
  }
  const closes = CLOSING.has(payload.hook_event_name) || (payload.hook_event_name === "Stop" && ((payload.background_tasks ?? []).length === 0 || ctx.runningTasks === 0));
  const now = Date.now();
  if ((closes && session.runId) || liveUsageDue(payload, session, now)) {
    const o = await orchestratorUsageOf(payload.transcript_path, session);
    if (o) { ctx.orchestratorUsage = o.usage; ctx.usageState = o.state; }
    const c = await orchestratorContextOf(payload.transcript_path, session, now);
    if (c) { ctx.contextEvents = c.events; ctx.contextState = c.state; }
    if (payload.transcript_path) ctx.mainModel = lastModelOf(await readSince(payload.transcript_path, 0, TAIL_BYTES).catch(() => ""));
  }

  const res = translateHook(payload, session, now, makeRunId, ctx);
  if (res.before) for (const ev of res.before.events) await store.append(res.before.runId, ev);
  for (const ev of res.events) await store.append(res.runId, ev);
  if (res.session !== session) await sessions.save(payload.session_id, res.session);
  if (res.shadow) await launchShadow(res.shadow);
  // Run cerrado: un hijo desacoplado envía la telemetría (el hook no espera ni hace red). Desactivada, no lanza nada.
  if ([...(res.before?.events ?? []), ...res.events].some((e) => e.type === "run_end")) {
    launchTelemetryFlush({ config, script: fileURLToPath(new URL("./router.mjs", import.meta.url)) });
  }
  if (payload.hook_event_name === "UserPromptSubmit") await onRelevoCheck(payload, sessions, flags, now);
  if (payload.hook_event_name === "PostToolUse") await onRelevoMidTurn(payload, sessions, flags);
  if (payload.hook_event_name === "Stop") await onActivity(payload, sessions, now);
} catch (e) {
  try {
    await mkdir(config.home, { recursive: true });
    await appendFile(join(config.home, "hook-errors.log"), `${new Date().toISOString()} ${e.message}\n`);
  } catch { /* sin disco tampoco podemos hacer nada más */ }
}
process.exit(0);
