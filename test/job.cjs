const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

async function main() {
  const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  process.stdout.write(`parent=${process.pid} child=${grandchild.pid}\n`);
  const lines = Number(process.argv[2]);
  const interval = Number(process.argv[3]);
  for (let index = 1; index <= lines; index++) {
    if (!process.stdout.write(`live fixture line ${index}\n`)) await once(process.stdout, "drain");
    if (index % 64 === 0) await delay(interval);
  }
  process.stdout.write("fixture finished writing\n");
  setInterval(() => {}, 1000);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
