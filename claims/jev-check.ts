/**
 * Checks Jev credentials with one tiny request (two noul questions, ~100 tokens).
 *
 *   bun run dream:jev-check                       # needs TYPESAFE_API_KEY
 *   bun run dream:jev-check -- --model jev-latest # try another model id
 *
 * Prints the model, both scores and token usage, or the API error.
 * Expect a high score for the fact and a low one for the greeting.
 */
import { parseArgs } from "node:util";
import { DEFAULT_DREAMING_CONFIG } from "@whimsync/core";
import { createJevClient } from "@whimsync/worker/services/jevClient";

const { values } = parseArgs({
  options: {
    model: {
      type: "string",
      default: process.env.JEV_MODEL || DEFAULT_DREAMING_CONFIG.filter.jevModel,
    },
  },
});

const question = "Does this chunk contain durable information worth remembering?";
try {
  const res = await createJevClient()({
    model: values.model,
    state: { fact: "I'm allergic to peanuts.", greeting: "Hey, good morning!" },
    questions: {
      fact: { type: "noul", instructions: `${question} Judge only the 'fact' text.` },
      greeting: { type: "noul", instructions: `${question} Judge only the 'greeting' text.` },
    },
    timeoutMs: 15_000,
  });
  console.log(`OK  model=${res.model}`);
  console.log(
    `    fact=${res.answers.fact?.toFixed(2)} greeting=${res.answers.greeting?.toFixed(2)}`,
  );
  console.log(`    tokens in=${res.inputTokens} out=${res.outputTokens}`);
} catch (err) {
  console.error(`FAILED model=${values.model}`);
  console.error(`    ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
