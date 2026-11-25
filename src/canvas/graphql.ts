// Canvas loads its data with GraphQL queries (POST /api/graphql). The reader lets such a request through
// only when it is a read: same origin, exact path, and every operation's text holds query definitions only.
// Anything it cannot read for sure is aborted: a mutation, a subscription, persisted queries with no text,
// a body it cannot parse, unknown body keys, a non-JSON body, or a URL query string on a POST (the server
// merges URL params into the request, so a mutation could ride there). Only operation names taken from the
// parsed document are logged, never query text, variables or page-supplied free text.

export type GraphqlDecision = { allow: true; ops: string[] } | { allow: false };

const DENY: GraphqlDecision = { allow: false };
const BODY_KEYS = new Set(["query", "operationName", "variables", "extensions"]);
const GET_KEYS = new Set(["query", "operationName", "variables"]);
const MAX_NAME = 64;

/** Decides whether a non-GET request (or a GET to /api/graphql) is a read-only Canvas GraphQL query. */
export function checkGraphqlRequest(
  canvasOrigin: string,
  method: string,
  url: string,
  body: string | null,
  contentType: string | undefined,
): GraphqlDecision {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return DENY;
  }
  if (u.origin !== canvasOrigin || u.pathname !== "/api/graphql") return DENY;
  let entries: unknown[];
  if (method === "GET") {
    const keys = [...u.searchParams.keys()];
    // One value per key, known keys only: Rack takes the last of repeated keys and turns query[] into arrays.
    if (keys.some((k) => !GET_KEYS.has(k)) || new Set(keys).size !== keys.length) return DENY;
    entries = [{ query: u.searchParams.get("query"), operationName: u.searchParams.get("operationName") ?? undefined }];
  } else if (method === "POST") {
    if (u.search !== "" || body === null) return DENY;
    if ((contentType ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return DENY;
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
    if (e === null || typeof e !== "object" || Array.isArray(e)) return DENY;
    const entry = e as Record<string, unknown>;
    if (Object.keys(entry).some((k) => !BODY_KEYS.has(k))) return DENY;
    const ext = entry.extensions;
    if (ext !== undefined && ext !== null && (typeof ext !== "object" || "persistedQuery" in ext)) return DENY;
    if (typeof entry.query !== "string") return DENY;
    const names = queryOnlyNames(entry.query);
    if (names === null) return DENY;
    // Log the operation the server runs: the one operationName picks when it names one of ours, else all.
    const picked = typeof entry.operationName === "string" && names.includes(entry.operationName) ? [entry.operationName] : names;
    ops.push(...picked.map((n) => n.slice(0, MAX_NAME)));
  }
  return { allow: true, ops };
}

type Tok = { t: "name" | "punct" | "other"; v: string };

/**
 * The operation names of a GraphQL document when every executable definition is a query
 * (`query ...` or the `{ ... }` shorthand) and there is at least one; fragments may sit beside them.
 * Null for a mutation, a subscription, any other definition, or text it cannot parse strictly.
 */
export function queryOnlyNames(text: string): string[] | null {
  const toks = tokenize(text);
  if (toks === null) return null;
  let i = 0;
  const peek = () => toks[i];
  const isP = (v: string) => peek()?.t === "punct" && peek().v === v;
  const name = (): string | null => (peek()?.t === "name" ? toks[i++].v : null);
  // A balanced group starting at the current open bracket; brackets must match by type.
  const group = (): boolean => {
    const close: Record<string, string> = { "{": "}", "(": ")", "[": "]" };
    const stack: string[] = [];
    do {
      const k = toks[i++];
      if (!k) return false;
      if (k.t === "punct" && close[k.v]) stack.push(close[k.v]);
      else if (k.t === "punct" && (k.v === "}" || k.v === ")" || k.v === "]")) {
        if (stack.pop() !== k.v) return false;
      }
    } while (stack.length > 0);
    return true;
  };
  const directives = (): boolean => {
    while (isP("@")) {
      i++;
      if (name() === null) return false;
      if (isP("(") && !group()) return false;
    }
    return true;
  };
  const names: string[] = [];
  while (i < toks.length) {
    if (isP("{")) {
      if (!group()) return null;
      names.push("anonymous");
      continue;
    }
    const kw = name();
    if (kw === "query") {
      const n = name();
      if (isP("(") && !group()) return null;
      if (!directives() || !isP("{") || !group()) return null;
      names.push(n ?? "anonymous");
    } else if (kw === "fragment") {
      if (name() === null || name() !== "on" || name() === null) return null;
      if (!directives() || !isP("{") || !group()) return null;
    } else {
      return null;
    }
  }
  return names.length > 0 ? names : null;
}

function tokenize(text: string): Tok[] | null {
  const toks: Tok[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "﻿") {
      i++;
    } else if (c === "#") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (c === '"') {
      if (text.startsWith('"""', i)) {
        let j = i + 3;
        for (; j < text.length; j++) {
          if (text.startsWith('\\"""', j)) j += 3;
          else if (text.startsWith('"""', j)) break;
        }
        if (j >= text.length) return null;
        i = j + 3;
      } else {
        i++;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\n" || text[i] === "\r") return null;
          i += text[i] === "\\" ? 2 : 1;
        }
        if (i >= text.length) return null;
        i++;
      }
      toks.push({ t: "other", v: "string" });
    } else if (/[_A-Za-z]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[_0-9A-Za-z]/.test(text[j])) j++;
      toks.push({ t: "name", v: text.slice(i, j) });
      i = j;
    } else if ("{}()[]@".includes(c)) {
      toks.push({ t: "punct", v: c });
      i++;
    } else {
      toks.push({ t: "other", v: c });
      i++;
    }
  }
  return toks;
}

/** True when a same-origin request's path looks like any GraphQL route, so it must pass checkGraphqlRequest. */
export function isGraphqlLike(canvasOrigin: string, url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.origin !== canvasOrigin) return false;
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    return true; // a path it cannot decode is gated, and the gate then denies it
  }
  // Rails also routes /api/graphql/, /api/graphql.json and encoded forms: gate any API path that mentions graphql.
  path = path.toLowerCase().replace(/\/{2,}/g, "/");
  return path.startsWith("/api/") && path.includes("graphql");
}
