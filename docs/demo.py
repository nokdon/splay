#!/usr/bin/env python3
"""Record real Splay PTY frames with disposable repos and a deterministic agent."""

import argparse
from functools import cache
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
from textwrap import dedent

from PIL import Image, ImageDraw, ImageFont


DOCS = Path(__file__).resolve().parent
ROOT = DOCS.parent
COLS, ROWS = 100, 30
CELL_WIDTH, CELL_HEIGHT = 10, 20
PAD = 24
CACHE = "Cache lab"
CSV = "CSV parser"
FIRST = "Where should this cache evict entries?"
TTL = "Add TTL to cached lookups"
SWEEP = "Sweep expired entries on a timer"
LAZY = "Expire entries on read"
PARSE = "Handle commas inside quoted fields"
BRANCH = "lazy-expiry"

THEMES = {
    "dark": ("#e6e9ed", "#171b20", "#7d8a99", "#69c9d8", "#34414e"),
    "light": ("#262e37", "#f6f7f9", "#596775", "#007086", "#d3d9df"),
}
ANSI_DARK = ("#202630", "#ec8590", "#9ccc8e", "#e4be76", "#89b4f7", "#c6a9ec", "#69c9d8", "#d9e1e9")
ANSI_LIGHT = ("#242c35", "#a32939", "#286a37", "#7d5800", "#2553a0", "#774190", "#007086", "#aeb7c1")

BASE_CACHE = """\
export function cache(load) {
  const entries = new Map();
  return key => {
    if (!entries.has(key)) entries.set(key, load(key));
    return entries.get(key);
  };
}
"""
TTL_CACHE = """\
export function cache(load, options = {}) {
  const { ttl = 60_000, now = Date.now } = options;
  const entries = new Map();
  return key => {
    const entry = entries.get(key);
    if (entry && now() < entry.expiresAt) {
      return entry.value;
    }
    const value = load(key);
    entries.set(key, { value, expiresAt: now() + ttl });
    return value;
  };
}
"""
SWEEP_CACHE = TTL_CACHE.replace("  return key => {", """\
  const timer = setInterval(() => {
    for (const [key, entry] of entries) {
      if (now() >= entry.expiresAt) entries.delete(key);
    }
  }, ttl);
  timer.unref?.();
  return key => {""")
LAZY_CACHE = TTL_CACHE.replace("    const value = load(key);", """\
    if (entry) entries.delete(key);

    const value = load(key);""")


def exchange(title, live, reply, file=None, contents=None):
    data = {"live": dedent(live).strip(), "reply": dedent(reply).strip()}
    if file:
        data.update(file=file, contents=contents)
    return title, data


SCENARIO = dict([
    exchange(FIRST, "The cache needs a freshness check and a cleanup policy.", """
        ## Two separate decisions

        **Freshness:** a lookup must never return an expired value.
        Store an expiry timestamp next to each entry and check it on read.

        **Cleanup:** expired entries can stay in memory if a key is never
        read again. Use a sweep for cold keys, or bound the cache by size.

        Start with the freshness check. It gives both cleanup strategies
        the same baseline and avoids making a policy decision up front.
    """),
    exchange(TTL, "Added TTL checks with an injectable clock.", """
        ## Add a deadline to every entry

        The cache now stores a value and an expiration timestamp. Lookups
        refresh expired entries. The clock is injectable so tests can cross
        the expiry boundary without sleeping.

        ```js
        const entry = entries.get(key);
        if (entry && now() < entry.expiresAt) return entry.value;
        ```

        Cleanup of cold keys is still undecided. This checkpoint is a
        common starting point for both approaches.
    """, "cache.js", TTL_CACHE),
    exchange(SWEEP, "Added a periodic sweep to cache.js.\n\nCold keys are removed on the next sweep.\nThe timer is unref'd so Node can exit normally.", """
        ## Periodic cleanup

        A timer sweeps the map once per TTL interval, removing expired
        cold keys in batches. The lookup still checks expiry before use.

        ```js
        for (const [key, entry] of entries) {
          if (now() >= entry.expiresAt) entries.delete(key);
        }
        ```

        Useful when keys rarely repeat. Each sweep walks the map and adds
        a timer to the process. Use a fake scheduler to test cleanup.
    """, "cache.js", SWEEP_CACHE),
    exchange(LAZY, "Expired keys are deleted when read.\n\nNo timer or background scan.\nThe original sweep branch is unchanged.", """
        ## Evict expired entries on read

        On a hit, read the entry once and compare it with the current
        clock. If it is expired, delete it before loading a fresh value.

        ```js
        const entry = entries.get(key);
        if (entry && now() < entry.expiresAt) return entry.value;
        if (entry) entries.delete(key);

        const value = load(key);
        entries.set(key, { value, expiresAt: now() + ttl });
        ```

        ## What this changes

        A lookup only touches its own key. This avoids periodically
        scanning the entire map and works without a background timer.

        If the loader fails, the expired value stays evicted. The next
        request can retry without reading stale data.

        ## When keys go cold

        Entries that are never looked up again stay in memory. This is a
        good fit for a small, repeatedly read key set. For unbounded
        inputs, pair lazy expiry with a capacity limit.

        ## Check the boundary with a fake clock

        1. Load a key at t = 0 and verify the loader runs once.
        2. Read at t = 59,999 ms and verify the cached value is returned.
        3. Read at t = 60,000 ms and verify the loader runs again.
        4. Fail a refresh once, then verify the next lookup retries.

        The timer version is still available in the main branch. Both
        approaches use the same freshness rules.
    """, "cache.js", LAZY_CACHE),
    exchange(PARSE, "Updated parser.js to keep commas inside quotes.\n\nInput:  Ada,\"London, UK\",active\nFields: Ada | London, UK | active", """
        ## Split only outside quoted fields

        The scanner tracks whether it is inside a quoted field. A comma
        ends the field only when that flag is false.

        `Ada,"London, UK",active` now produces three fields. The next
        test should cover escaped quotes and empty cells.
    """, "parser.js", """\
export function splitRow(row) {
  const fields = [];
  let quoted = false;
  let field = "";
  for (const char of row) {
    if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) { fields.push(field); field = ""; }
    else field += char;
  }
  return [...fields, field];
}
"""),
])


def indexed_color(index, theme):
    palette = ANSI_DARK if theme == "dark" else ANSI_LIGHT
    if index == 8:
        return THEMES[theme][2]
    if index < 16:
        return palette[index % 8]
    if index >= 232:
        return "#%02x%02x%02x" % ((8 + (index - 232) * 10,) * 3)
    index -= 16
    cube = (0, 95, 135, 175, 215, 255)
    return "#%02x%02x%02x" % (cube[index // 36], cube[index // 6 % 6], cube[index % 6])


def cell_style(sgr, theme):
    fg, bg, _, _, _ = THEMES[theme]
    bold = dim = italic = underline = reverse = strike = False
    codes = iter(int(part.split(":")[0] or 0) for part in sgr.split(";"))
    for code in codes:
        if code in (38, 48, 58):
            mode = next(codes)
            color = (indexed_color(next(codes), theme) if mode == 5 else
                     "#%02x%02x%02x" % (next(codes), next(codes), next(codes)))
            if code == 38:
                fg = color
            if code == 48:
                bg = color
        elif 30 <= code <= 37 or 90 <= code <= 97:
            fg = indexed_color(code - (82 if code >= 90 else 30), theme)
        elif 40 <= code <= 47 or 100 <= code <= 107:
            bg = indexed_color(code - (92 if code >= 100 else 40), theme)
        elif code == 1:
            bold = True
        elif code == 2:
            dim = True
        elif code == 3:
            italic = True
        elif code == 4:
            underline = True
        elif code == 7:
            reverse = True
        elif code == 9:
            strike = True
    if reverse:
        fg, bg = bg, fg
    if dim:
        fg = "#%02x%02x%02x" % tuple(
            round(int(fg[i:i + 2], 16) * .75 + int(bg[i:i + 2], 16) * .25) for i in (1, 3, 5)
        )
    return fg, bg, bold, italic, underline, strike


@cache
def font_file(style, family="JetBrains Mono"):
    if shutil.which("fc-match"):
        return subprocess.check_output(["fc-match", "-f", "%{file}", f"{family}:style={style}"], text=True)
    for candidate in ("/System/Library/Fonts/Menlo.ttc", "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"):
        if Path(candidate).is_file():
            return candidate
    raise SystemExit("Install JetBrains Mono and fontconfig, or use a system with Menlo.")


def capture(screen, theme, heading=None, keys=None, *, cell_width=CELL_WIDTH, cell_height=CELL_HEIGHT,
            pad=PAD, font_size=16):
    baseline = round(font_size * 15 / 16)
    fg, bg, _, accent, line = THEMES[theme]
    header = 60 if heading else 0
    size = (screen.cols * cell_width + 2 * pad, screen.rows * cell_height + 2 * pad + header)
    result = Image.new("RGB", size, bg)
    draw = ImageDraw.Draw(result)
    fonts = {(bold, italic): ImageFont.truetype(font_file(style), font_size) for bold, italic, style in (
        (False, False, "Regular"), (True, False, "Bold"), (False, True, "Italic"), (True, True, "Bold Italic"),
    )}
    braille = ImageFont.truetype(font_file("Regular", "DejaVu Sans Mono:charset=280b"), font_size)
    if heading:
        draw.text((pad, 25), heading, font=fonts[True, False].font_variant(size=23), fill=fg)
        draw.text((size[0] - pad, 30), keys, font=fonts[False, False], fill=accent, anchor="ra")
        draw.line((pad, 66, size[0] - pad, 66), fill=line)
    styles = {}
    for y, row in enumerate(screen.cells):
        top = pad + header + y * cell_height
        for x, glyph in enumerate(row):
            sgr = screen.styles[y][x]
            if sgr not in styles:
                styles[sgr] = cell_style(sgr, theme)
            ink, paper, bold, italic, underline, strike = styles[sgr]
            left = pad + x * cell_width
            if paper != bg:
                draw.rectangle((left, top, left + cell_width - 1, top + cell_height - 1), fill=paper)
            if glyph != " ":
                font = braille if "\u2800" <= glyph <= "\u28ff" else fonts[bold, italic]
                draw.text((left, top + baseline), glyph, font=font, fill=ink, anchor="ls")
                if underline or strike:
                    height = top + round(font_size * (18 if underline else 10) / 16)
                    draw.line((left, height, left + cell_width - 1, height), fill=ink)
    return result


def record(folder, theme, output, still_only):
    helpers = runpy.run_path(str(ROOT / "test/pty.py"))
    command, rpc, terminal, until = (helpers[name] for name in ("command", "rpc", "terminal", "until"))
    has, click, make_repo, task_tip = (helpers[name] for name in ("has", "click", "make_repo", "task_tip"))
    alt_up, alt_left, alt_right = (helpers[name] for name in ("ALT_UP", "ALT_LEFT", "ALT_RIGHT"))
    state, bins = folder / "state", folder / "bin"
    bins.mkdir()
    for agent in ("codex", "claude", "agy"):
        shutil.copyfile(ROOT / "test/interactive-cli.cjs", bins / agent)
        (bins / agent).chmod(0o755)
    scenario = folder / "story.json"
    scenario.write_text(json.dumps(SCENARIO))
    env = dict(os.environ, PATH=f"{bins}:{os.environ['PATH']}", TERM="xterm-256color", SHELL="/bin/bash",
               SPLAY_STATE_DIR=str(state), SPLAY_SOCKET=str(folder / "demo.sock"), XDG_CONFIG_HOME=str(folder / "config"),
               CODEX_HOME=str(folder / "codex"), CLAUDE_CONFIG_DIR=str(folder / "claude"),
               ANTIGRAVITY_CLI_HOME=str(folder / "agy"), SPLAY_DEMO_SCENARIO=str(scenario), GIT_CONFIG_GLOBAL=os.devnull)
    env.pop("TMUX", None)
    repo = make_repo(env, folder, "examples")
    (repo / "cache.js").write_text(BASE_CACHE)
    command(env, "git", "-C", str(repo), "add", "cache.js")
    command(env, "git", "-C", str(repo), "commit", "-qm", "Add example cache")
    term = terminal(env, repo, "--task", CACHE, "--agent", "codex", track_colors=True,
                    colors=THEMES[theme][:2], cols=COLS, rows=ROWS)
    frames = []

    def submit(prompt, live, space=CACHE, branch=None):
        term.press(prompt.encode() + b"\r", has(live))
        return until(lambda: (turn := task_tip(env, repo, space, branch))["label"] == prompt and turn, timeout=10)

    def scene(title, keys, seconds):
        if not still_only:
            path = folder / f"frame-{len(frames):02}.png"
            capture(term.screen, theme, title, keys).save(path)
            frames.append((path, seconds))

    def history(turn, text):
        return lambda screen: f"[Z{turn['depth']}: {turn['label']}]" in screen and text in screen

    try:
        term.wait(has("Codex demo fixture"))
        submit(FIRST, "needs a freshness check")
        ttl = submit(TTL, "injectable clock")
        sweep = submit(SWEEP, "unref'd so Node can exit")
        term.press(click(term, "+", row=0), has("New Chat / Task"))
        term.press(click(term, "New Chat / Task"), has("next chat name"))
        term.press(CSV.encode() + b"\r", lambda text: f"● {CSV}" in text and "Ready" in text and "New Chat / Task" not in text)
        csv = submit(PARSE, "keep commas inside quotes", CSV)
        term.press(alt_up, history(csv, "Split only outside quoted fields"))
        term.press(b"\x1b1", has("unref'd so Node can exit"))
        scene("Splay", "Live coding session", 3)

        term.press(alt_up, history(sweep, "diff --git a/cache.js b/cache.js"))
        scene("Jump between turns", "Alt + ↑   Z", 4)
        term.press(alt_up, history(ttl, "Add a deadline to every entry"))
        scene("Review an earlier checkpoint", "Alt + ↑   Z", 4)

        term.press(b"b", lambda text: "Continue with Codex" in text and "Fork with context" in text and "New session" in text)
        scene("Fork from this checkpoint", "b   Fork", 5)
        term.press(click(term, "Name the worktree"), has("Worktree name"))
        term.press(BRANCH.encode() + b"\r", has("Continue with Codex"))
        term.press(click(term, "Continue with Codex"), has("Native conversation loaded"))
        fork = next(branch for branch in rpc(env, "snapshot", {"metadata": True})["branches"] if branch["name"] == BRANCH)
        assert fork["forkTurnId"] == fork["tipId"] == ttl["id"]
        assert fork["session"]["id"] != ttl["native"]["session"]["id"]
        assert Path(fork["path"], "cache.js").read_text() == TTL_CACHE
        archive = Path(fork["session"]["path"]).read_text()
        assert FIRST in archive and TTL in archive and SWEEP not in archive
        lazy = submit(LAZY, "No timer or background scan", branch=fork["id"])
        source = next(branch for branch in rpc(env, "snapshot", {"metadata": True})["branches"] if branch["id"] == sweep["branchId"])
        assert Path(source["path"], "cache.js").read_text() == SWEEP_CACHE
        assert Path(fork["path"], "cache.js").read_text() == LAZY_CACHE
        scene("Continue on another path", "Native fork · Codex fixture", 3)
        term.press(alt_up, history(lazy, "Evict expired entries on read"))
        term.press(alt_left, history(sweep, "Periodic cleanup"))
        scene("Move across alternatives", "Alt + ←   X", 4)
        term.press(alt_right, history(lazy, "What this changes"))
        term.press(b"d", lambda text: "d full" in text and "diff --git a/cache.js b/cache.js" in text)
        capture(term.screen, theme).save(output / ("splay-light.png" if theme == "light" else "splay.png"))
        term.press(b"d", history(lazy, "What this changes"))
        scene("The same turn depth on another branch", "Alt + →   X", 3)
        term.press(b"\x1b[6~", has("Check the boundary with a fake clock"))
        scene("Read further into this response", "PgDn   Y", 4)

        sidebar = helpers["SIDEBAR"]
        def viewport():
            return [row[sidebar:] for row in term.screen.cells[1:]]

        view = viewport()
        active_tab = term.screen.style_at(BRANCH)
        term.press(b"\x1b2", history(csv, "Split only outside quoted fields"))
        scene("Switch to another task", "Alt + 2   W", 4)
        term.press(b"\x1b1", lambda text: f"● {CACHE}" in text and viewport() == view)
        assert term.screen.style_at(BRANCH) == active_tab
        scene("Return exactly where you left off", "Alt + 1   W", 5)
        term.press(b"d", lambda text: "d full" in text and "diff --git a/cache.js b/cache.js" in text)
        scene("AI conversations are a space, not a stream.", "Splay", 4)
        term.recover()
    finally:
        term.close()
        if Path(env["SPLAY_SOCKET"]).exists():
            rpc(env, "shutdown")
            until(lambda: not Path(env["SPLAY_SOCKET"]).exists())
    return frames


def encode(folder, frames, output):
    manifest = folder / "frames.txt"
    manifest.write_text("".join(f"file '{path.name}'\nduration {seconds}\n" for path, seconds in frames) +
                        f"file '{frames[-1][0].name}'\n")
    def ffmpeg(*args):
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *map(str, args)], check=True)

    encoders = subprocess.check_output(["ffmpeg", "-hide_banner", "-encoders"], text=True)
    if "libx264 " in encoders:
        h264 = ("-c:v", "libx264", "-crf", 19)
    elif "libopenh264 " in encoders:
        h264 = ("-c:v", "libopenh264", "-b:v", "2M")
    else:
        raise SystemExit("FFmpeg needs a libx264 or libopenh264 encoder to produce the H.264 MP4.")
    inputs = ("-f", "concat", "-i", manifest)
    duration = sum(seconds for _, seconds in frames)
    ffmpeg(*inputs, "-vf", "fps=24", "-t", duration, *h264,
           "-pix_fmt", "yuv420p", "-movflags", "+faststart", output / "demo.mp4")
    palette = folder / "palette.png"
    ffmpeg(*inputs, "-vf", "palettegen", "-frames:v", 1, palette)
    ffmpeg(*inputs, "-i", palette, "-lavfi", "fps=8,paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
           "-t", duration, "-loop", 0, output / "demo.gif")


def social_preview(output):
    image = Image.new("RGB", (1280, 640), "#171b20")
    draw = ImageDraw.Draw(image)
    draw.text((48, 44), "Splay", font=ImageFont.truetype(font_file("Bold"), 44), fill="#e6e9ed")
    draw.text((49, 112), "AI conversations are a space, not a stream.",
              font=ImageFont.truetype(font_file("Regular"), 25), fill="#b9c9d6")
    screen = Image.open(output / "splay.png")
    screen = screen.crop((0, 0, screen.width, min(screen.height, 470)))
    screen.thumbnail((1138, 476), Image.Resampling.LANCZOS)
    x = (1280 - screen.width) // 2
    draw.rounded_rectangle((x - 1, 155, x + screen.width, 156 + screen.height), radius=6, outline="#526170")
    image.paste(screen, (x, 156))
    image.save(output / "social-preview.png", optimize=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DOCS)
    parser.add_argument("--theme", choices=THEMES, default="dark")
    parser.add_argument("--still-only", action="store_true", help="Capture the screenshot with no video encoding")
    parser.add_argument("--frames", type=Path, help="Keep the recorded scene frames for visual review")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="splay-demo-", dir="/tmp") as temp:
        folder = Path(temp)
        frames = record(folder, args.theme, args.output, args.still_only)
        if frames:
            if args.frames:
                args.frames.mkdir(parents=True, exist_ok=True)
                for path, _ in frames:
                    shutil.copyfile(path, args.frames / path.name)
            encode(folder, frames, args.output)
            if args.theme == "dark":
                social_preview(args.output)


if __name__ == "__main__":
    main()
