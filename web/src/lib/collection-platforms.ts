import type { Plan } from '@/config/plans';
import { isDomesticIncluded, WENXIN_PLATFORM } from '@/config/tracking-slots';
import type { dbClient } from '@/lib/supabase/scoped';

type Client = Awaited<ReturnType<typeof dbClient>>;

export async function readBrandToBeSeenPlatforms(supabase: Client, brandId: string) {
  const { data, error } = await supabase.rpc('brand_tobeseen_platforms', { p_brand_id: brandId });
  if (error) throw new Error(error.message);
  return data ?? [];
}

export function isManagedCollectionPlatform(plan: Plan, platform: string): boolean {
  return isDomesticIncluded(platform) || (!!plan.tobeseenEnabled && platform === WENXIN_PLATFORM);
}

/** ToBeSeen needs brand opt-in. Legacy Wenxin honors an explicit revocation. */
export async function checkPromptCollectionPlatforms(
  supabase: Client,
  brandId: string,
  plan: Plan,
  selected: readonly string[],
): Promise<ReadonlySet<string>> {
  const managed = selected.filter((platform) => isManagedCollectionPlatform(plan, platform));
  const hasWenxin = selected.includes(WENXIN_PLATFORM);
  if (!managed.length && !hasWenxin) return new Set();
  const settings = await readBrandToBeSeenPlatforms(supabase, brandId);
  const allowed = new Set(
    settings
      .filter((row) => row.admitted && isManagedCollectionPlatform(plan, row.platform))
      .map((row) => row.platform),
  );
  const revokedWenxin =
    hasWenxin &&
    settings.some((row) => row.platform === WENXIN_PLATFORM && row.explicitly_disabled);
  const unavailable = revokedWenxin
    ? WENXIN_PLATFORM
    : managed.find((platform) => !allowed.has(platform));
  if (unavailable) throw new Error(`Platform ${unavailable} is unavailable for this brand.`);
  return allowed;
}

export function countBrandPlatforms(platforms: readonly string[], plan: Plan) {
  const unique = new Set(platforms);
  unique.delete('chatgpt-shopping');
  const extra = plan.domesticIncluded ? [...unique].filter(isDomesticIncluded).length : 0;
  return { original: unique.size - extra, extra };
}
