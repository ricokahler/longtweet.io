// Structured JSON logs: one object per line on stdout, which CloudWatch Logs
// Insights and metric filters parse directly. Never log personal data:
// no IP addresses, user ids, handles, tokens, passwords or post contents.

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogFields {
  [field: string]: string | number | boolean | undefined;
}

export interface Logger {
  log(level: LogLevel, msg: string, fields?: LogFields): void;
}

export function createJsonLogger(
  base: LogFields = {},
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  now: () => Date = () => new Date(),
): Logger {
  return {
    log(level, msg, fields) {
      write(JSON.stringify({ level, msg, ...base, ...fields, time: now().toISOString() }));
    },
  };
}

export const silentLogger: Logger = { log: () => undefined };
