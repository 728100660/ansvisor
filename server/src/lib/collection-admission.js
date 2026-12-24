import supabaseAdmin from '../config/supabase.js';
import { DOMESTIC_INCLUDED_PLATFORMS, WENXIN_PLATFORM } from '../config/tracking-slots.js';

// The organization flag currently enables admission only. Keep the existing
// paid Wenxin route until there is a ToBeSeen dispatcher to switch it to.
function requiresToBeSeenDispatcher(platform, organizationEnabled = false) {
  return (
    DOMESTIC_INCLUDED_PLATFORMS.includes(platform) ||
    (organizationEnabled && platform === WENXIN_PLATFORM)
  );
}

export function legacyCollectionPlatforms(
  platforms,
  wenxinBlocked = false,
  tobeseenEnabled = false,
) {
  return (platforms ?? []).filter(
    (platform) =>
      !requiresToBeSeenDispatcher(platform, tobeseenEnabled) &&
      (!wenxinBlocked || platform !== WENXIN_PLATFORM),
  );
}

export async function legacyWenxinBlockReason(brandId, slotted, requested) {
  if (!requested.includes(WENXIN_PLATFORM) || (slotted && !slotted.has(WENXIN_PLATFORM))) {
    return null;
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('brand_tobeseen_platforms', {
      p_brand_id: brandId,
    });
    if (error) throw new Error(error.message);
    return data.some(
      ({ platform, explicitly_disabled }) => platform === WENXIN_PLATFORM && explicitly_disabled,
    )
      ? 'Wenxin is disabled for the brand'
      : null;
  } catch (error) {
    return `Wenxin brand configuration could not be verified: ${error.message}`;
  }
}

export async function collectionPreflightFailures(
  brand,
  org,
  slotted,
  requested,
  dispatcherAvailable,
) {
  const includeWenxin = dispatcherAvailable === true && org?.tobeseen_enabled === true;
  const candidates = [
    ...new Set(requested.filter((platform) => requiresToBeSeenDispatcher(platform, includeWenxin))),
  ];
  if (candidates.length === 0) return [];
  if (!org)
    return candidates.map((platform) => ({ platform, reason: 'workspace plan unavailable' }));
  if (org.tobeseen_enabled !== true) {
    return candidates.map((platform) => ({
      platform,
      reason: 'ToBeSeen is disabled for the workspace',
    }));
  }
  try {
    const [settings, usage] = await Promise.all([
      supabaseAdmin.rpc('brand_tobeseen_platforms', { p_brand_id: brand.id }),
      supabaseAdmin.rpc('org_platform_slot_usage', { p_organization_id: brand.organization_id }),
    ]);
    if (settings.error || usage.error) {
      throw new Error(settings.error?.message ?? usage.error?.message);
    }
    const configured = new Map(settings.data.map((row) => [row.platform, row]));
    const used = new Map(usage.data.map((row) => [row.platform, Number(row.slots)]));
    return candidates
      .map((platform) => {
        const setting = configured.get(platform);
        let reason = null;
        if (slotted && !slotted.has(platform)) {
          reason = 'platform is outside the workspace entitlement';
        } else if (!setting?.admitted) {
          reason = 'platform is not admitted for the brand';
        } else if (dispatcherAvailable === false) {
          reason = 'ToBeSeen dispatcher is unavailable';
        } else if (setting.slot_limit >= 0 && (used.get(platform) ?? 0) > setting.slot_limit) {
          reason = 'workspace platform slot limit exceeded';
        }
        return reason ? { platform, reason } : null;
      })
      .filter(Boolean);
  } catch (error) {
    return candidates.map((platform) => ({
      platform,
      reason: `admission could not be verified: ${error.message}`,
    }));
  }
}
