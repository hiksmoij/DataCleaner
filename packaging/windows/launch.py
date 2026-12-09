"""Start the portable copy of DataCleaner on the local computer."""

import os
from pathlib import Path
import runpy
import socket
import sys
from threading import Thread
import time
from urllib.request import ProxyHandler, build_opener
import webbrowser


HOST = "127.0.0.1"


def open_when_ready(url: str) -> None:
    opener = build_opener(ProxyHandler({}))
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            with opener.open(f"{url}/_stcore/health", timeout=1):
                break
        except OSError:
            time.sleep(0.2)
    else:
        return

    webbrowser.open(url)


def main() -> None:
    os.chdir(Path(__file__).resolve().parent)
    with socket.socket() as listener:
        listener.bind((HOST, 0))
        port = listener.getsockname()[1]

    url = f"http://{HOST}:{port}"
    print(f"Starting DataCleaner at {url}", flush=True)
    print("Keep this window open while you use the app.", flush=True)
    Thread(target=open_when_ready, args=(url,), daemon=True).start()

    sys.argv = [
        "streamlit", "run", "app.py",
        f"--server.address={HOST}",
        f"--server.port={port}",
        "--server.headless=true",
        "--browser.gatherUsageStats=false",
        "--server.fileWatcherType=none",
    ]
    runpy.run_module("streamlit", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
