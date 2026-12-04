/* Puente entre el panel de Xia y el editor CodeMirror de Overleaf. */
(() => {
  "use strict";

  let view = null;
  let timer = null;
  const send = message => window.postMessage(message, location.origin);

  function publish() {
    if (!view) {
      send({ type: "XIA_READER_BRIDGE" });
      return;
    }

    try {
      send({
        type: "XIA_READER_DOCUMENT",
        source: view.state.doc.toString(),
      });
    } catch (error) {
      send({
        type: "XIA_READER_ERROR",
        message: String(error.message || error),
      });
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(publish, 200);
  }

  window.addEventListener("UNSTABLE_editor:extensions", event => {
    const detail = event.detail || {};
    const CodeMirror = detail.CodeMirror || window.CodeMirror;

    if (!CodeMirror?.ViewPlugin || !Array.isArray(detail.extensions)) {
      send({
        type: "XIA_READER_ERROR",
        message: "Overleaf no proporcionó el ViewPlugin esperado.",
      });
      return;
    }

    detail.extensions.push(CodeMirror.ViewPlugin.fromClass(class {
      constructor(editor) {
        this.editor = editor;
        view = editor;
        schedule();
      }

      update(update) {
        if (update.docChanged || update.focusChanged) {
          view = update.view;
          schedule();
        }
      }

      destroy() {
        if (view === this.editor) {
          view = null;
          schedule();
        }
      }
    }));
  });

  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;

    if (data?.type === "XIA_READER_REQUEST") {
      publish();
    } else if (data?.type === "XIA_READER_SNAPSHOT" && Number.isInteger(data.requestId)) {
      send({
        type: "XIA_READER_SNAPSHOT_RESULT",
        requestId: data.requestId,
        source: view ? view.state.doc.toString() : null,
      });
    } else if (data?.type === "XIA_READER_NAVIGATE" && view) {
      const text = view.state.doc.toString();

      if (
        data.source !== text ||
        !Number.isInteger(data.position) ||
        data.position < 0 ||
        data.position > text.length
      ) return;

      view.dispatch({
        selection: { anchor: data.position },
        scrollIntoView: true,
      });
      view.focus();
    }
  });

  send({ type: "XIA_READER_BRIDGE" });
})();