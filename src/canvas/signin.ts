// Is this a sign-in page? Redirected off the Canvas host, a /login path, or a login form on the page.
export class SignInError extends Error {}

export function isSignInPage(pageUrl: string, canvasUrl: string, hasSignInForm: boolean): boolean {
  if (hasSignInForm) return true;
  let u: URL;
  try {
    u = new URL(pageUrl);
  } catch {
    return true;
  }
  if (u.origin !== new URL(canvasUrl).origin) return true;
  return u.pathname === "/login" || u.pathname.startsWith("/login/");
}
