import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLANS } from './plans';
import { ENGINE_NAMES } from './platform-labels';
import { planFromOrgRow, promptPlatformsAllowed } from '@/lib/guards/plan-row';
import { countBrandPlatforms } from '@/lib/collection-platforms';
import {
  DOMESTIC_INCLUDED_PLATFORMS,
  SLOT_PLATFORMS,
  SLOT_UNIT,
  STANDARD_SLOT_PLATFORMS,
  includedSlots,
  slotLookupKey,
  slotPlatform,
  slotPlatformFromStripe,
  slotUnitCents,
} from './tracking-slots';

describe('tracking slots', () => {
  it('sells 13 platforms, DeepSeek not among them', () => {
    expect(SLOT_PLATFORMS).toHaveLength(13);
    expect(slotPlatform('deepseek-web')).toBeNull();
  });

  it('prices 100 slots by group: $15, $45, $60 a month', () => {
    expect(slotUnitCents('chatgpt-web', 'month')).toBe(1500);
    expect(slotUnitCents('meta-ai-web', 'month')).toBe(4500);
    expect(slotUnitCents('perplexity-web', 'month')).toBe(6000);
    expect(slotUnitCents('copilot-app', 'year')).toBe(60000);
    expect(slotUnitCents('chatgpt-shopping', 'month')).toBeNull();
  });

  it('names the Stripe lookup keys with underscores', () => {
    expect(slotLookupKey('chatgpt-web', 'month')).toBe('addon_slots_chatgpt_web_month');
    expect(slotLookupKey('meta-ai-web', 'year')).toBe('addon_slots_meta_ai_web_year');
    expect(slotLookupKey('deepseek-web', 'month')).toBeNull();
    for (const p of SLOT_PLATFORMS) {
      expect(p.stripeId).toBe(p.id.replaceAll('-', '_'));
      expect(slotPlatformFromStripe(p.stripeId)).toBe(p);
    }
  });

  it('has a name for every platform it sells', () => {
    for (const p of SLOT_PLATFORMS) expect(ENGINE_NAMES[p.id], p.id).toBeTruthy();
  });

  it("includes Growth's 250 prompt locations on each standard platform", () => {
    const growth = includedSlots(PLANS.growth.limits);
    expect(Object.keys(growth).sort()).toEqual([...STANDARD_SLOT_PLATFORMS].sort());
    for (const id of STANDARD_SLOT_PLATFORMS) expect(growth[id]).toBe(250);
    expect(growth['perplexity-web']).toBeUndefined();
  });

  it("includes Starter's slots on its own two platforms", () => {
    expect(includedSlots(PLANS.starter.limits)).toEqual({
      'chatgpt-web': 50,
      'gemini-web': 50,
    });
  });

  it('counts 100 slots to a unit', () => {
    expect(SLOT_UNIT).toBe(100);
  });

  it('is the same list as the server copy', () => {
    const server = JSON.parse(
      readFileSync(join(__dirname, '../../../server/src/config/tracking-slots.json'), 'utf8'),
    ) as { unit: number; standard: string[]; domesticIncluded: string[]; platforms: unknown[] };
    expect(server.unit).toBe(SLOT_UNIT);
    expect(server.standard).toEqual(STANDARD_SLOT_PLATFORMS);
    expect(server.domesticIncluded).toEqual(DOMESTIC_INCLUDED_PLATFORMS);
    expect(server.platforms).toEqual(SLOT_PLATFORMS);
  });
});

describe('ToBeSeen admission', () => {
  beforeEach(() => vi.stubEnv('NEXT_PUBLIC_IS_CLOUD', 'true'));
  afterEach(() => vi.unstubAllEnvs());

  const paid = {
    plan: 'growth',
    subscription_status: 'active',
    tobeseen_enabled: true,
    add_on_slots: { 'wenxin-web': 1000 },
  };

  it.each([
    ['growth', 5],
    ['enterprise', 6],
  ] as const)(
    'counts the original %s allowance separately from the five additional platforms',
    (planId, maxPlatforms) => {
      const plan = planFromOrgRow({ ...paid, plan: planId });
      const original = [...STANDARD_SLOT_PLATFORMS, ...(maxPlatforms === 6 ? ['wenxin-web'] : [])];
      const combined = [...original, ...DOMESTIC_INCLUDED_PLATFORMS, 'chatgpt-shopping'];
      expect(plan.limits.maxPlatforms).toBe(maxPlatforms);
      expect(countBrandPlatforms(combined, plan)).toEqual({ original: maxPlatforms, extra: 5 });
      expect(
        countBrandPlatforms([...combined, 'grok-web', DOMESTIC_INCLUDED_PLATFORMS[0]], plan),
      ).toEqual({ original: maxPlatforms + 1, extra: 5 });
    },
  );

  it.each([
    [{ plan: 'starter' }, 2, 50, ['chatgpt-web', 'gemini-web']],
    [{ plan: 'starter', trial_without_card: true }, 2, 25, ['chatgpt-web', 'gemini-web']],
    [
      {
        plan: 'starter',
        trial_without_card: true,
        no_card_trial_plan: 'growth',
        subscription_status: 'trialing',
      },
      3,
      25,
      ['chatgpt-web', 'gemini-web', 'google-aio'],
    ],
    [
      { subscription_status: 'trialing' },
      5,
      1000,
      [...STANDARD_SLOT_PLATFORMS, 'wenxin-web', 'chatgpt-shopping'],
    ],
  ] as const)('keeps the previous platform limits for %j', (row, count, capacity, platforms) => {
    const plan = planFromOrgRow({ ...paid, ...row });
    expect(plan.limits.maxPlatforms).toBe(count);
    expect(plan.limits.maxPrompts).toBe(capacity);
    expect(promptPlatformsAllowed(plan)).toEqual(new Set(platforms));
  });

  it('allocates each included platform before aggregating purchased Wenxin slots', () => {
    const plan = planFromOrgRow({ ...paid, add_on_prompts: 50 });
    expect(plan.limits.maxPrompts).toBe(1000);
    expect(plan.slots?.['wenxin-web']).toBe(1000);
    for (const platform of DOMESTIC_INCLUDED_PLATFORMS) expect(plan.slots?.[platform]).toBe(300);
    const custom = planFromOrgRow({
      ...paid,
      plan: 'enterprise',
      plan_overrides: {
        maxPrompts: 123,
        maxPlatforms: 4,
        allowedScrapers: ['wenxin-web', 'gemini-web'],
      },
    });
    expect(custom.limits.maxPlatforms).toBe(4);
    expect(custom.slots?.['wenxin-web']).toBe(1000);
    expect(custom.slots?.['deepseek-web']).toBe(123);
    expect(custom.slots?.['gemini-web']).toBe(123);
    expect(custom.slots?.['chatgpt-web']).toBeUndefined();
  });
});
