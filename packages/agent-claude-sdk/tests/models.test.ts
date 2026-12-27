// The model list Claude's runtime reports: versioned names, and the previous
// versions the SDK stops listing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runtimeModelsOf } from "../src/index.ts";

const info = (value: string, resolvedModel: string, displayName: string) => ({
  value,
  resolvedModel,
  displayName,
  description: "",
  supportedEffortLevels: ["low", "high"] as ("low" | "high")[],
});
const names = (models: ReturnType<typeof runtimeModelsOf>) => models.map(({ id, name }) => [id, name]);

test("names carry the version, and previous versions stay listed", () => {
  // What the SDK reports with an API key or OAuth token.
  const models = runtimeModelsOf([
    info("default", "claude-sonnet-5-6", "Default (recommended)"),
    info("sonnet", "claude-sonnet-5-6", "Sonnet"),
    info("opus", "claude-opus-5-6", "Opus"),
    info("haiku", "claude-haiku-5-5", "Haiku"),
  ]);
  assert.deepEqual(names(models), [
    ["claude-sonnet-5-6", "Claude Sonnet 5.6"],
    ["claude-opus-5-6", "Claude Opus 5.6"],
    ["claude-haiku-5-5", "Claude Haiku 5.5"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claude-opus-5-5", "Claude Opus 5.5"],
  ]);
  assert.deepEqual(models.at(-1)?.thinking, { kind: "effort", levels: ["low", "high"] });
});

test("a previous version the SDK lists itself isn't repeated", () => {
  const models = runtimeModelsOf([
    info("opus", "claude-opus-5-6", "Opus 5.6"),
    info("claude-opus-5-5", "claude-opus-5-5", "Opus 5.5"),
  ]);
  assert.deepEqual(models.map((model) => model.id), ["claude-opus-5-6", "claude-opus-5-5"]);
});

test("ids with a date, one number or another shape", () => {
  assert.deepEqual(
    names(
      runtimeModelsOf([
        info("a", "claude-haiku-4-5-20251001", "Haiku"),
        info("b", "claude-opus-5", "Opus"),
        info("c", "claude-sonnet-4-20250514", "Sonnet"),
        info("d", "custom-model", "Custom"),
      ])
    ).map(([, name]) => name),
    ["Claude Haiku 4.5", "Claude Opus 5", "Claude Sonnet 4", "Custom"]
  );
});
