// Renders /api/status. Read-only: the only request this page makes is the
// GET below (plus the Refresh button re-running it).
(() => {
  const $ = (id) => document.getElementById(id);
  const cell = (v) => (v === null || v === undefined || v === "" ? "—" : String(v));
  const time = (v) => {
    if (!v) return "—";
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
  };

  const EXIT_COLS = [
    "label", "spec", "fresh", "retries", "attempts", "ok", "quota429", "forbidden403",
    "server5xx", "transport", "other", "cooling", "cooldownUntil", "selfCheckFails",
    "lastStatus", "lastError", "lastAt",
  ];

  function card(label, value) {
    const box = document.createElement("div");
    box.className = "card";
    const k = document.createElement("div");
    k.className = "k";
    k.textContent = label;
    const v = document.createElement("div");
    v.className = "v";
    v.textContent = value === null || value === undefined ? "—" : String(value);
    box.append(k, v);
    return box;
  }

  function renderConfig(cfg) {
    const box = $("config");
    box.replaceChildren();
    const items = [
      ["strategy", cfg.strategy], ["maxAttempts", cfg.maxAttempts], ["maxAttemptsPerGroup", cfg.maxAttemptsPerGroup],
      ["cooldownSecs", cfg.cooldownSecs], ["selfCheckMs", cfg.selfCheckMs], ["selfCheckSecs", cfg.selfCheckSecs],
      ["freshCooldownSecs", cfg.freshCooldownSecs], ["timeoutMs", cfg.timeoutMs],
      ["quotaRetryThresholdSecs", cfg.quotaRetryThresholdSecs], ["quotaRetryBudgetMs", cfg.quotaRetryBudgetMs],
      ["freshDrawMax", cfg.freshDrawMax], ["freshDrawBudgetMs", cfg.freshDrawBudgetMs], ["freshDrawTimeoutMs", cfg.freshDrawTimeoutMs],
      ["toolCallRetryMax", cfg.toolCallRetryMax], ["zenToolAliasing", cfg.zenToolAliasing ? JSON.stringify(cfg.zenToolAliasing) : null],
    ];
    for (const [k, v] of items) box.append(card(k, v));
    const labels = (cfg.exits || []).map((e) => `${e.label}${e.fresh === undefined ? "" : ` (fresh=${e.fresh}, retries=${e.retries ?? "—"})`}`);
    box.append(card("exit labels", labels.length ? labels.join(" → ") : "—"));
  }

  function renderStats(stats, last) {
    const box = $("stats");
    box.replaceChildren();
    if (!stats) { box.append(card("state", "no state file yet")); return; }
    for (const k of ["total", "ok", "failed", "attempts", "fallbacks"]) box.append(card(k, stats[k]));
    if (last) {
      for (const [k, v] of [["last status", last.status], ["last ms", last.ms], ["last attempts", last.attempts],
        ["last waitedMs", last.waitedMs], ["last waits", last.waits], ["last exits", (last.exits || []).join(" → ")]]) {
        box.append(card(k, v));
      }
    }
  }

  function renderExits(exits) {
    const body = $("exits-body");
    body.replaceChildren();
    for (const e of exits) {
      const tr = document.createElement("tr");
      if (e.cooling) tr.className = "cooling";
      for (const col of EXIT_COLS) {
        const td = document.createElement("td");
        const v = e[col];
        td.textContent = col === "lastAt" || col === "cooldownUntil" ? time(v) : cell(v);
        tr.append(td);
      }
      body.append(tr);
    }
    if (!exits.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = EXIT_COLS.length;
      td.textContent = "no exits in the state file yet";
      tr.append(td);
      body.append(tr);
    }
  }

  function render(data) {
    $("status").textContent = data.status;
    $("status").className = "badge " + (data.status === "ok" ? "ok" : data.status === "degraded" ? "bad" : "none");
    renderConfig(data.config || {});
    renderStats(data.stats, data.last);
    if (data.toolResilience) {
      const box = $("stats");
      for (const [k, v] of [["toolRetries", data.toolResilience.toolRetries], ["toolMalformed", data.toolResilience.toolMalformed], ["toolRepairs", data.toolResilience.toolRepairs],
        ["lastToolRetry", data.toolResilience.lastToolRetry ? JSON.stringify(data.toolResilience.lastToolRetry) : null]]) box.append(card(k, v));
    }
    renderExits(data.exits || []);
    $("generated").textContent = `generated ${time(data.generatedAt)} · v${data.plugin?.version ?? "?"} · ${data.readOnly ? "read-only" : ""}`;
    $("statefile").textContent = data.state?.file ? `state: ${data.state.file}${data.state.available ? "" : " (missing)"}` : "state: disabled";
  }

  async function load() {
    try {
      const res = await fetch("api/status", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      render(await res.json());
    } catch (err) {
      $("status").textContent = "unreachable";
      $("status").className = "badge bad";
      $("generated").textContent = `error: ${err?.message ?? err}`;
    }
  }

  $("refresh")?.addEventListener("click", load);
  load();
})();
