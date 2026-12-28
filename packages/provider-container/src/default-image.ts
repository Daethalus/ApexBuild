// The image of runs that name none: the worker's default image, or ApexBuild's.
import { IMAGE_REFERENCE } from "@apex/protocol/worker-settings";

import { fullReference, inspectImage, pullImage, type ImageInfo } from "./apex-image.ts";
import { errorText } from "./engine.ts";
import type { HelperContext } from "./helper.ts";
import { checkImage } from "./images.ts";

export type DefaultImageOptions = {
  /** `WorkerSettings.defaultImage`. */
  defaultImage: string | null;
  apexImage: ImageInfo;
  /** `RuntimeVolume.options`. */
  runtime: readonly string[];
  /** More `create` options, to try them as a run would get them. */
  options?: readonly string[];
  signal?: AbortSignal;
};

/** Get it, and try whether agents can run in it. */
export async function prepareDefaultImage(context: HelperContext, { defaultImage, apexImage, runtime, options, signal }: DefaultImageOptions): Promise<ImageInfo> {
  const { engine, log } = context;
  let image = apexImage;
  if (defaultImage) {
    if (!IMAGE_REFERENCE.test(defaultImage)) throw new Error(`"${defaultImage}" isn't an image name.`);
    log(`Pulling the default image, ${defaultImage}.`);
    // Also when it is here: its tag may have moved on. Without a connection,
    // or for an image that was only built here, the one there is will do.
    const failed = await pullImage(engine, defaultImage, { ...(signal && { signal }) }).then(
      () => null,
      (error: unknown) => error
    );
    signal?.throwIfAborted();
    const found = (await inspectImage(engine, fullReference(defaultImage))) ?? (await inspectImage(engine, defaultImage));
    if (!found) throw failed ?? new Error(`${defaultImage} isn't there after pulling it.`);
    if (failed) log(`Using the ${defaultImage} that is already here. ${errorText(failed)}`);
    image = found;
  }
  await checkImage(context, {
    image,
    name: defaultImage ?? "ApexBuild's image",
    arch: apexImage.arch,
    runtime,
    ...(options && { options }),
    ...(signal && { signal }),
  });
  return image;
}
