"""Caption and export one continuous, full-viewport Splay take."""
from functools import cache
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile

from PIL import Image, ImageChops, ImageColor, ImageDraw, ImageFont, ImageStat

from demo import THEMES, capture, cell_style, font_file

SIZE = (1280, 704)
COLS, ROWS, FPS = 84, 22, 20
CELL_W, CELL_H, FONT = 15, 26, 24
TERMINAL = (10, 72, 10 + COLS * CELL_W, 72 + ROWS * CELL_H)
CAPTION_TOP = 650
PAPER, INK, AMBER, RULE = "#111719", "#edf0ed", "#ffc776", "#3c484b"
POSITIONING = "More degrees of freedom for agent conversations."
CUES = {
    "compare": ("X", "Compare branches on the same map."),
    "same": ("X", "Same path. {before} → {after} cells visited."),
    "past": ("Z", "Jump back to the implementation."),
    "patch": ("Y", "Scroll from the reply into the diff."),
    "away": ("W", "Check the running suite in another repo."),
    "return": ("W", "Pick up the diff at the same line."),
    "result": ("Z", "Back to the benchmark result."),
}


@cache
def font(family, style, size):
    return ImageFont.truetype(font_file(style, family), size)


def lettering(draw, position, string, size, color, *, mono=False, bold=False, anchor="ls"):
    face = font("JetBrains Mono" if mono else "Nimbus Sans", "Bold" if bold else "Regular", size)
    draw.text(position, string, font=face, fill=color, anchor=anchor)


@cache
def half_colors(style):
    fg, bg, *_ = cell_style(style, "dark")
    return ImageColor.getrgb(fg), ImageColor.getrgb(bg)


def raster(screen):
    """Draw the terminal's half blocks at their exact cell boundaries."""
    image = capture(screen, "dark", pad=0, cell_width=CELL_W, cell_height=CELL_H, font_size=FONT)
    draw = ImageDraw.Draw(image)
    for r, (chars, styles) in enumerate(zip(screen.cells, screen.styles)):
        for c, (glyph, style) in enumerate(zip(chars, styles)):
            if glyph != "▀":
                continue
            upper, lower = half_colors(style)
            x, y = c * CELL_W, r * CELL_H
            draw.rectangle((x, y, x + CELL_W - 1, y + CELL_H // 2 - 1), fill=upper)
            draw.rectangle((x, y + CELL_H // 2, x + CELL_W - 1, y + CELL_H - 1), fill=lower)
    return image


@cache
def backdrop(axis, sentence):
    image = Image.new("RGB", SIZE, THEMES["dark"][1])
    d = ImageDraw.Draw(image)
    d.rectangle((0, 0, SIZE[0] - 1, 63), fill=PAPER)
    d.rectangle((0, CAPTION_TOP, SIZE[0] - 1, SIZE[1] - 1), fill=PAPER)
    d.line((0, 63, SIZE[0], 63), fill=RULE)
    d.line((0, CAPTION_TOP, SIZE[0], CAPTION_TOP), fill=RULE)
    lettering(d, (27, 46), "splay", 34, AMBER, mono=True, bold=True)
    d.line((151, 23, 151, 47), fill=RULE, width=2)
    lettering(d, (177, 46), POSITIONING, 40, INK, bold=True)
    assert 177 + font("Nimbus Sans", "Bold", 40).getlength(POSITIONING) < SIZE[0] - 24
    lettering(d, (28, 687), axis, 35, AMBER, mono=True, bold=True)
    lettering(d, (74, 687), sentence, 34, INK, bold=True)
    lettering(d, (1253, 687), "Scripted agent replies", 19, "#a9b5b4", anchor="rs")
    return image


def cues(data):
    route = data["route"]
    first = {name: next(p["frame"] for p in route if p["place"] == name)
             for name in ("astar", "policy", "patch-1", "maps")}
    sequence = [(0, "compare"), (first["astar"], "same"), (first["policy"], "past"), (first["patch-1"], "patch"),
                (first["maps"], "away"), (route[-3]["frame"], "return"), (route[-2]["frame"], "result"),
                (route[-1]["frame"], "compare")]
    profiles = data["profiles"]
    before, after = profiles["Dijkstra"]["visited"], profiles["A*"]["visited"]
    captions = []
    for frame, name in sequence:
        axis, sentence = CUES[name]
        captions.append((frame, axis, sentence.format(before=before, after=after)))
    return captions


def cover(first):
    """Keep the original terminal and use the caption strip to name all four axes."""
    image = first.copy()
    d = ImageDraw.Draw(image)
    d.rectangle((0, CAPTION_TOP + 1, SIZE[0] - 1, SIZE[1] - 1), fill=PAPER)
    x = 28
    for axis, label in (("Y", "Reply"), ("Z", "History"), ("X", "Branches"), ("W", "Projects")):
        lettering(d, (x, 686), axis, 33, AMBER, mono=True, bold=True)
        lettering(d, (x + 39, 686), label, 33, INK, bold=True)
        x += 87 + int(font("Nimbus Sans", "Bold", 33).getlength(label))
    lettering(d, (1253, 686), "Scripted agent replies", 19, "#a9b5b4", anchor="rs")
    canvas = Image.new("RGB", (1280, 640), PAPER)
    height = canvas.height
    width = round(SIZE[0] * height / SIZE[1])
    canvas.paste(image.resize((width, height), Image.Resampling.LANCZOS), ((canvas.width - width) // 2, 0))
    return canvas


def encode(folder, count, gif, video):
    inputs = ["-framerate", str(FPS), "-i", str(folder / "frame-%04d.png")]

    def ffmpeg(*args):
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *inputs, *map(str, args)], check=True)

    palette = folder / "palette.png"
    ffmpeg("-vf", "palettegen", "-frames:v", 1, palette)
    ffmpeg("-i", palette, "-lavfi", "paletteuse=dither=none:diff_mode=rectangle", "-loop", 0,
           "-final_delay", 100 // FPS, gif)
    encoders = subprocess.check_output(["ffmpeg", "-hide_banner", "-encoders"], text=True)
    h264 = ("libx264", "-crf", "16") if "libx264 " in encoders else ("libopenh264", "-b:v", "5M")
    ffmpeg("-vf", "fps=30", "-t", f"{count / FPS:.2f}", "-c:v", *h264, "-pix_fmt", "yuv420p",
           "-movflags", "+faststart", "-an", video)


def verify(folder, count, gif, video):
    assert gif.stat().st_size <= 8 * 1024**2
    with Image.open(gif) as animation:
        assert animation.size == SIZE and animation.info["loop"] == 0 and animation.n_frames == count
        for i in range(count):
            animation.seek(i)
            assert animation.info["duration"] == 1000 // FPS
            with Image.open(folder / f"frame-{i:04}.png") as source:
                error = ImageChops.difference(source, animation.convert("RGB"))
                assert max(ImageStat.Stat(error).mean) < 2, f"GIF frame {i} differs from its capture"
    report = subprocess.check_output(["ffprobe", "-v", "error", "-count_frames", "-show_streams",
                                      "-of", "json", str(video)], text=True)
    stream, = json.loads(report)["streams"]
    assert stream["codec_name"] == "h264" and stream["pix_fmt"] == "yuv420p"
    assert (stream["width"], stream["height"]) == SIZE and stream["r_frame_rate"] == "30/1"
    assert count % 2 == 0 and int(stream["nb_read_frames"]) == count * 3 // 2
    assert abs(float(stream["duration"]) - count / FPS) < 0.001
    data = video.read_bytes()
    assert 0 < data.index(b"moov") < data.index(b"mdat")


def export(takes, folder, output):
    data = json.loads((takes / "capture.json").read_text())
    frames = json.loads((takes / "sequence.json").read_text())
    count = data["frames"]
    assert count == len(frames) and data["fps"] == FPS
    captions = cues(data)
    next_cue = iter(captions)
    current, upcoming = next(next_cue), next(next_cue)
    for i, name in enumerate(frames):
        if upcoming and i == upcoming[0]:
            current, upcoming = upcoming, next(next_cue, None)
        image = backdrop(*current[1:]).copy()
        with Image.open(takes / "screens" / name) as screen:
            assert screen.size == (COLS * CELL_W, ROWS * CELL_H)
            image.paste(screen, TERMINAL[:2])
        image.save(folder / f"frame-{i:04}.png", compress_level=1)

    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".routes-", dir=output) as temp:
        stage = Path(temp)
        gif, video = stage / "splay-workflow.gif", stage / "splay-workflow.mp4"
        encode(folder, count, gif, video)
        verify(folder, count, gif, video)
        poster = stage / "splay-workflow-preview.png"
        visits = [leg["frame"] for leg in data["route"] if leg["place"] == data["patch"]]
        assert len(visits) == 2
        with Image.open(gif) as animation:
            first = animation.convert("RGB")
            cover(first).save(poster, optimize=True)
            animation.seek(count - 1)
            assert not ImageChops.difference(first, animation.convert("RGB")).getbbox(), "The loop does not return to its opening"
            animation.seek(visits[0])
            before = animation.convert("RGB").crop(TERMINAL)
            animation.seek(visits[1])
            returned = animation.convert("RGB").crop(TERMINAL)
            assert not ImageChops.difference(before, returned).getbbox(), "The return to the diff differs"
        data.update(width=SIZE[0], height=SIZE[1], seconds=count / FPS, terminalBounds=list(TERMINAL),
                    diffVisits=visits, restoredTerminalSha256=hashlib.sha256(before.tobytes()).hexdigest(),
                    captions=[dict(frame=i, axis=axis, text=sentence) for i, axis, sentence in captions])
        data["exports"] = {p.name: dict(bytes=p.stat().st_size, sha256=hashlib.sha256(p.read_bytes()).hexdigest())
                           for p in (gif, video, poster)}
        report = stage / "splay-workflow-evidence.json"
        report.write_text(json.dumps(data, indent=2) + "\n")
        for p in (gif, video, poster, report):
            p.replace(output / p.name)
    print(f"Verified the {count / FPS:.1f}-second Splay recording in {output}")
