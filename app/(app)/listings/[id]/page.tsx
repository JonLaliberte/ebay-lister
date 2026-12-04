import { soldCompsConfigured } from "@/lib/services/sold-comps";
import { ListingDetail } from "./ListingDetail";

// Rendered per request, so the SoldComps setting is read at run time.
export default async function ListingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ListingDetail id={id} soldComps={soldCompsConfigured()} />;
}
