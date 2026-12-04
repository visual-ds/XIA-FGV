"""Local HTTP adapter for live Overleaf reviews."""

import argparse
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import secrets
import tempfile
from threading import Lock, Thread

import agent


HOST = "127.0.0.1"
PORT = 8765
MAX_REQUEST_BYTES = 2_000_000
REVIEW_PATH = re.compile(r"/reviews/([a-f0-9]{32})")


@dataclass
class Review:
    id: str
    directory: Path
    total: int
    state: str = "checking_lean"
    error: str = ""
    records: list = field(default_factory=list)


class ReviewServer(ThreadingHTTPServer):
    def __init__(self, project, model, attempts, token, port=PORT):
        self.project = project
        self.model = model
        self.attempts = attempts
        self.token = token
        self.lock = Lock()
        self.jobs = {}
        self.active = None
        super().__init__((HOST, port), ReviewHandler)

    def create_review(self, source, targets):
        with self.lock:
            if self.active is not None:
                return None
            review_id = secrets.token_hex(16)
            directory = self.project / f"overleaf_{review_id}_review"
            directory.mkdir()
            review = Review(review_id, directory, len(targets))
            self.jobs[review.id] = review
            self.active = review.id
            Thread(target=self.run_review, args=(review, source, targets), daemon=True).start()
            return review

    def run_review(self, review, source, targets):
        records = None
        error_message = ""
        try:
            with tempfile.TemporaryDirectory(prefix="xia_check_", dir=self.project) as directory:
                probe = Path(directory) / "Probe.lean"
                probe.write_text("import Mathlib\n", encoding="utf-8")
                passed, diagnostics = agent.lean_check(
                    self.project, str(probe.relative_to(self.project)),
                )
            if not passed:
                raise RuntimeError("Lean no pudo cargar Mathlib.\n" + diagnostics.strip())

            with self.lock:
                review.state = "running"
            records = agent.review(
                source, targets, self.project, review.directory, self.model,
                self.attempts, sources={},
            )
        except Exception as error:
            error_message = str(error) or type(error).__name__
        finally:
            with self.lock:
                if records is not None:
                    review.records = records
                review.error = error_message
                review.state = "failed" if error_message else "finished"
                self.active = None

    def get_review(self, review_id):
        with self.lock:
            review = self.jobs.get(review_id)
            if review is None:
                return None

            if review.state in {"running", "failed"}:
                try:
                    partial = json.loads(
                        (review.directory / "report.json").read_text(encoding="utf-8"),
                    )
                except (FileNotFoundError, UnicodeError, json.JSONDecodeError):
                    # The agent may be replacing the partial report right now.
                    pass
                else:
                    if isinstance(partial, list):
                        review.records = partial

            return {
                "id": review.id,
                "state": review.state,
                "total": review.total,
                "records": review.records,
                "error": review.error,
            }


class ReviewHandler(BaseHTTPRequestHandler):
    timeout = 10

    def send_json(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorized(self):
        valid_host = f"{HOST}:{self.server.server_port}"
        expected = f"Bearer {self.server.token}".encode("ascii")
        supplied = self.headers.get("Authorization", "").encode("utf-8")
        if self.headers.get("Host") != valid_host or not secrets.compare_digest(supplied, expected):
            self.send_json(401, {"error": "El código de conexión no es válido."})
            return False
        return True

    def do_POST(self):
        if not self.authorized():
            return
        if self.path != "/reviews":
            self.send_json(404, {"error": "Ruta desconocida."})
            return
        if self.headers.get_content_type() != "application/json":
            self.send_json(415, {"error": "La solicitud debe ser JSON."})
            return

        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_REQUEST_BYTES:
                raise ValueError("El archivo excede el límite de la revisión local o está vacío.")
            payload = json.loads(self.rfile.read(size))
            source = payload.get("source") if isinstance(payload, dict) else None
            if not isinstance(source, str) or not source.strip():
                raise ValueError("Abre un archivo LaTeX antes de revisar.")
            source.encode("utf-8")
            targets = agent.extract_targets(source)
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return

        try:
            review = self.server.create_review(source, targets)
        except OSError as error:
            self.send_json(500, {"error": f"No se pudo crear la revisión: {error}"})
            return
        if review is None:
            self.send_json(409, {"error": "El agente ya está revisando otro documento."})
            return
        self.send_json(202, self.server.get_review(review.id))

    def do_GET(self):
        if not self.authorized():
            return
        match = REVIEW_PATH.fullmatch(self.path)
        review = self.server.get_review(match[1]) if match else None
        if review is None:
            self.send_json(404, {"error": "La revisión ya no está disponible."})
            return
        self.send_json(200, review)

    def log_message(self, format_string, *args):
        # Repeated status polls do not need to appear in the terminal.
        pass


def main():
    parser = argparse.ArgumentParser(description="Conecta el agente de Xia con Overleaf.")
    parser.add_argument("--project", type=Path, default=Path("lean_workspace"))
    parser.add_argument("--model", required=True)
    parser.add_argument("--attempts", type=int, default=3)
    args = parser.parse_args()
    project = args.project.expanduser().resolve()
    if not (project / "lean-toolchain").is_file():
        parser.error("--project debe apuntar al proyecto Lean con Mathlib.")
    if args.attempts < 1:
        parser.error("--attempts debe ser al menos 1.")

    token = secrets.token_urlsafe(24)
    try:
        server = ReviewServer(project, args.model, args.attempts, token)
    except OSError as error:
        parser.exit(1, f"No se pudo iniciar el servicio local de Xia: {error}\n")
    with server:
        print(f"Xia escucha en http://{HOST}:{PORT}", flush=True)
        print(f"Código de conexión para Overleaf: {token}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nServicio de Xia detenido.")


if __name__ == "__main__":
    main()
