// Makes the scripted agent say when it wrote a piece of text: `@now` in a
// `reply` step becomes the time at which the step is played.
const parse = JSON.parse;

JSON.parse = ((text: string, reviver?: Parameters<typeof parse>[1]) => {
  const value: unknown = parse(text, reviver);
  if (Array.isArray(value)) {
    for (const step of value) {
      if (typeof step?.reply !== "string" || !step.reply.includes("@now")) continue;
      const { reply } = step;
      Object.defineProperty(step, "reply", { get: () => reply.replace("@now", `@${Date.now()}`) });
    }
  }
  return value;
}) as typeof parse;

// A runner outlives its worker on purpose. Here it must not: 40 of them left
// over from a test that failed take several GB from the next one.
const worker = process.ppid;
setInterval(() => {
  if (process.ppid !== worker) process.exit(1);
}, 1_000).unref();
