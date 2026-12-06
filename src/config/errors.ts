/**
 * Raised when configuration is missing or invalid. The message names each
 * variable and the rule it broke, never the value.
 */
export class ConfigError extends Error {
  override name = "ConfigError";
  constructor(readonly problems: string[]) {
    super(`Invalid configuration, refusing to start:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}
