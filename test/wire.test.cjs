const { deepEqual, match } = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { once } = require("node:events");
const test = require("node:test");
const { listenFrames } = require("../dist/wire");

test("decodes split multibyte frames and adjacent messages in order", () => {
  const frames = [];
  const stream = new PassThrough();
  listenFrames(stream, message => frames.push(message));
  const wire = Buffer.from('{"name":"界"}\n1\n"tail"\n');
  stream.write(wire.subarray(0, 10));
  stream.write(wire.subarray(10, 17));
  stream.end(wire.subarray(17));
  deepEqual(frames, [{ name: "界" }, 1, "tail"]);
});

test("enforces the frame limit across chunks", async () => {
  const stream = new PassThrough();
  listenFrames(stream, () => { throw new Error("Unexpected message"); });
  const failure = once(stream, "error");
  stream.write(" ".repeat(8 * 1024 * 1024));
  stream.write("x\n");
  const [error] = await failure;
  match(error.message, /Message too large/);
});
