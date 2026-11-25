// Is this a sign-in page? Redirected off the Canvas host, a /login path, or a login form on the page.
export class SignInError extends Error {}

export function isSignInPage(pageUrl: string, canvasUrl: string, hasSignInForm: boolean): boolean {
  throw new Error("not implemented");
}
