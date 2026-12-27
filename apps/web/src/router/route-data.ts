import { useState } from "react";
import { useLoaderData } from "react-router";

/**
 * What the route's loader returned. A page the router keeps hidden isn't on
 * the current route any more, so it has no loader data: it keeps its last.
 */
export function useRouteData<T>(): T {
  const current = useLoaderData() as T | undefined;
  const [last, setLast] = useState(current);
  if (current !== undefined && current !== last) setLast(current);
  return (current ?? last) as T;
}
