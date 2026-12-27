import { type RefObject, useEffect, useEffectEvent } from "react";

type TextField = HTMLInputElement | HTMLTextAreaElement;

/**
 * Copies text that is in a form's fields but not in React state into state,
 * once the form is hydrated.
 *
 * A server-rendered page shows its form before React hydrates it, and the
 * fields take typing then: an `autoFocus` title is focused as soon as the HTML
 * arrives, while the scripts are still loading. The browser also puts a draft
 * back into the fields when the page is reopened with Back. Hydration keeps
 * that text in the DOM but calls no `onChange` (React tracks the field from
 * the text it found), so state keeps its initial value. The field then shows a
 * title while a submit button that needs one stays disabled, and submitting
 * says the title is missing.
 *
 * After the first commit this reads each field and calls `adopt` with the ones
 * whose text differs from `values`. Fields that aren't rendered are skipped.
 */
export function useAdoptFieldText<K extends string>(
  fields: Record<K, RefObject<TextField | null>>,
  values: NoInfer<Record<K, string>>,
  adopt: (patch: Partial<Record<K, string>>) => void
) {
  const adoptFromDom = useEffectEvent(() => {
    const patch: Partial<Record<K, string>> = {};
    let changed = false;
    for (const key of Object.keys(fields) as K[]) {
      const field = fields[key].current;
      if (field && field.value !== values[key]) {
        patch[key] = field.value;
        changed = true;
      }
    }
    if (changed) adopt(patch);
  });

  useEffect(() => {
    adoptFromDom();
  }, []);
}
