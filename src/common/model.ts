// Model work through Claude Code headless (`claude -p`), the way new_ai_setup starts its agents.
// Never the Claude API: API keys are removed from the child's env; the subscription token from the
// keychain (secret-tool service claude-code, account oauth-token) is passed to the child only.
import type { Env } from "./paths.ts";

export class ModelError extends Error {}

export interface ModelCall<T> {
  /** Sent on stdin, never in argv. */
  prompt: string;
  /** JSON Schema for --json-schema. */
  schema: object;
  /** Checks structured_output; throws on anything unexpected. Its message must hold no input text. */
  validate: (out: unknown) => T;
  model?: string;
}

export async function runModel<T>(call: ModelCall<T>, env: Env): Promise<T> {
  throw new Error("not implemented");
}
