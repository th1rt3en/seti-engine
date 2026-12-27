"""Writes services/engine/requirements.txt and services/ai/requirements.txt (what the Docker images install) from the uv.lock files.

    python tools/deploy/export_requirements.py            write them (after every change of a uv.lock)
    python tools/deploy/export_requirements.py --check    only say whether the engine's file is up to date (the Deploy workflow runs this)

The AI image installs the CPU build of torch by itself (its version is in the Dockerfiles), so torch and its CUDA packages are left out.
"""

from __future__ import annotations

import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HEAD = "# The packages of the image, from uv.lock with their hashes. Generated: python tools/deploy/export_requirements.py\n"
UV = ["uv"] if shutil.which("uv") else [sys.executable, "-m", "uv"]


def export(service: str, extra: str) -> str:
    cmd = [*UV, "export", "--locked", "--extra", extra, "--no-dev", "--no-emit-project", "--no-emit-package", "seti-engine", "--no-header", "-q"]
    out = subprocess.run(cmd, cwd=ROOT / "services" / service, check=True, capture_output=True, text=True).stdout
    blocks = re.split(r"\n(?=\S)", "\n".join(line for line in out.splitlines() if not line.strip().startswith("#")))
    skip = re.compile(r"(torch|triton|nvidia-[a-z0-9-]+|cuda-[a-z0-9-]+)==")
    return HEAD + "\n".join(b for b in blocks if not skip.match(b)) + "\n"


def main() -> int:
    check = "--check" in sys.argv
    for service, extra in (("engine", "service"),) if check else (("engine", "service"), ("ai", "lobby")):
        path = ROOT / "services" / service / "requirements.txt"
        text = export(service, extra)
        if check and (not path.exists() or path.read_text(encoding="utf8") != text):
            print(f"{path} does not match uv.lock: run python tools/deploy/export_requirements.py")
            return 1
        if not check:
            path.write_text(text, encoding="utf8", newline="\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
