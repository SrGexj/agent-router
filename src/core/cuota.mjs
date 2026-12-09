// Informe de cuota por ejecución: cuántos puntos porcentuales (5 h y 7 d) gasta cada run, por día, orquestador y perfil.
// Puro: recibe las listas de eventos de cada run. Lee `quota` de run_start/run_end (exacto); en runs anteriores a ese
// registro aproxima con el primer y el último evento `quota` del run y lo marca como aproximado (no entra en las sumas).
import { OPUS_REFERENCE, priceFor, totalTokens, modelFamily } from "./pricing.mjs";
import { freshTokens, normalizeUsage } from "./usage.mjs";

const WINDOWS = [["fiveHour", "5h"], ["sevenDay", "7d"]];

const dayOf = (t) => {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

// Total (con lectura de caché) y fresh (sin ella) de un { [modelo]: usage } normalizado o crudo.
const sumByModel = (byModel) => Object.values(byModel ?? {}).reduce((n, u) => n + totalTokens(normalizeUsage(u)), 0);
const freshByModel = (byModel) => Object.values(byModel ?? {}).reduce((n, u) => n + freshTokens(u), 0);

// Tokens fresh ponderados por tarifa de entrada relativa a Opus (pricing.mjs): proxy de cuota, no "tokens". Modelo sin precio: 0.
const OPUS_INPUT = priceFor(OPUS_REFERENCE).input;
const weightedByModel = (byModel) => Object.entries(byModel ?? {}).reduce((n, [model, u]) => n + freshTokens(u) * ((priceFor(model)?.input ?? 0) / OPUS_INPUT), 0);

// Menos runs fiables con delta 5h que esto: el ratio pp5h por Mtok ponderado es poco fiable.
export const MIN_RUNS_RATIO = 3;

// Modelo con más tokens: orquestador de runs anteriores al evento main_model.
const dominantModel = (byModel) => Object.entries(byModel ?? {}).sort((a, b) => totalTokens(b[1]) - totalTokens(a[1]))[0]?.[0] ?? null;

// Puntos porcentuales de una ventana, o { reason } si no es comparable (falta dato o hubo reset entre medias).
function windowDelta(s, e, label) {
  if (!s || !e || s.utilization == null || e.utilization == null) return { delta: null, reason: `sin dato ${label}` };
  if ((s.resetsAt ?? null) !== (e.resetsAt ?? null) || e.utilization < s.utilization) return { delta: null, reason: `reset ${label}` };
  return { delta: Math.round((e.utilization - s.utilization) * 1000) / 10, reason: null };
}

export function analyzeRun(events) {
  const start = events.find((e) => e.type === "run_start");
  const end = events.findLast((e) => e.type === "run_end");
  const quotas = events.filter((e) => e.type === "quota");
  const legacy = start && !("quota" in start) && !(end && "quota" in end);

  let qs = start?.quota ?? null;
  let qe = end?.quota ?? null;
  let approx = false;
  if (legacy && quotas.length >= 2) { qs = quotas[0]; qe = quotas.at(-1); approx = true; }

  const reasons = [];
  const deltas = {};
  for (const [key, label] of WINDOWS) {
    const r = windowDelta(qs?.[key], qe?.[key], label);
    deltas[key] = r.delta;
    if (r.reason) reasons.push(r.reason);
  }
  let reason = null;
  if (!end) reason = "abierto";
  else if (!qs || !qe) reason = "sin cuota";
  else if (approx) reason = "aproximado";
  else if (reasons.length) reason = reasons.join(", ");

  const usage = events.findLast((e) => e.type === "orchestrator_usage");
  const tasks = new Set(events.filter((e) => e.type === "task_start").map((e) => e.taskId));
  const subLast = new Map();
  for (const e of events) if (e.type === "task_usage") subLast.set(e.taskId, e.byModel);
  const orchUsage = end?.byModel ?? usage?.byModel;
  const subs = [...subLast.values()];

  return {
    runId: start?.runId ?? null,
    startedAt: start?.t ?? null,
    day: start ? dayOf(start.t) : null,
    profile: start?.profile ?? qs?.profile ?? "trabajo",
    orchestrator: end?.mainModel ?? events.findLast((e) => e.type === "main_model")?.model ?? dominantModel(end?.byModel ?? usage?.byModel) ?? start?.model ?? "?",
    delta5: deltas.fiveHour,
    delta7: deltas.sevenDay,
    approx,
    closed: Boolean(end),
    reliable: reason === null,
    reason,
    orchTokens: sumByModel(orchUsage),
    subTokens: subs.reduce((n, b) => n + sumByModel(b), 0),
    orchFresh: freshByModel(orchUsage),
    subFresh: subs.reduce((n, b) => n + freshByModel(b), 0),
    weighted: weightedByModel(orchUsage) + subs.reduce((n, b) => n + weightedByModel(b), 0),
    tasks: tasks.size
  };
}

// El alias de la CLI ("opus") y el id real (claude-opus-5-5) son el mismo orquestador. Los runs antiguos solo guardaron
// el alias: se agrupan bajo el id real más frecuente de su familia en el informe; sin ninguno, queda el alias.
const SHORT_ALIAS = /^(opus|sonnet|haiku)$/i;
function aliasResolver(analyses) {
  const counts = new Map();
  for (const a of analyses) {
    if (!a.orchestrator || a.orchestrator === "?" || SHORT_ALIAS.test(a.orchestrator)) continue;
    const fam = modelFamily(a.orchestrator);
    const byName = counts.get(fam) ?? new Map();
    byName.set(a.orchestrator, (byName.get(a.orchestrator) ?? 0) + 1);
    counts.set(fam, byName);
  }
  return (name) => {
    if (!SHORT_ALIAS.test(name ?? "")) return name;
    const best = [...(counts.get(modelFamily(name)) ?? [])].sort((x, y) => y[1] - x[1])[0];
    return best ? best[0] : name;
  };
}

const round1 = (n) => Math.round(n * 10) / 10;

export function buildCuotaReport(analyses, { approx = false } = {}) {
  const groups = new Map();
  const resolve = aliasResolver(analyses);
  for (const a of analyses) {
    if (!a.day) continue;
    const orchestrator = resolve(a.orchestrator);
    const key = `${a.day}|${orchestrator}|${a.profile}`;
    if (!groups.has(key)) groups.set(key, { day: a.day, orchestrator, profile: a.profile, runs: 0, reliable: 0, sum5: 0, n5: 0, tasks5: 0, sum7: 0, n7: 0, tasks7: 0, tasks: 0, orchTokens: 0, subTokens: 0, orchFresh: 0, subFresh: 0, w5: 0, wRuns5: 0, wSum5: 0 });
    const g = groups.get(key);
    g.runs += 1;
    const exact = a.closed && (approx || !a.approx);
    if (exact && a.delta5 != null && a.delta7 != null) { g.reliable += 1; g.tasks += a.tasks; g.orchTokens += a.orchTokens; g.subTokens += a.subTokens; g.orchFresh += a.orchFresh; g.subFresh += a.subFresh; }
    if (exact && a.delta5 != null) {
      g.sum5 += a.delta5; g.n5 += 1; g.tasks5 += a.tasks;
      if (a.weighted > 0) { g.wSum5 += a.delta5; g.w5 += a.weighted; g.wRuns5 += 1; }
    }
    if (exact && a.delta7 != null) { g.sum7 += a.delta7; g.n7 += 1; g.tasks7 += a.tasks; }
  }
  return [...groups.values()]
    .map((g) => ({
      ...g,
      sum5: round1(g.sum5), sum7: round1(g.sum7),
      avg5: g.n5 ? round1(g.sum5 / g.n5) : null,
      avg7: g.n7 ? round1(g.sum7 / g.n7) : null,
      ppPerTask5: g.tasks5 ? round1(g.sum5 / g.tasks5) : null,
      ppPerTask7: g.tasks7 ? round1(g.sum7 / g.tasks7) : null,
      ppPerMtokW5: g.w5 > 0 ? round1(g.wSum5 / (g.w5 / 1e6)) : null,
      fewSamples: g.wRuns5 < MIN_RUNS_RATIO
    }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.orchestrator.localeCompare(b.orchestrator) || a.profile.localeCompare(b.profile));
}

const fmt = (n) => (n == null ? "-" : n.toFixed(1));
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

function table(header, rows) {
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => String(r[i]).length)));
  const line = (r) => r.map((c, i) => (i < 3 ? String(c).padEnd(widths[i]) : String(c).padStart(widths[i]))).join("  ");
  return [line(header), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n");
}

export function formatCuotaReport(analyses, { verbose = false, approx = false } = {}) {
  if (!analyses.length) return "Sin ejecuciones que analizar.";
  const rows = buildCuotaReport(analyses, { approx });
  const header = ["dia", "orquestador", "perfil", "runs", "fiables", "d5h/run", "d7d/run", "sum5h", "sum7d", "fresh orq", "fresh sub", "encargos", "pp5h/enc", "pp7d/enc", "pp5h/Mtok pond"];
  const body = rows.map((r) => [r.day, r.orchestrator, r.profile, r.runs, r.reliable, fmt(r.avg5), fmt(r.avg7), fmt(r.sum5), fmt(r.sum7), fmtTok(r.orchFresh), fmtTok(r.subFresh), r.tasks, fmt(r.ppPerTask5), fmt(r.ppPerTask7), r.ppPerMtokW5 == null ? "-" : `${fmt(r.ppPerMtokW5)}${r.fewSamples ? "*" : ""}`]);
  const out = [table(header, body), "", `pp = puntos porcentuales de cuota (fin - inicio). ${approx ? "INCLUYE runs con cuota aproximada (primer y último muestreo del run, no atado a inicio/fin)." : "Sumas y medias solo con runs cerrados y con dato exacto (--aprox añade los antiguos, aproximados)."} Tokens y encargos solo de runs con delta completo. fresh = entrada + salida + escritura de caché (sin lectura de caché); desde esta versión el histórico anterior (total) no es comparable. pp5h/Mtok pond = pp de la ventana de 5 h por millón de tokens fresh ponderados por tarifa de entrada relativa a Opus (proxy, no es un dato de Anthropic).`];
  if (rows.some((r) => r.ppPerMtokW5 != null && r.fewSamples)) out.push(`* poco fiable: menos de ${MIN_RUNS_RATIO} runs con delta 5h y tokens.`);

  const bad = analyses.filter((a) => !a.reliable);
  if (bad.length) {
    const byReason = new Map();
    for (const a of bad) byReason.set(a.reason, (byReason.get(a.reason) ?? 0) + 1);
    out.push(`NO FIABLES: ${bad.length} de ${analyses.length} runs (${[...byReason].map(([r, n]) => `${r}: ${n}`).join(", ")}).`);
    if (verbose) for (const a of bad) out.push(`  ! ${a.runId}  ${a.day}  ${a.orchestrator}  ${a.profile}  ${a.reason}`);
    else out.push("  (--detalle lista cada run no fiable)");
  }
  return out.join("\n");
}
