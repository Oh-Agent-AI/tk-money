/** Exact host-owned source registry. No arbitrary URL or model-controlled transport argument. */
export const GOVUK_SOURCE_PROFILES = {
  school: { url: 'https://www.gov.uk/schools-admissions/how-to-apply', command: 'capture-school', jurisdiction: 'England' },
  homeEducation: { url: 'https://www.gov.uk/home-education', command: 'capture-home-education', jurisdiction: 'UK; verify devolved rules' },
  childcare: { url: 'https://www.gov.uk/tax-free-childcare', command: 'capture-childcare', jurisdiction: 'UK; verify eligibility' },
  schoolMeals: { url: 'https://www.gov.uk/apply-free-school-meals', command: 'capture-school-meals', jurisdiction: 'England; verify devolved rules' },
  workingChildcare: { url: 'https://www.gov.uk/free-childcare-if-working/check-youre-eligible', command: 'capture-working-childcare', jurisdiction: 'England' }
} as const
export type GovukSourceKey = keyof typeof GOVUK_SOURCE_PROFILES
export const GOVUK_SOURCE_KEYS = Object.keys(GOVUK_SOURCE_PROFILES) as GovukSourceKey[]
export function govukSourceProfile(key: GovukSourceKey = 'school') {
  if (!Object.prototype.hasOwnProperty.call(GOVUK_SOURCE_PROFILES, key)) throw Error('GOVUK_SOURCE_PROFILE_UNKNOWN')
  return GOVUK_SOURCE_PROFILES[key]
}
export function govukPolicyPurpose(key: GovukSourceKey): string {
  return `official_source_capture:v1 ${govukSourceProfile(key).url} permission=public_authorized OGL-v3`
}
export function keyForGovukPurpose(purpose: string): GovukSourceKey | undefined {
  return GOVUK_SOURCE_KEYS.find(key => govukPolicyPurpose(key) === purpose)
}
