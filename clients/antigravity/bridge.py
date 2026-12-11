"""Launch the pinned mcp-proxy release for one user-approved HTTPS endpoint."""

import os
import re
import sys
from pathlib import Path


def main():
    if len(sys.argv) != 3:
        sys.exit("Usage: bridge.py /absolute/path/to/mcp-proxy https://your-worker.example/mcp")
    executable, endpoint = sys.argv[1:]
    if not Path(executable).is_absolute() or Path(executable).name != "mcp-proxy" or not os.access(executable, os.X_OK):
        sys.exit("Set the absolute path to the installed mcp-proxy executable.")
    if not re.fullmatch(r"https://[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?/mcp", endpoint):
        sys.exit("Set the direct HTTPS Worker /mcp URL you approve.")
    token = os.environ.get("HEALTH_MCP_TOKEN", "")
    if not re.fullmatch(r"[A-Za-z0-9._~+/=\-]{32,}", token):
        sys.exit("Supply a valid HEALTH_MCP_TOKEN in the launcher environment.")

    # Give the child only the connection credential and optional local CA bundle.
    env = {"API_ACCESS_TOKEN": token}
    if ca_file := os.environ.get("SSL_CERT_FILE"):
        env["SSL_CERT_FILE"] = ca_file
    args = [executable, "--transport", "streamablehttp", "--log-level", "CRITICAL", endpoint]
    try:
        with open(os.devnull, "wb") as discard:
            os.dup2(discard.fileno(), sys.stderr.fileno())
        os.execve(executable, args, env)
    except OSError:
        sys.exit(1)


if __name__ == "__main__":
    main()
