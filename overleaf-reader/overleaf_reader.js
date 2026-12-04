
(() => {
  "use strict";
  if (document.getElementById("xia-overleaf-reader")) return;

  const kinds = ["definition", "theorem", "lemma", "corollary", "proposition", "example"];
  const leanStatus = {
    defined: "Definición formalizada",
    proved: "Demostrado en Lean",
    disproved: "Refutado en Lean",
    blocked: "Bloqueado por dependencia",
    needs_review: "Por revisar",
  };
  const evidenceStatus = {
    supported: "Respaldado por el texto",
    possible_discrepancy: "Posible discrepancia",
    insufficient_evidence: "Evidencia insuficiente",
  };

  let source = null;
  let report = null;
  let selectedFile = "";
  let bridgeSeen = false;
  let loadId = 0;
  let reviewSnapshot = null;
  let reviewMessage = "";
  let reviewRunning = false;
  let snapshotId = 0;
  let status, fileStatus, list, download, reviewControl, reviewStatus;

  function text(tag, value, className) {
    const item = document.createElement(tag);
    item.textContent = value;
    if (className) item.className = className;
    return item;
  }

  function button(label, action) {
    const control = text("button", label);
    control.type = "button";
    control.addEventListener("click", action);
    return control;
  }

  function send(type, fields = {}) {
    window.postMessage({ type, ...fields }, location.origin);
  }

  function maskComments(source) {
    const chars = source.split("");
    for (let i = 0; i < source.length; i += 1) {
      if (source[i] !== "%") continue;
      let slashes = 0;
      for (let j = i - 1; j >= 0 && source[j] === "\\"; j -= 1) slashes += 1;
      if (slashes % 2 !== 0) continue;
      while (i < source.length && source[i] !== "\n") chars[i++] = " ";
    }
    return chars.join("");
  }

  function outline(latex) {
    const masked = maskComments(latex);
    const aliases = new Map(kinds.map(kind => [kind, kind]));
    const declarations = /\\newtheorem\*?\s*\{([^}]+)\}\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g;
    for (const match of masked.matchAll(declarations)) {
      const kind = match[2].trim().toLowerCase();
      if (kinds.includes(kind)) aliases.set(match[1], kind);
    }

    const entries = [];
    const body = /\\begin\s*\{document\}/.exec(masked);
    const start = body ? body.index + body[0].length : 0;
    const endDocument = /\\end\s*\{document\}/.exec(masked.slice(start));
    const end = endDocument ? start + endDocument.index : masked.length;
    const pattern = /\\(?:section|subsection)\*?\s*\{([^}]+)\}|\\begin\s*\{([^}]+)\}/g;

    for (const match of masked.matchAll(pattern)) {
      if (match.index < start || match.index >= end) continue;
      const kind = aliases.get((match[2] || "").replace(/\*$/, ""));
      if (!kind && !match[1]) continue;
      entries.push({
        kind,
        title: match[1] || kind,
        position: match.index,
        line: lineAt(latex, match.index),
      });
    }
    return entries;
  }

  function lineAt(latex, position) {
    return latex.slice(0, position).split("\n").length;
  }

  function lineOffset(latex, line) {
    if (!Number.isInteger(line) || line < 1) return null;
    let position = 0;
    for (let current = 1; current < line; current += 1) {
      const next = latex.indexOf("\n", position);
      if (next < 0) return null;
      position = next + 1;
    }
    return position;
  }

  function locate(latex, excerpt, line) {
    if (typeof excerpt !== "string" || !excerpt.trim()) return null;
    const snippet = excerpt.replace(/\r\n?/g, "\n");
    const first = latex.indexOf(snippet);
    if (first < 0) return null;
    const offset = lineOffset(latex, line);
    if (offset !== null && latex.startsWith(snippet, offset)) return offset;
    return latex.indexOf(snippet, first + 1) < 0 ? first : null;
  }

  function goTo(label, position) {
    const snapshot = source;
    return button(label, () => {
      if (source === snapshot) send("XIA_READER_NAVIGATE", { position, source: snapshot });
    });
  }

  function showExcerpt(parent, label, fragment, jump) {
    const group = document.createElement("div");
    group.className = "fragment";
    group.append(text("strong", label));
    if (fragment.key) group.append(text("small", fragment.key));

    const position = jump && source !== null
      ? locate(source, fragment.excerpt, fragment.line)
      : null;

    if (position !== null) {
      group.append(goTo("Ir a la línea " + lineAt(source, position), position));
    } else if (Number.isInteger(fragment.line) && jump) {
      group.append(text("small", "Línea " + fragment.line + " del informe"));
    }

    if (fragment.location) group.append(text("small", fragment.location));
    if (fragment.lean_status) {
      group.append(text("small", leanStatus[fragment.lean_status] || fragment.lean_status));
    }
    if (fragment.excerpt) group.append(text("pre", fragment.excerpt));
    parent.append(group);
  }

  function observationView(observation) {
    const details = document.createElement("details");
    const badge = evidenceStatus[observation.status] || observation.status || "Observación";
    const className = observation.status === "possible_discrepancy" ? "warning" : "";

    details.append(text("summary", badge, className));
    if (observation.explanation) details.append(text("p", observation.explanation));
    if (observation.claim) {
      showExcerpt(details, "Fragmento revisado", observation.claim, true);
    }
    if (observation.evidence) {
      const external = observation.evidence.kind === "external";
      showExcerpt(
        details,
        external ? "Fuente citada" : "Resultado citado",
        observation.evidence,
        !external,
      );
    }
    return details;
  }

  function reportView(row, position) {
    const details = document.createElement("details");
    const state = leanStatus[row.status] || row.status || "Por revisar";
    const observations = Array.isArray(row.observations) ? row.observations : [];
    const count = observations.length;
    const note = count ? " · " + count + (count === 1 ? " observación" : " observaciones") : "";

    details.append(text("summary", row.label + " · " + state + note));

    if (position !== null) {
      details.append(goTo("Ir al bloque · línea " + lineAt(source, position), position));
    } else {
      details.append(text("small", "No se localizó este bloque en el archivo activo."));
    }

    if (row.explanation) {
      details.append(text("p", row.explanation));
    }

    if (row.diagnostics) {
      const diagnostics = document.createElement("details");
      diagnostics.append(
        text("summary", "Diagnóstico de Lean o del agente"),
        text("pre", row.diagnostics),
      );
      details.append(diagnostics);
    }

    for (const observation of observations) {
      details.append(observationView(observation));
    }

    return details;
  }

  function render() {
    list.replaceChildren();
    showReviewStatus();

    const latex = source;
    const entries = latex === null ? [] : outline(latex);
    const byPosition = new Map();
    const unmatched = [];

    for (const row of report || []) {
      const position = latex === null ? null : locate(latex, row.source, row.line);
      const matched = position === null
        ? null
        : entries.find(entry =>
            entry.kind &&
            entry.position >= position &&
            entry.position < position + row.source.length
          );

      if (matched && !byPosition.has(matched.position)) {
        byPosition.set(matched.position, row);
      } else {
        unmatched.push({ row, position });
      }
    }

    const count = entries.filter(entry => entry.kind).length;
    if (latex !== null) {
      status.textContent = "Editor conectado · " + count + " bloques";
      download.disabled = false;
    }
    if (report) {
      fileStatus.textContent = selectedFile + " · " + byPosition.size + " de " +
        report.length + " bloques localizados";
      if (unmatched.length) {
        fileStatus.textContent += " · revisa si el informe corresponde al archivo activo";
      }
    }

    for (const entry of entries) {
      const item = document.createElement("li");
      const row = byPosition.get(entry.position);
      if (row) {
        item.append(reportView(row, entry.position));
      } else {
        const suffix = !entry.kind ? "" : reviewRunning && source === reviewSnapshot
          ? " · pendiente"
          : " · sin informe";
        item.append(goTo(entry.title + " · línea " + entry.line + suffix, entry.position));
      }
      list.append(item);
    }
    for (const { row, position } of unmatched) {
      const item = document.createElement("li");
      item.append(reportView(row, position));
      list.append(item);
    }
  }

  function parseReport(contents) {
    const rows = JSON.parse(contents.replace(/^\uFEFF/, ""));
    if (!Array.isArray(rows) || !rows.length || rows.some(row =>
      !row ||
      typeof row.name !== "string" ||
      typeof row.source !== "string" ||
      (row.observations !== undefined && !Array.isArray(row.observations))
    )) {
      throw new Error("El archivo debe ser un report.json generado por Xia.");
    }
    return rows.map(row => ({
      ...row,
      label: typeof row.label === "string" && row.label ? row.label : row.name,
      observations: (row.observations || []).filter(item => item && typeof item === "object"),
    }));
  }

  function showReviewStatus() {
    reviewControl.disabled = source === null || reviewRunning;
    const changed = reviewSnapshot !== null && reviewSnapshot !== source;
    reviewStatus.textContent = changed && reviewMessage
      ? reviewMessage + " · El archivo activo cambió desde el inicio de esta revisión."
      : reviewMessage;
  }

  function captureActiveSource() {
    return new Promise((resolve, reject) => {
      const requestId = ++snapshotId;

      function onSnapshot(event) {
        if (event.source !== window || event.origin !== location.origin) return;
        if (
          event.data?.type !== "XIA_READER_SNAPSHOT_RESULT" ||
          event.data.requestId !== requestId
        ) return;

        clearTimeout(timer);
        window.removeEventListener("message", onSnapshot);
        const current = event.data.source;
        if (typeof current === "string" && current.trim()) resolve(current);
        else reject(new Error("Abre el archivo .tex en Código fuente."));
      }

      const timer = setTimeout(() => {
        window.removeEventListener("message", onSnapshot);
        reject(new Error("El editor de Overleaf no respondió. Recarga la pestaña y vuelve a intentar."));
      }, 2000);

      window.addEventListener("message", onSnapshot);
      send("XIA_READER_SNAPSHOT", { requestId });
    });
  }

  async function startReview() {
    if (reviewRunning) return;
    loadId += 1;
    reviewRunning = true;
    reviewSnapshot = null;
    reviewMessage = "Leyendo el archivo activo…";
    showReviewStatus();

    try {
      const snapshot = await captureActiveSource();
      source = snapshot;
      render();

      const request = { type: "XIA_REVIEW_START", source: snapshot };
      let result = await chrome.runtime.sendMessage(request);
      if (result?.needsToken) {
        const token = window.prompt("Pega el código de conexión de Xia que muestra la terminal.");
        if (!token?.trim()) {
          reviewMessage = "Conexión cancelada.";
          return;
        }
        result = await chrome.runtime.sendMessage({ ...request, token });
      }
      if (result?.needsToken) {
        throw new Error("Código inválido. Usa el código del servicio local que está abierto.");
      }
      if (!result?.review) {
        throw new Error(result?.error || "El agente no devolvió una revisión.");
      }

      reviewSnapshot = snapshot;
      selectedFile = "Revisión desde Overleaf";
      report = [];
      let previousRecords = "";
      let update = result.review;

      for (;;) {
        const finished = update.state === "finished" || update.state === "failed";
        const processed = update.records.length;

        if (update.state === "checking_lean") {
          reviewMessage = "Comprobando que Lean pueda cargar Mathlib…";
        } else if (update.state === "finished") {
          reviewMessage = "Revisión terminada · " + processed + " bloques procesados";
        } else if (update.state === "failed") {
          reviewMessage = "La revisión se detuvo · " + update.error;
        } else {
          reviewMessage = processed + " de " + update.total + " bloques procesados";
          if (processed === update.total) reviewMessage += " · contrastando referencias…";
        }

        const currentRecords = JSON.stringify(update.records);
        if (currentRecords !== previousRecords) {
          previousRecords = currentRecords;
          report = update.records;
          render();
        } else {
          showReviewStatus();
        }
        if (finished) break;

        await new Promise(resolve => setTimeout(resolve, 1200));
        const latest = await chrome.runtime.sendMessage({
          type: "XIA_REVIEW_STATUS",
          id: update.id,
        });
        if (!latest?.review) {
          throw new Error(latest?.error || "Se perdió la conexión con la revisión.");
        }
        update = latest.review;
      }
    } catch (error) {
      reviewMessage = error.message || "No se pudo iniciar la revisión.";
    } finally {
      reviewRunning = false;
      render();
    }
  }

  async function loadReport(file) {
    const request = ++loadId;
    try {
      const rows = parseReport(await file.text());
      if (request !== loadId) return;

      report = rows;
      reviewSnapshot = null;
      reviewMessage = "";
      selectedFile = file.name;
      render();
    } catch {
      if (request !== loadId) return;
      fileStatus.textContent = "No se pudo cargar el informe. Selecciona un report.json de Xia.";
      if (report) fileStatus.textContent += " Sigue abierto " + selectedFile + ".";
    }
  }

  function downloadLatex() {
    if (source === null) return;
    const url = URL.createObjectURL(new Blob([source], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "overleaf_activo.tex";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function start() {
    const host = document.createElement("div");
    host.id = "xia-overleaf-reader";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = text("style", `
      :host {
        position: fixed;
        right: 16px;
        top: 100px;
        z-index: 2147483647;
        font: 14px system-ui;
        color: #17243c;
      }
      section {
        background: #fff;
        border: 1px solid #26786b;
        border-radius: 10px;
        padding: 14px;
        width: min(360px, calc(100vw - 60px));
        max-height: 70vh;
        overflow: auto;
        box-shadow: 0 6px 22px #0003;
      }
      h2 { margin: 0 0 8px; font-size: 17px; }
      p { margin: 7px 0; line-height: 1.4; }
      button {
        cursor: pointer;
        border: 1px solid #b6c9c4;
        background: #f4f8f7;
        color: #164a43;
        border-radius: 5px;
        margin: 3px;
        padding: 5px 8px;
        text-align: left;
      }
      button:disabled { cursor: default; opacity: .55; }
      summary { cursor: pointer; padding: 5px 0; font-weight: 600; }
      ol { padding-left: 20px; margin: 8px 0; }
      li { margin: 3px 0; }
      small { display: block; color: #496071; }
      details details, .fragment {
        border-left: 2px solid #d5e3df;
        padding-left: 8px;
        margin: 6px 0;
      }
      pre {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        background: #f4f6f8;
        padding: 7px;
        border-radius: 4px;
        font-size: 12px;
      }
      .warning { color: #854406; }
      [hidden] { display: none !important; }
    `);

    const box = document.createElement("section");
    const title = text("h2", "Xia · revisión matemática");
    const content = document.createElement("div");
    const collapse = button("Minimizar", () => {
      content.hidden = !content.hidden;
      collapse.textContent = content.hidden ? "Mostrar panel" : "Minimizar";
    });

    status = text("p", "Conectando con el editor de Overleaf…");
    status.setAttribute("role", "status");
    fileStatus = text("small", "");
    fileStatus.setAttribute("role", "status");
    list = document.createElement("ol");

    reviewControl = button("Revisar", startReview);
    reviewControl.disabled = true;
    reviewStatus = text("p", "");
    reviewStatus.setAttribute("role", "status");

    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.hidden = true;
    input.addEventListener("change", () => {
      const file = input.files[0];
      if (file && !reviewRunning) loadReport(file);
      input.value = "";
    });

    download = button("Descargar LaTeX", downloadLatex);
    download.disabled = true;
    const load = button("Cargar informe", () => {
      if (!reviewRunning) input.click();
    });

    content.append(
      status,
      reviewControl,
      load,
      button("Reconectar", () => send("XIA_READER_REQUEST")),
      download,
      input,
      reviewStatus,
      fileStatus,
      list,
    );
    box.append(title, collapse, content);
    shadow.append(style, box);
    document.body.append(host);

    send("XIA_READER_REQUEST");
    setTimeout(() => send("XIA_READER_REQUEST"), 500);
    setTimeout(() => {
      if (source === null) {
        status.textContent = bridgeSeen
          ? "Abre un archivo .tex en la vista Código fuente."
          : "El puente no respondió. Recarga la extensión y la pestaña de Overleaf.";
      }
    }, 5000);
  }

  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== location.origin || !status) return;
    const data = event.data;

    if (data?.type === "XIA_READER_BRIDGE") {
      bridgeSeen = true;
      if (source !== null) {
        source = null;
        download.disabled = true;
        status.textContent = "Abre un archivo .tex en la vista Código fuente.";
        render();
      }
    } else if (data?.type === "XIA_READER_DOCUMENT" && typeof data.source === "string") {
      bridgeSeen = true;
      if (data.source !== source) {
        source = data.source;
        render();
      }
    } else if (data?.type === "XIA_READER_ERROR" && typeof data.message === "string") {
      status.textContent = "Editor · " + data.message;
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();