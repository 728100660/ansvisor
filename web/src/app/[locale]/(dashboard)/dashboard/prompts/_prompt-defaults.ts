import { isValidLocation, locationCode } from '@/lib/region';

export { useAllowedEngines } from '@/hooks/use-allowed-engines';

/** The brand's tracking location, as new prompts get it (addPromptToSet). */
export function brandLocation(region: string | undefined, state: string | undefined): string {
  const country = region ?? 'US';
  const candidate = locationCode(country, state ?? null);
  return isValidLocation(candidate) ? candidate : country;
}
