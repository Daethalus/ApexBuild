// Whether a container reaches the worker's relay: asks it for the word that only
// this relay knows. `node probe.mjs <word>`
import http from "node:http";

const word = process.argv[2];
const socketPath = `${process.env.APEX_TEST_ROOT ?? ""}/run/apex/relay.sock`;
const deadline = Date.now() + 10_000;

function ask() {
  return new Promise((resolve, reject) => {
    const request = http.get({ socketPath, path: "/apex-relay", timeout: 3_000 }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
      response.on("end", () => (text === word ? resolve() : reject(new Error("something else answered"))));
    });
    request.on("timeout", () => request.destroy(new Error("no answer")));
    request.on("error", reject);
  });
}

for (;;) {
  try {
    await ask();
    process.exit(0);
  } catch (error) {
    // Permission problems don't go away; a helper that is just starting does.
    if (Date.now() > deadline || error.code === "EACCES") {
      console.error(error.message);
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
