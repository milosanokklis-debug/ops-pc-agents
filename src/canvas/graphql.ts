// Canvas loads its data with GraphQL queries (POST /api/graphql). The reader lets such a request through
// only when it is a read: same origin, exact path, and every operation's text holds query definitions only.
// Anything it cannot read for sure (a mutation, a subscription, persisted queries with no text, a body it
// cannot parse) is aborted. Only operation names are ever logged, never query text or variables.

export type GraphqlDecision = { allow: true; ops: string[] } | { allow: false };

const DENY: GraphqlDecision = { allow: false };
const NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;

/** Decides whether a non-GET request (or a GET to /api/graphql) is a read-only Canvas GraphQL query. */
export function checkGraphqlRequest(canvasOrigin: string, method: string, url: string, body: string | null): GraphqlDecision {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return DENY;
  }
  if (u.origin !== canvasOrigin || u.pathname !== "/api/graphql") return DENY;
  let entries: unknown[];
  if (method === "GET" || method === "HEAD") {
    entries = [{ query: u.searchParams.get("query"), operationName: u.searchParams.get("operationName") }];
  } else if (method === "POST") {
    if (body === null) return DENY;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return DENY;
    }
    entries = Array.isArray(parsed) ? parsed : [parsed];
  } else {
    return DENY;
  }
  if (entries.length === 0) return DENY;
  const ops: string[] = [];
  for (const e of entries) {
    if (e === null || typeof e !== "object") return DENY;
    const { query, operationName } = e as { query?: unknown; operationName?: unknown };
    if (typeof query !== "string") return DENY;
    const names = queryOnlyNames(query);
    if (names === null) return DENY;
    ops.push(typeof operationName === "string" && NAME.test(operationName) ? operationName : names.join("+"));
  }
  return { allow: true, ops };
}

/**
 * The operation names of a GraphQL document when every executable definition is a query
 * (`query ...` or the `{ ... }` shorthand) and there is at least one; fragments may sit beside them.
 * Null for a mutation, a subscription, any other definition, or text it cannot tokenize.
 */
export function queryOnlyNames(text: string): string[] | null {
  const names: string[] = [];
  let depth = 0;
  let expectDefinition = true; // at depth 0, the next token starts a definition
  let wantName = false; // just read `query`: an optional name may follow
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "﻿") {
      i++;
    } else if (c === "#") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (c === '"') {
      if (text.startsWith('"""', i)) {
        const end = blockStringEnd(text, i + 3);
        if (end < 0) return null;
        i = end;
      } else {
        i++;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\n" || text[i] === "\r") return null;
          i += text[i] === "\\" ? 2 : 1;
        }
        if (i >= text.length) return null;
        i++;
      }
      wantName = false;
    } else if (c === "{" || c === "(" || c === "[") {
      if (depth === 0 && expectDefinition) {
        if (c !== "{") return null;
        names.push("anonymous"); // shorthand query
        expectDefinition = false;
      }
      if (depth === 0 && wantName) {
        names.push("anonymous");
        wantName = false;
      }
      depth++;
      i++;
    } else if (c === "}" || c === ")" || c === "]") {
      if (depth === 0) return null;
      depth--;
      if (depth === 0 && c === "}") expectDefinition = true;
      i++;
    } else if (/[_A-Za-z]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[_0-9A-Za-z]/.test(text[j])) j++;
      const word = text.slice(i, j);
      if (depth === 0) {
        if (expectDefinition) {
          if (word === "query") wantName = true;
          else if (word !== "fragment") return null;
          expectDefinition = false;
        } else if (wantName) {
          names.push(word);
          wantName = false;
        }
      }
      i = j;
    } else {
      if (depth === 0 && wantName) {
        names.push("anonymous"); // `query @dir` or `query ($v: ...)` with no name
        wantName = false;
      }
      i++;
    }
  }
  if (depth !== 0 || !expectDefinition || names.length === 0) return null;
  return names;
}

function blockStringEnd(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text.startsWith('\\"""', i)) i += 3;
    else if (text.startsWith('"""', i)) return i + 3;
  }
  return -1;
}
