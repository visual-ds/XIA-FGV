/* Envía las solicitudes de revisión de Xia al agente local. */
const baseURL = "http://127.0.0.1:8765";
const sessionKey = "xiaLocalReviewToken";
const overleaf = /^https:\/\/(?:www\.)?overleaf\.com\/project\//;

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!overleaf.test(sender.url || "") || sender.frameId !== 0) return;
  if (message?.type !== "XIA_REVIEW_START" && message?.type !== "XIA_REVIEW_STATUS") return;

  handleReview(message)
    .then(reply)
    .catch(() => reply({
      error: "No se pudo conectar con Xia. Comprueba que review_server.py siga abierto.",
    }));
  return true;
});

async function handleReview(message) {
  const start = message.type === "XIA_REVIEW_START";
  if (!start && !/^[a-f0-9]{32}$/.test(message.id || "")) {
    return { error: "Identificador de revisión inválido." };
  }
  if (start && typeof message.source !== "string") {
    return { error: "No se recibió el archivo activo." };
  }

  const stored = await chrome.storage.session.get(sessionKey);
  const supplied = typeof message.token === "string" ? message.token.trim() : "";
  const token = supplied || stored[sessionKey];
  if (!token) return { needsToken: true };

  const headers = { Authorization: "Bearer " + token };
  if (start) headers["Content-Type"] = "application/json";

  const response = await fetch(baseURL + (start ? "/reviews" : "/reviews/" + message.id), {
    method: start ? "POST" : "GET",
    headers,
    body: start ? JSON.stringify({ source: message.source }) : undefined,
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });

  if (response.status === 401) {
    if (token === stored[sessionKey]) await chrome.storage.session.remove(sessionKey);
    return { needsToken: true };
  }

  const data = await response.json();
  if (!response.ok) return { error: data.error || "El agente rechazó la solicitud." };
  if (supplied) await chrome.storage.session.set({ [sessionKey]: supplied });
  return { review: data };
}