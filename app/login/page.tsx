import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { accessCodeDisabled, safeNext } from "@/lib/access";

export const metadata: Metadata = { title: "Sign in — Listing Writer" };

// Plain form post: works before any script loads, and the code never touches
// client-side JavaScript or storage.
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; error?: string }>;
}) {
  const { next, error } = await searchParams;
  // ACCESS_CODE_DISABLED: there is nothing to sign in to.
  if (accessCodeDisabled()) redirect(safeNext(next));
  return (
    <main className="wrap">
      <form method="post" action="/api/access" className="panel" style={{ maxWidth: "24rem", margin: "4rem auto" }}>
        <h1 style={{ fontFamily: "var(--font-display)", marginTop: 0 }}>Listing Writer</h1>
        <input type="hidden" name="next" value={safeNext(next)} />
        <div className="field">
          <label htmlFor="code">Access code</label>
          <input id="code" name="code" type="password" autoComplete="current-password" required autoFocus />
        </div>
        {error === "wrong" && <p role="alert">That code didn&apos;t match. Try again.</p>}
        {error === "busy" && <p role="alert">Too many tries. Wait a minute and try again.</p>}
        <button type="submit" className="btn btn-primary" style={{ marginTop: "1rem", width: "100%" }}>
          Sign in
        </button>
      </form>
    </main>
  );
}
