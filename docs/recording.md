# Record the Splay demo

Build Splay and run the recorder with Python 3, Pillow, Git, and FFmpeg with libx264 or libopenh264. JetBrains Mono and fontconfig are used when available.

```sh
npm ci
python3 docs/demo.py
python3 docs/demo.py --theme light --still-only
```

The recorder opens Splay in a real PTY. It sends keyboard and mouse input, captures its emitted terminal cells and colors, then encodes the recording with FFmpeg. The scripted agent fixture supplies the same answers on each run. Splay creates the checkpoints and worktrees, forks the fixture's native conversation, and restores the branch, turn, and viewport on return to a space. The recorder verifies the historical code and conversation boundary before exporting. It uses disposable Git repositories and a private daemon socket. The dark and light backgrounds come from the capture terminal. The captures use no desktop compositor.

Use `--frames DIRECTORY` to retain the scene frames for review. Set `SPLAY_TEST_CLI` to a different built `dist/splay.js` to compare a previous build. The before screenshot used `cc83766` with the same scripted session.

| File | Use |
| --- | --- |
| [demo.gif](demo.gif) | Inline README recording |
| [demo.mp4](demo.mp4) | H.264 recording for sharing |
| [splay.png](splay.png) | Dark terminal screenshot |
| [splay-light.png](splay-light.png) | Light terminal screenshot |
| [splay-before.png](splay-before.png) | Previous theme |
| [social-preview.png](social-preview.png) | GitHub social preview |
