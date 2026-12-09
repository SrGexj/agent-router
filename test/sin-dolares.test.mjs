// Con ROUTER_SHOW_USD apagado (por defecto) ninguna pieza del dashboard pinta un importe en dólares.
// Se renderiza a HTML (react-dom/server) los paneles reales y se busca "$" en el resultado.
import { describe, it, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { reduceEvents } from "../src/core/reducer.mjs";
import { aggregateSavings } from "../src/core/details.mjs";
import { buildProfile } from "../src/core/consumo.mjs";
import { setShowUsd, showUsd } from "../dashboard/src/flags.js";
import { DetailPanel, QuotaPanel } from "../dashboard/src/Panels.jsx";
import { ConsumoPanel } from "../dashboard/src/Consumo.jsx";
import Scene from "../dashboard/src/scene/Scene.jsx";

afterEach(() => setShowUsd(false));

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const NOW = new Date(2026, 9, 15, 10, 0, 0);
const M = 1_000_000;
const u = (input = 0, output = 0, cacheRead = 0) => ({ input, output, cacheRead, cacheWrite5m: 0, cacheWrite1h: 0 });
const events = [
  { type: "run_start", runId: "r", task: "Añade validación", mode: "orquestado", model: "opus", cwd: "/", t: 0 },
  { type: "task_start", taskId: "a", agent: "programador", description: "d", prompt: "", t: 1000 },
  { type: "task_model", taskId: "a", model: "claude-sonnet-5-5", t: 1100 },
  { type: "task_usage", taskId: "a", byModel: { "claude-sonnet-5-5": u(M, 100_000, 5 * M) }, t: 2000 },
  { type: "task_end", taskId: "a", status: "completed", summary: "ok", t: 3000 },
  { type: "orchestrator_usage", byModel: { "claude-opus-5-5": u(100_000, 50_000, 3 * M) }, t: 5000 },
  { type: "shadow_route", model: "convaiinnovations/laya", choice: "asistente", confidence: 0.8, reason: "x", latencyMs: 500, costUsd: 0.001, t: 10 },
  { type: "run_end", exitCode: 0, t: 190_000 }
];
const run = reduceEvents(events);
const html = (el) => renderToStaticMarkup(el);

describe("flag apagado: sin $ en la UI", () => {
  it("por defecto el flag está apagado", () => expect(showUsd()).toBe(false));

  it("panel de detalle (gasto, sombra, encargos)", () => {
    const out = html(h(DetailPanel, { run, now: 200_000 }));
    expect(out).not.toContain("$");
    expect(out).toContain("tok"); // tokens fresh como cifra principal
    expect(out).toMatch(/Cuota evitada est/);
  });

  it("panel de cuota con cuota evitada estimada", () => {
    const savings = aggregateSavings([run]);
    const out = html(h(QuotaPanel, { quotas: {}, now: 0, savingsByProfile: { trabajo: savings }, shadowByProfile: {} }));
    expect(out).not.toContain("$");
    expect(out).toMatch(/Cuota evitada est/);
    expect(out).toMatch(/≈ \d+ %/);
  });

  it("escena: barra de uso por tokens y sin gasto en dólares", () => {
    const out = html(h(Scene, { run, phase: "entrega", now: 200_000, packets: [] }));
    expect(out).not.toContain("$");
    expect(out).toContain("uso");
  });

  it("panel de consumo (periodos, por modelo, ritmo, seat)", () => {
    const profile = buildProfile({ profile: "trabajo", snapshot: fixture("monitor-once.json"), entries: fixture("monitor-entries.json"), now: NOW, seatUsdMonth: 18 });
    const out = html(h(ConsumoPanel, { data: { profiles: { trabajo: profile }, seatUsdMonth: 18, updatedAt: new Date(NOW).toISOString() }, quotas: {}, now: NOW.getTime() }));
    expect(out).not.toContain("$");
    expect(out).not.toContain("Rendimiento del seat");
    expect(out).toContain("tok");
  });
});

describe("flag encendido: reaparece el $", () => {
  it("detalle, escena y consumo enseñan importes", () => {
    setShowUsd(true);
    expect(html(h(DetailPanel, { run, now: 200_000 }))).toContain("$");
    expect(html(h(Scene, { run, phase: "entrega", now: 200_000, packets: [] }))).toContain("$");
    const profile = buildProfile({ profile: "trabajo", snapshot: fixture("monitor-once.json"), entries: fixture("monitor-entries.json"), now: NOW, seatUsdMonth: 18 });
    const out = html(h(ConsumoPanel, { data: { profiles: { trabajo: profile }, seatUsdMonth: 18, updatedAt: new Date(NOW).toISOString() }, quotas: {}, now: NOW.getTime() }));
    expect(out).toContain("Rendimiento del seat");
  });
});

describe("tokens fresh en la UI", () => {
  it("el detalle muestra fresh como cifra principal y la caché leída aparte", () => {
    const out = html(h(DetailPanel, { run, now: 200_000 }));
    expect(out).toContain("1,1 M tok"); // programador: 1 M entrada + 0,1 M salida, sin los 5 M de caché leída
    expect(out).toContain("lectura de caché");
    expect(out).not.toContain("6,1 M tok");
  });
});
