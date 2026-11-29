// Structured JSON logs: one object per line on stdout, which CloudWatch Logs
// Insights and metric filters parse directly. Never log personal data:
// no IP addresses, user ids, handles, tokens, passwords or post contents.

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogFields {
  [field: string]: string | number | boolean | undefined;
}

/**
 * Numbers to publish as CloudWatch metrics with a log line, using the
 * embedded metric format: CloudWatch reads them out of the log, so no API
 * call or extra permission is needed. Each also appears as a plain field.
 */
export interface LogMetrics {
  namespace: string;
  values: Record<string, { value: number; unit: 'Count' | 'Seconds' | 'Milliseconds' }>;
}

export interface Logger {
  log(level: LogLevel, msg: string, fields?: LogFields, metrics?: LogMetrics): void;
}

export function createJsonLogger(
  base: LogFields = {},
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  now: () => Date = () => new Date(),
): Logger {
  return {
    log(level, msg, fields, metrics) {
      const time = now();
      const line: Record<string, unknown> = { level, msg, ...base, ...fields };
      if (metrics) {
        for (const [name, metric] of Object.entries(metrics.values)) line[name] = metric.value;
        line._aws = {
          Timestamp: time.getTime(),
          CloudWatchMetrics: [
            {
              Namespace: metrics.namespace,
              Dimensions: [[]],
              Metrics: Object.entries(metrics.values).map(([Name, metric]) => ({
                Name,
                Unit: metric.unit,
              })),
            },
          ],
        };
      }
      line.time = time.toISOString();
      write(JSON.stringify(line));
    },
  };
}

export const silentLogger: Logger = { log: () => undefined };
