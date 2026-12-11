import { getAuthSession } from "@/lib/session";
import { AuthGate } from "@/components/terminal/AuthGate";
import { instrumentMasterStatus } from "@/lib/upstox/instruments";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  // Server-side probe only decides the initial paint. The authoritative check
  // runs on the client (AuthGate) because a full-page navigation would discard
  // the session handle in cookie-blocked iframe contexts.
  const session = await getAuthSession();
  return <AuthGate initialAuthenticated={Boolean(session)} />;
}
