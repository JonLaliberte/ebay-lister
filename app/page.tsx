import { redirect } from "next/navigation";
import { rootRedirectTarget } from "@/lib/routes";

export default async function Root({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  redirect(rootRedirectTarget(await searchParams));
}
