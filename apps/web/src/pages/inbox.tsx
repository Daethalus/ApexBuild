import { InboxScreen } from "@/components/inbox/inbox-screen";
import { useSearchParams } from "@/lib/navigation";

/** The inbox, with `?item=` opening one item (from a notification) and
 *  `?archived=true` opening the archived notifications instead. */
export function InboxPage() {
  const params = useSearchParams();
  return (
    // Keyed so a notification opens its item in an inbox that is open already.
    <InboxScreen
      initialArchived={params.get("archived") === "true"}
      key={params.toString()}
      openItemId={params.get("item")}
    />
  );
}
