// Canvas loads its data with GraphQL queries (POST /api/graphql). The reader lets such a request through
// only when it is a read: same origin, exact path, and every operation's text holds query definitions only.

export type GraphqlDecision = { allow: true; ops: string[] } | { allow: false };

/** Decides whether a non-GET request (or a GET to /api/graphql) is a read-only Canvas GraphQL query. */
export function checkGraphqlRequest(_canvasOrigin: string, _method: string, _url: string, _body: string | null): GraphqlDecision {
  return { allow: false };
}
