import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * Single login surface.
 *
 * Authentication is handled by the client-side AuthGate at `/`, which can carry
 * the session handle in cookie-blocked contexts. This route previously hosted a
 * second, divergent login form that used a full-page navigation and therefore
 * discarded that handle — it is removed so there is exactly one way in and one
 * way out of the application.
 */
export default function LoginPage() {
  redirect("/");
}
