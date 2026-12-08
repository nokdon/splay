import { writeSync } from "node:fs";
import { ReadStream } from "node:tty";

async function guardTTY(): Promise<void> {
  const parent = Number(process.argv[2]);
  if (process.ppid !== parent) return;
  const terminal = new ReadStream(3);
  let disconnected!: () => void;
  const done = new Promise<void>(resolve => { disconnected = resolve; });
  process.stdin.once("end", disconnected);
  process.stdin.once("close", disconnected);
  process.stdin.once("error", disconnected);
  const watch = setInterval(() => {
    try { process.kill(parent, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") disconnected();
    }
  }, 100).unref();

  try {
    // The guard owns the original termios state, including platform-specific fields.
    terminal.setRawMode(true);
    writeSync(4, "1");
    process.stdin.resume();
    await done;
  } finally {
    clearInterval(watch);
    process.stdin.destroy();
    if (terminal.isRaw) {
      terminal.setRawMode(false);
      writeSync(1, process.argv[3]);
    }
    terminal.destroy();
  }
}

void guardTTY().catch(error => {
  process.stderr.write(`splay terminal guard: ${error.message}\n`);
  process.exitCode = 1;
});
