import type { AgentRole } from './contracts'
import type { NightShiftPlan } from './night-shift'
import type { ManagerPolicy } from './manager-contracts'
import type { RuntimeProviderId } from './runtime-descriptors'

export const PROJECT_CONFIGURATION_DOMAINS=['night_shift','runtime_binding','manager_policy'] as const
export type ProjectConfigurationDomain=typeof PROJECT_CONFIGURATION_DOMAINS[number]
export type NightShiftConfigurationPatch=Partial<Omit<NightShiftPlan,'revision'|'holdAutomatic'|'maxAttemptsPerTask'>>
export type ConfigurationPatch=
  | {domain:'night_shift';baseVersion:string;changes:NightShiftConfigurationPatch}
  | {domain:'runtime_binding';baseVersion:string;changes:{agentRole:AgentRole;runtimeId:RuntimeProviderId}}
  | {domain:'manager_policy';baseVersion:string;changes:Partial<ManagerPolicy>}
export interface ConfigurationDiff {field:string;label:string;before:unknown;after:unknown}
