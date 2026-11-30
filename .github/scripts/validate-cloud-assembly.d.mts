/** Types for validate-cloud-assembly.mjs, which stays plain JavaScript so the deploy job runs it with node alone. */
export declare const EXPECTED_SCHEMA_VERSIONS: string[];
export declare function insideAssembly(root: string, relative: unknown): string | null;
export declare function validateCloudAssembly(
  dir: string,
  options: { stage: string; qualifier?: string; region?: string; account?: string },
): string[];
