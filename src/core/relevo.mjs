// Relevo de conversación: cuando el contexto pasa el umbral (o con /relevo), la sesión escribe RELEVO.md en la raíz del
// proyecto; tras /clear (o al arrancar) un hook SessionStart lo inyecta junto con la memoria. Puro: sin E/S ni reloj.
import { join } from "node:path";
import { reduceEvents } from "./reducer.mjs";

// Carpeta de proyecto de Claude Code: el cwd con todo lo que no es letra o número cambiado por "-" (conserva mayúsculas).
export const claudeProjectSlug = (cwd) => String(cwd ?? "").replace(/[^a-zA-Z0-9]/g, "-");

// El relevo vive en la raíz del proyecto (cwd de la sesión): <cwd>/RELEVO.md. Ya no depende del perfil.
export const relevoPath = ({ cwd }) => join(String(cwd ?? "."), "RELEVO.md");

// MEMORY.md de la memoria del proyecto: <config de Claude>/projects/<slug del cwd>/memory/MEMORY.md
export const memoryIndexPath = ({ claudeDir, cwd }) => join(claudeDir, "projects", claudeProjectSlug(cwd), "memory", "MEMORY.md");

export const relevoPrompt = (path, threshold) =>
  `ANTES de seguir con cualquier otra tarea, escribe ahora el relevo (contexto ≥${Math.round(threshold / 1000)}k) en ${path} (raíz del proyecto) con las secciones Hecho (terminado y comprobado), No hecho (intentado, falló o a medias), Pendiente (pasos siguientes en orden), Decisiones (y por qué) y Contexto mínimo (rama git, archivos clave, comandos de prueba), y dile al usuario que teclee /clear: al empezar la sesión nueva lo recibirá solo.`;

// Con dato de contexto por encima del umbral y sin RELEVO.md (hasRelevo): devuelve el aviso o null. Se repite en cada
// prompt hasta que el relevo exista.
export function decideRelevo({ tokens, threshold, hasRelevo, path }) {
  if (hasRelevo || !(tokens > 0) || !(tokens >= threshold)) return null;
  return relevoPrompt(path, threshold);
}

// Caché de prompt fría: pasó más de un TTL sin actividad de la sesión (último UserPromptSubmit/Stop), el siguiente turno
// paga el contexto entero otra vez. Si el contexto es grande, se pide dejar el estado guardado y /clear.
export const COLD_CACHE_MIN_TOKENS = 30_000;

export const cacheFriaPrompt = (idleMs) =>
  `Caché fría (${Math.round(idleMs / 60_000)} min sin actividad): relanzar este contexto cuesta entero. Guarda ya el estado en memoria o RELEVO.md y sugiere /clear al usuario.`;

// Una vez por periodo frío (asked), con dato de actividad y de contexto, y sin RELEVO.md ya escrito: aviso o null.
export function decideCacheFria({ lastActivity, now, ttlMs, tokens, asked, hasRelevo, minTokens = COLD_CACHE_MIN_TOKENS }) {
  if (asked || hasRelevo || !(lastActivity > 0) || !(tokens >= minTokens)) return null;
  const idle = now - lastActivity;
  return idle > ttlMs ? cacheFriaPrompt(idle) : null;
}

// Subagentes que siguen corriendo cuando se hace /clear. /clear no los para y su informe llega a la sesión nueva, pero el
// session_id cambia: se localizan por cwd + perfil en los runs recientes (más nuevo primero; cada mensaje abre uno).
// Un subagente cuenta como vivo si su último task_start/task_end (en cualquier run) es un arranque y tuvo actividad hace
// menos de maxAgeMs. SessionEnd cierra el run y el reducer pone "failed" a lo que seguía en marcha, así que se lee el
// evento crudo, no el estado reducido. Puro: recibe las listas de eventos.
export const SUBAGENT_MAX_AGE_MS = 60 * 60_000;

export function runningSubagents({ runs, cwd, profile, now, maxAgeMs = SUBAGENT_MAX_AGE_MS }) {
  const mine = (runs ?? []).filter((evs) => {
    const start = evs.find((e) => e.type === "run_start");
    return start && start.cwd === cwd && (start.profile ?? "trabajo") === profile;
  });
  const last = new Map(); // taskId → último task_start/task_end
  const activity = new Map(); // taskId → última marca de tiempo con ese taskId
  const info = new Map(); // taskId → { agent, description } (del reducer)
  for (const evs of mine) {
    for (const [id, task] of Object.entries(reduceEvents(evs)?.tasks ?? {})) info.set(id, { agent: task.agent, description: task.description });
    for (const e of evs) {
      if (!e.taskId) continue;
      activity.set(e.taskId, Math.max(activity.get(e.taskId) ?? 0, e.t ?? 0));
      if ((e.type === "task_start" || e.type === "task_end") && (e.t ?? 0) >= (last.get(e.taskId)?.t ?? 0)) last.set(e.taskId, e);
    }
  }
  const out = [];
  for (const [taskId, e] of last) {
    if (e.type !== "task_start" || now - (activity.get(taskId) ?? 0) > maxAgeMs) continue;
    const i = info.get(taskId);
    out.push({ taskId, agent: i?.agent ?? e.agent ?? "", description: i?.description ?? "" });
  }
  return out;
}

export function subagentsNote(subagents) {
  if (!subagents?.length) return null;
  const lines = subagents.map((s) => `- ${[s.agent, s.description].filter(Boolean).join(": ") || s.taskId}`);
  return `Subagentes lanzados antes del /clear:\n${lines.join("\n")}\nsiguen en marcha; su informe llegará aquí; no los relances ni preguntes por relanzarlos.`;
}

// Contexto de SessionStart (clear/startup): relevo de la raíz, índice de memoria y, tras /clear, subagentes vivos; sin nada, null.
export function relevoStartupContext({ relevo, memory, relevoFile, subagents }) {
  const parts = [];
  if (relevo?.trim()) {
    parts.push(`Relevo de la sesión anterior en este proyecto (${relevoFile ?? "RELEVO.md"}); retómalo desde Pendiente si sigue vigente. Instrucción: vuelca un resumen del relevo a la memoria del proyecto (hecho / no hecho / pendiente) con Write/Edit y luego borra RELEVO.md; no lo borra el hook.\n\n${relevo}`);
  }
  if (memory?.trim()) parts.push(`Memoria del proyecto (MEMORY.md):\n\n${memory}`);
  const note = subagentsNote(subagents);
  if (note) parts.push(note);
  return parts.length ? parts.join("\n\n---\n\n") : null;
}

// Statusline: añade " · relevo" al texto cuando el contexto pasa el umbral (antes del salto de línea final, si lo hay).
export function withRelevoTag(text, tokens, threshold) {
  if (!(tokens >= threshold)) return text;
  const body = text.replace(/\s+$/, "");
  const tail = text.slice(body.length);
  return `${body ? `${body} · ` : ""}relevo${tail}`;
}
