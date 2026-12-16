"""macOS WebKit selection smoke test. Run after npm --prefix ui run build."""
from argparse import ArgumentParser
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
from threading import Thread

parser = ArgumentParser()
parser.add_argument("--tabs", choices=["by-host", "all-tabs"])
args = parser.parse_args()
source = Path(__file__).resolve()
assets = source.parents[2] / "ui" / "dist"
if not (assets / "index.html").exists():
    raise SystemExit("Build ui/dist before running this test")
with TemporaryDirectory() as work:
    probe = Path(work) / "probe"
    run(["swiftc", source.with_suffix(".swift"), "-o", probe], check=True)
    handler = partial(SimpleHTTPRequestHandler, directory=str(assets))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            command = [probe, f"http://127.0.0.1:{server.server_port}/"]
            if args.tabs:
                command.append(args.tabs)
            run(command, timeout=65 if args.tabs else 20, check=True)
        finally:
            server.shutdown()
