import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Privacy Policy — Listing Writer",
  description: "How Listing Writer handles your data.",
};

export default function PrivacyPage() {
  return (
    <main className="wrap">
      <article className="panel" style={{ lineHeight: 1.7 }}>
        <h1 style={{ fontFamily: "var(--font-display)" }}>Privacy Policy</h1>
        <p style={{ color: "var(--color-ink-soft)" }}>
          Listing Writer is a personal tool, run on its owner&apos;s own server,
          for creating eBay listings from item photos. Only the owner can sign
          in. This policy explains what it keeps and where it goes.
        </p>

        <h2 className="section-label">What is stored</h2>
        <ul>
          <li>
            <strong>Photos you upload</strong>, with smaller copies made for
            previews, writing and posting, on the server&apos;s disk. A photo
            you remove disappears from the app at once, and its files are
            deleted after the retention period (365 days unless configured
            otherwise).
          </li>
          <li>
            <strong>Items and listings</strong> (titles, descriptions, prices,
            notes, and the eBay listing IDs of posted items) in the
            server&apos;s database.
          </li>
          <li>
            <strong>Your eBay connection.</strong> If you connect eBay, an
            encrypted token is stored in the database so the app can post
            listings on your behalf. The app never sees your eBay password.
          </li>
          <li>
            No data about other eBay users (buyers or other accounts) is
            stored.
          </li>
        </ul>

        <h2 className="section-label">What is shared</h2>
        <ul>
          <li>
            Photos and listing text are sent to <strong>OpenAI</strong> to sort
            photos and write listings, and, when you choose to post, to{" "}
            <strong>eBay</strong> to create the listing.
          </li>
          <li>
            When you check sold prices, search words built from the listing
            (brand, item type, model and similar) are sent to{" "}
            <strong>SoldComps</strong>, which looks up matching eBay sales.
          </li>
          <li>Nothing is sold or shared with anyone else.</li>
        </ul>

        <h2 className="section-label">Your control</h2>
        <ul>
          <li>
            Disconnecting eBay in the app deletes the stored token.
          </li>
          <li>
            Deleting an item or removing a photo hides it immediately; the
            owner can remove any data directly from the server.
          </li>
        </ul>

        <h2 className="section-label">Contact</h2>
        <p>
          Questions about this policy can be directed to the owner who
          operates this tool.
        </p>
      </article>
    </main>
  );
}
