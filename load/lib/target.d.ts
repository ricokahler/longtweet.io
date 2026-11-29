/** Types for target.js, which stays plain JavaScript so k6 can run it. */
export declare const BLOCKED_HOSTS: readonly string[];
export declare function parseTarget(raw: string | undefined): { origin: string; host: string };
export declare function isBlocked(host: string): boolean;
export declare function positiveNumber(
  value: string | undefined,
  fallback: number,
  name: string,
): number;
