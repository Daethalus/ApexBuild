import { InboxScreen } from "@/components/inbox/inbox-screen";
import { useSearchParams } from "@/lib/navigation";

/** The inbox, with `?item=` opening one item (from a notification) and
 *  `?archived=true` opening the archived notifications instead. */
export function InboxPage() {
  const params = useSearchParams();
  return (
    <InboxScreen initialArchived={params.get("archived") === "true"} openItemId={params.get("item")} />
  );
}
