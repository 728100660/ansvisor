import { useEffect, useMemo, useState } from 'react';
import { usePlanContext } from '@/components/providers/plan-provider';
import { ALL_MODELS, ALL_SCRAPERS, PROMPT_SCRAPERS } from '@/config/prompt-options';
import { PLANS } from '@/config/plans';
import { isDomesticIncluded, WENXIN_PLATFORM } from '@/config/tracking-slots';
import { getBrandCollectionPlatforms } from '@/lib/actions/brand-platform';

import { useBrandStore } from '@/stores/use-brand-store';

/**
 * Plan- and brand-scoped engine lists shared by the Add / Edit prompt dialogs
 * and Generate by topic. Shopping tracking is opt-in per brand (#155): the
 * engine is hidden entirely when the pref is off. The write actions strip it
 * server-side too.
 */
export function useAllowedEngines(shoppingEnabled: boolean, brandId?: string | null) {
  const activeBrandId = useBrandStore((state) => state.activeBrandId);
  const resolvedBrandId = brandId ?? activeBrandId;
  const {
    planId,
    allowedModelIds: planAllowedModelIds,
    promptPlatformIds,
    tobeseenEnabled,
  } = usePlanContext();
  const planScraperIds = useMemo(
    () =>
      promptPlatformIds ?? PLANS[planId].limits.allowedScrapers ?? ALL_SCRAPERS.map((s) => s.id),
    [planId, promptPlatformIds],
  );
  const checksLegacyWenxin = !tobeseenEnabled && planScraperIds.includes(WENXIN_PLATFORM);
  const [collection, setCollection] = useState<{
    brandId: string;
    ids: string[];
    wenxinBlocked: boolean;
  }>();
  useEffect(() => {
    if ((!tobeseenEnabled && !checksLegacyWenxin) || !resolvedBrandId) return;
    let live = true;
    void getBrandCollectionPlatforms(resolvedBrandId).then(
      (rows) => {
        if (live)
          setCollection({
            brandId: resolvedBrandId,
            ids: rows.filter((row) => row.admitted).map((row) => row.platform),
            wenxinBlocked: rows.some(
              (row) => row.platform === WENXIN_PLATFORM && row.explicitly_disabled,
            ),
          });
      },
      () => {
        if (live) setCollection({ brandId: resolvedBrandId, ids: [], wenxinBlocked: true });
      },
    );
    return () => {
      live = false;
    };
  }, [resolvedBrandId, tobeseenEnabled, checksLegacyWenxin]);

  // Where the plan has tracking slots, the platforms with slots (00564).
  const allowedScraperIds = useMemo(() => {
    const brandCollection = collection?.brandId === resolvedBrandId ? collection : undefined;
    const legacy = planScraperIds.filter(
      (id) =>
        !isDomesticIncluded(id) &&
        (id !== WENXIN_PLATFORM ||
          (!tobeseenEnabled && (!resolvedBrandId || brandCollection?.wenxinBlocked === false))) &&
        (shoppingEnabled || id !== 'chatgpt-shopping'),
    );
    return tobeseenEnabled && brandCollection ? [...legacy, ...brandCollection.ids] : legacy;
  }, [planScraperIds, shoppingEnabled, tobeseenEnabled, collection, resolvedBrandId]);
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
