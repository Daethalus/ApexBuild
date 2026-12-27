// The merge queue's tools: what is queued, taking a
// merge, finishing it and handing it back. The logic lives in `merge-queue.ts`
// next to the queue; these handlers only pass the calling run's context.
import type {
  ClaimMergeInput,
  FinishMergeInput,
  ListMergesInput,
  ReleaseMergeInput,
} from "@apex/protocol/tools";

import type { Tx } from "../db/index.ts";
import { claimMerge, finishMerge, listMerges, releaseMerge } from "../merge-queue.ts";
import type { ToolContext } from "./types.ts";

export const mergeTools = {
  async listMerges(ctx: ToolContext, input: ListMergesInput, tx: Tx) {
    return listMerges(tx, ctx, input);
  },
  async claimMerge(ctx: ToolContext, input: ClaimMergeInput, tx: Tx) {
    return claimMerge(tx, ctx, input);
  },
  async finishMerge(ctx: ToolContext, input: FinishMergeInput, tx: Tx) {
    return finishMerge(tx, ctx, input);
  },
  async releaseMerge(ctx: ToolContext, input: ReleaseMergeInput, tx: Tx) {
    return releaseMerge(tx, ctx, input);
  },
};
