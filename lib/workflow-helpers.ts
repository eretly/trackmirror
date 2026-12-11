import { TargetService } from './types';

export type WorkflowTab = 'matching' | 'transfer' | 'export';

export interface SimpleFlowInput {
  activeTab?: WorkflowTab;
  hasLibrary: boolean;
  targetService: TargetService;
  hasTargetSession: boolean;
  pendingCount: number;
  exactCount: number;
  eligibleCount: number;
  remainingTransferCount: number;
  doneTransferCount: number;
  isMatching: boolean;
  isTransferring: boolean;
  isClearingLikes: boolean;
}

export type PrimaryFlowActionKind =
  | 'connect_yandex'
  | 'connect_target'
  | 'match_pending'
  | 'go_to_transfer'
  | 'transfer_all'
  | 'transfer_remaining'
  | 'all_done'
  | 'export_only'
  | 'running';

export function serviceRequiresWebSession(service: TargetService): boolean {
  return service === 'spotify' || service === 'tidal' || service === 'deezer';
}

export function serviceRequiresSessionForSearch(service: TargetService): boolean {
  return service === 'spotify' || service === 'tidal';
}

export function resolvePrimaryFlowAction(input: SimpleFlowInput): {
  kind: PrimaryFlowActionKind;
  disabled: boolean;
} {
  if (input.isMatching || input.isTransferring || input.isClearingLikes) {
    return { kind: 'running', disabled: false };
  }
  if (!input.hasLibrary) {
    return { kind: 'connect_yandex', disabled: false };
  }
  if (serviceRequiresSessionForSearch(input.targetService) && !input.hasTargetSession) {
    return { kind: 'connect_target', disabled: false };
  }
  if (input.pendingCount > 0) {
    return { kind: 'match_pending', disabled: false };
  }
  if (input.targetService === 'apple') {
    return { kind: 'export_only', disabled: false };
  }
  if (!input.hasTargetSession) {
    return { kind: 'connect_target', disabled: false };
  }
  if (
    input.doneTransferCount > 0 &&
    input.remainingTransferCount === 0 &&
    input.eligibleCount > 0
  ) {
    return { kind: 'all_done', disabled: true };
  }
  if (input.activeTab === 'matching' && input.eligibleCount > 0) {
    return { kind: 'go_to_transfer', disabled: false };
  }
  if (input.doneTransferCount > 0 && input.remainingTransferCount > 0) {
    return { kind: 'transfer_remaining', disabled: false };
  }
  if (input.eligibleCount > 0) {
    return { kind: 'transfer_all', disabled: false };
  }
  return { kind: 'transfer_all', disabled: true };
}
