#!/usr/bin/env python3
"""Exercise the installed Claude TUI against a disposable local Messages API."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import tempfile
import threading
from uuid import uuid4


ROOT = Path(__file__).resolve().parent.parent
PTY = runpy.run_path(str(ROOT / "test/pty.py"))


class Messages(BaseHTTPRequestHandler):
    calls = 0

    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if not self.path.startswith("/v1/messages"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")
            return
        Messages.calls += 1
        messages = body["messages"]
        last = json.dumps(messages[-1])
        marker = re.search(r"RECORDED-(EARLY|LATER)", last)
        context = json.dumps({"messages": messages, "system": body.get("system")})
        if marker:
            answer = marker[0]
            if marker[1] == "EARLY" and "SPLAY_REPLY_" in last:
                answer += " SPLAY_REPLY_" + uuid4().hex[:12]
        else:
            early = re.search(r"SPLAY_EARLY_[a-f0-9]{12}", context)
            later = re.search(r"SPLAY_LATER_[a-f0-9]{12}", context)
            answer = f"EARLY={early[0] if early else 'UNKNOWN'} LATER={later[0] if later else 'UNKNOWN'}"
            saved_reply = re.search(r"SPLAY_REPLY_[a-f0-9]{12}", context)
            if saved_reply:
                answer += " " + saved_reply[0]
        message = {"id": "msg_" + uuid4().hex, "type": "message", "role": "assistant", "content": [],
                   "model": body["model"], "stop_reason": None, "usage": {"input_tokens": 9, "output_tokens": 1}}
        events = [
            {"type": "message_start", "message": message},
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": answer}},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 8}},
            {"type": "message_stop"},
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write("".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events).encode())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--context", choices=("codex", "agy", "claude"), nargs=2)
    parser.add_argument("--legacy", action="store_true")
    args = parser.parse_args()
    if args.context and "claude" not in args.context:
        parser.error("The local Anthropic endpoint requires Claude Code on one side of the transfer")
    if args.legacy and not args.context:
        parser.error("--legacy requires --context")
    with (tempfile.TemporaryDirectory(prefix=".splay-test-", dir=ROOT) as folder,
          tempfile.TemporaryDirectory(prefix="splay-claude-offline-") as state,
          ThreadingHTTPServer(("127.0.0.1", 0), Messages) as server):
        config = Path(state, "claude")
        config.mkdir()
        api_key = "splay-local-test-key"
        (config / ".claude.json").write_text(json.dumps({
            "hasCompletedOnboarding": True, "theme": "dark", "customApiKeyResponses": {"approved": [api_key], "rejected": []},
        }))
        env = dict(os.environ, SPLAY_STATE_DIR=state, SPLAY_SOCKET=str(Path(state, "splay.sock")),
                   XDG_CONFIG_HOME=str(Path(state, "config")), TERM="xterm-256color", CLAUDE_CONFIG_DIR=str(config),
                   ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}", ANTHROPIC_API_KEY=api_key,
                   CLAUDE_CODE_DISABLE_AUTO_MEMORY="1", DISABLE_TELEMETRY="1", DISABLE_AUTOUPDATER="1", SPLAY_NO_SOUND="1")
        for key in ("TMUX", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"):
            env.pop(key, None)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            source, target = args.context or ("claude", None)
            PTY["live_fork"](env, folder, source, lambda: Messages.calls, context_target=target, legacy=args.legacy)
        finally:
            if Path(env["SPLAY_SOCKET"]).exists():
                PTY["rpc"](env, "shutdown")
            server.shutdown()
            thread.join(timeout=3)


if __name__ == "__main__":
    main()
