"use client";

import { DefaultPolicyCheck } from "@/app/DefaultPolicyCheck";
import { EbayConnect } from "@/app/EbayConnect";
import { ModelSelector } from "@/app/ModelSelector";
import { UsagePanel } from "../UsageCard";

export default function SettingsPage() {
  return (
    <div className="page">
      <header className="page-head">
        <h1>Settings</h1>
      </header>
      <section className="settings-section" aria-labelledby="ebay-heading">
        <h2 id="ebay-heading" className="section-label">eBay</h2>
        <EbayConnect />
        <DefaultPolicyCheck />
      </section>
      <section className="settings-section" aria-labelledby="models-heading">
        <h2 id="models-heading" className="section-label">AI models</h2>
        <ModelSelector />
      </section>
      <UsagePanel />
    </div>
  );
}
