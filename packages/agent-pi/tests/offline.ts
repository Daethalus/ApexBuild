// Agent tests run on Pi's built-in model catalog: no request to pi.dev, so a
// newer catalog published there can't change their answers
// (`src/model-runtime.ts`; tests/catalog*.test.ts cover the fetch).
// Every test also runs without the machine's model credentials and sign-ins.
import "../../../scripts/test-env.ts";

process.env.PI_OFFLINE = "1";
