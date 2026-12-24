import { useEffect, useMemo, useState } from 'react';
import { usePlanContext } from '@/components/providers/plan-provider';
import { ALL_MODELS, ALL_SCRAPERS, PROMPT_SCRAPERS } from '@/config/prompt-options';
import { PLANS } from '@/config/plans';
import { isValidLocation, locationCode } from '@/lib/region';
import { isDomesticIncluded, WENXIN_PLATFORM } from '@/config/tracking-slots';
import { getBrandCollectionPlatforms } from '@/lib/actions/brand-platform';

/**
 * What a new prompt gets unless someone picks otherwise, as the brand's
 * Add Prompt card gave it: every engine the plan allows, and the brand's
 * location.
 */

/**
 * Plan- and brand-scoped engine lists shared by the Add / Edit prompt dialogs
 * and Generate by topic. Shopping tracking is opt-in per brand (#155): the
 * engine is hidden entirely when the pref is off. The write actions strip it
 * server-side too.
 */
export function useAllowedEngines(shoppingEnabled: boolean, brandId?: string | null) {
  const {
    planId,
    allowedModelIds: planAllowedModelIds,
    promptPlatformIds,
    tobeseenEnabled,
  } = usePlanContext();
  const planScraperIds = useMemo(
    () => promptPlatformIds ?? PLANS[planId].limits.allowedScrapers ?? ALL_SCRAPERS.map((s) => s.id),
    [planId, promptPlatformIds],
  );
  const checksLegacyWenxin = !tobeseenEnabled && planScraperIds.includes(WENXIN_PLATFORM);
  const [collection, setCollection] = useState<{ brandId: string; ids: string[]; wenxinBlocked: boolean }>();
  useEffect(() => {
    if ((!tobeseenEnabled && !checksLegacyWenxin) || !brandId) return;
    let live = true;
    void getBrandCollectionPlatforms(brandId).then(
      (rows) => {
        if (live)
          setCollection({
            brandId,
            ids: rows.filter((row) => row.admitted).map((row) => row.platform),
            wenxinBlocked: rows.some((row) => row.platform === WENXIN_PLATFORM && row.explicitly_disabled),
          });
      },
      () => {
        if (live) setCollection({ brandId, ids: [], wenxinBlocked: true });
      },
    );
    return () => {
      live = false;
    };
  }, [brandId, tobeseenEnabled, checksLegacyWenxin]);

  // Where the plan has tracking slots, the platforms with slots (00564).
  const allowedScraperIds = useMemo(() => {
    const brandCollection = collection?.brandId === brandId ? collection : undefined;
    const legacy = planScraperIds.filter(
      (id) =>
        !isDomesticIncluded(id) &&
        (id !== WENXIN_PLATFORM ||
          (!tobeseenEnabled && (!brandId || brandCollection?.wenxinBlocked === false))) &&
        (shoppingEnabled || id !== 'chatgpt-shopping'),
    );
    return tobeseenEnabled && brandCollection
      ? [...legacy, ...brandCollection.ids]
      : legacy;
  }, [planScraperIds, shoppingEnabled, tobeseenEnabled, collection, brandId]);
  const allowedModelIds = useMemo(
    () => planAllowedModelIds ?? ALL_MODELS.map((m) => m.id),
    [planAllowedModelIds],
  );
  const visibleScrapers = useMemo(
    () => PROMPT_SCRAPERS.filter((s) => allowedScraperIds.includes(s.id)),
    [allowedScraperIds],
  );
  const visibleModels = useMemo(
    () => ALL_MODELS.filter((m) => allowedModelIds.includes(m.id)),
    [allowedModelIds],
  );

  return { allowedScraperIds, allowedModelIds, visibleScrapers, visibleModels };
}

/** The brand's tracking location, as new prompts get it (addPromptToSet). */
export function brandLocation(region: string | undefined, state: string | undefined): string {
  const country = region ?? 'US';
  const candidate = locationCode(country, state ?? null);
  return isValidLocation(candidate) ? candidate : country;
}
