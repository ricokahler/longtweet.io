// A small IAM policy evaluator for CDK assertion tests: it answers "may this
// role do this action on this resource?" from the synthesized template, so
// tests check effective grants instead of statement text. It covers what the
// stack uses: Allow/Deny, Action/NotAction, Resource/NotResource with
// wildcards, and StringLike/StringEquals conditions. An explicit Deny wins.

type Json = unknown;

export interface PolicyStatement {
  Effect: 'Allow' | 'Deny';
  Action?: string | string[];
  NotAction?: string | string[];
  Resource?: Json;
  NotResource?: Json;
  Principal?: Json;
  Condition?: Record<string, Record<string, string | string[]>>;
  Sid?: string;
}

/**
 * Turns CloudFormation intrinsics into plain strings so ARNs can be compared:
 * Ref X becomes {X}, Fn::GetAtt [X, Arn] becomes {X.Arn}, Fn::Join joins.
 */
export function resolve(value: Json): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const object = value as Record<string, Json>;
    if ('Ref' in object) return `{${String(object.Ref)}}`;
    if ('Fn::GetAtt' in object) {
      const [id, attribute] = object['Fn::GetAtt'] as [string, string];
      return `{${id}.${attribute}}`;
    }
    if ('Fn::Join' in object) {
      const [separator, parts] = object['Fn::Join'] as [string, Json[]];
      return parts.map(resolve).join(separator);
    }
    if ('Fn::Sub' in object) return String(object['Fn::Sub']);
  }
  return JSON.stringify(value);
}

function list(value: Json): Json[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** IAM wildcard match: * is any run of characters, ? is one character. */
export function wildcard(pattern: string, value: string): boolean {
  const regex = new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
    'i',
  );
  return regex.test(value);
}

export interface Request {
  action: string;
  resource: string;
  context?: Record<string, string>;
}

function conditionsHold(statement: PolicyStatement, request: Request): boolean {
  for (const [operator, entries] of Object.entries(statement.Condition ?? {})) {
    for (const [key, expected] of Object.entries(entries)) {
      const actual = request.context?.[key];
      const patterns = list(expected).map(String);
      if (operator === 'StringLike' || operator === 'ForAllValues:StringLike') {
        if (actual === undefined || !patterns.some((p) => wildcard(p, actual))) return false;
      } else if (operator === 'StringEquals') {
        if (actual === undefined || !patterns.includes(actual)) return false;
      } else if (operator === 'Bool') {
        if (actual === undefined || !patterns.includes(actual)) return false;
      } else {
        throw new Error(`iam-eval does not support the condition operator ${operator}`);
      }
    }
  }
  return true;
}

function matches(statement: PolicyStatement, request: Request): boolean {
  const actions = list(statement.Action).map(String);
  const notActions = list(statement.NotAction).map(String);
  const actionOk = statement.Action
    ? actions.some((a) => wildcard(a, request.action))
    : !notActions.some((a) => wildcard(a, request.action));
  if (!actionOk) return false;
  const resources = list(statement.Resource).map(resolve);
  const notResources = list(statement.NotResource).map(resolve);
  const resourceOk = statement.Resource
    ? resources.some((r) => wildcard(r, request.resource))
    : !notResources.some((r) => wildcard(r, request.resource));
  return resourceOk && conditionsHold(statement, request);
}

export function isAllowed(statements: PolicyStatement[], request: Request): boolean {
  if (statements.some((s) => s.Effect === 'Deny' && matches(s, request))) return false;
  return statements.some((s) => s.Effect === 'Allow' && matches(s, request));
}
