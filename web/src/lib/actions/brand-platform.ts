'use server';

import { createClient } from '@/lib/supabase/server';
import { revalidatePath } from 'next/cache';
import { getOrgPlan, PlanLimitError } from '@/lib/guards/plan-guard';
import { hasFeature, type Plan } from '@/config/plans';
import { DOMESTIC_INCLUDED_PLATFORMS, isDomesticIncluded } from '@/config/tracking-slots';
import { countBrandPlatforms, readBrandToBeSeenPlatforms } from '@/lib/collection-platforms';
import type { AIPlatform, BrandPlatform, CheckFrequency } from '@/types';
import { assertWritable } from '@/lib/subscription-guard';

function mapRow(row: Record<string, unknown>): BrandPlatform {
  return {
    id: row.id as string,
    brandId: row.brand_id as string,
    platform: row.platform as AIPlatform,
    isEnabled: row.is_enabled as boolean,
    checkFrequency: row.check_frequency as CheckFrequency,
    apiModel: (row.api_model as string | null) ?? undefined,
    lastCheckedAt: (row.last_checked_at as string | null) ?? undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function assertBrandPlatformLimit(platforms: readonly string[], plan: Plan) {
  const { original, extra } = countBrandPlatforms(platforms, plan);
  const limit = plan.limits.maxPlatforms;
  if ((limit >= 0 && original > limit) || extra > DOMESTIC_INCLUDED_PLATFORMS.length) {
    throw new PlanLimitError(
      `Plan limit reached: maximum ${limit} for original platforms.`,
      plan.name,
    );
  }
  if (!plan.domesticIncluded && platforms.some(isDomesticIncluded)) {
    throw new PlanLimitError('The additional platforms are unavailable on this plan.', plan.name);
  }
}

export async function getBrandCollectionPlatforms(brandId: string) {
  return readBrandToBeSeenPlatforms(await createClient(), brandId);
}

export async function setBrandCollectionPlatform(
  brandId: string,
  platform: string,
  enabled: boolean,
) {
  if (enabled) await assertWritable({ brandId });
  const supabase = await createClient();
  const row = (await readBrandToBeSeenPlatforms(supabase, brandId)).find(
    (row) => row.platform === platform,
  );
  if (!row || (enabled ? row.slot_limit === 0 : !row.enabled)) {
    throw new Error('This platform is unavailable for the brand.');
  }
  const query = supabase.from('brand_platforms');
  const { data, error } = await (
    enabled
      ? query.upsert(
          { brand_id: brandId, platform, is_enabled: true },
          { onConflict: 'brand_id,platform' },
        )
      : query.update({ is_enabled: false }).eq('brand_id', brandId).eq('platform', platform)
  )
    .select('id')
    .single();
  if (error || !data) throw new Error(error?.message ?? 'Platform not available');
  revalidatePath('/dashboard/brands');
}

export async function getBrandPlatforms(brandId: string): Promise<BrandPlatform[]> {
  const supabase = await createClient();

  const { data, error } = await supabase
    .from('brand_platforms')
    .select('*')
    .eq('brand_id', brandId)
    .order('created_at', { ascending: true });

  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => mapRow(r as Record<string, unknown>));
}

export async function syncBrandPlatforms(
  brandId: string,
  platforms: {
    platform: AIPlatform;
    isEnabled: boolean;
    checkFrequency: CheckFrequency;
    apiModel?: string;
  }[],
): Promise<BrandPlatform[]> {
  await assertWritable({ brandId });
  const supabase = await createClient();

  const { data: brand, error: brandError } = await supabase
    .from('brands')
    .select('organization_id')
    .eq('id', brandId)
    .single();

  if (brandError || !brand) throw new Error(brandError?.message ?? 'Brand not found');
  const plan = await getOrgPlan(brand.organization_id, supabase);
  assertBrandPlatformLimit(
    platforms.filter((p) => p.isEnabled).map((p) => p.platform),
    plan,
  );
  if (
    platforms.some((p) => p.checkFrequency === 'daily') &&
    !hasFeature(plan, 'daily_monitoring')
  ) {
    throw new PlanLimitError('This feature requires a higher plan.', plan.name);
  }

  const { data, error } = await supabase.rpc('replace_brand_platforms', {
    p_brand_id: brandId,
    p_platforms: platforms.map((p) => ({
      platform: p.platform,
      is_enabled: p.isEnabled,
      check_frequency: p.checkFrequency,
      api_model: p.apiModel || null,
    })),
  });

  if (error) throw new Error(error.message);

  revalidatePath('/dashboard/brands');
  return (data ?? []).map((r) => mapRow(r as Record<string, unknown>));
}

export async function updateBrandPlatform(
  id: string,
  updates: { isEnabled?: boolean; checkFrequency?: CheckFrequency; apiModel?: string },
): Promise<BrandPlatform> {
  await assertWritable();
  const supabase = await createClient();

  if (updates.isEnabled === true) {
    const { data: row, error } = await supabase
      .from('brand_platforms')
      .select('brand_id, platform, is_enabled, brands!inner(organization_id)')
      .eq('id', id)
      .single();
    if (error || !row) throw new Error(error?.message ?? 'Platform not found');
    await assertWritable({ brandId: row.brand_id });
    if (!row.is_enabled) {
      const { data: enabled, error: readError } = await supabase
        .from('brand_platforms')
        .select('platform')
        .eq('brand_id', row.brand_id)
        .eq('is_enabled', true);
      if (readError) throw new Error(readError.message);
      const plan = await getOrgPlan(row.brands.organization_id, supabase);
      assertBrandPlatformLimit([...(enabled ?? []).map((p) => p.platform), row.platform], plan);
    }
  }

  const payload: Record<string, unknown> = {};
  if (updates.isEnabled !== undefined) payload.is_enabled = updates.isEnabled;
  if (updates.checkFrequency !== undefined) payload.check_frequency = updates.checkFrequency;
  if (updates.apiModel !== undefined) payload.api_model = updates.apiModel || null;

  const { data, error } = await supabase
    .from('brand_platforms')
    .update(payload)
    .eq('id', id)
    .select()
    .single();

  if (error || !data) throw new Error(error?.message ?? 'Failed to update platform');

  revalidatePath('/dashboard/brands');
  return mapRow(data as Record<string, unknown>);
}
