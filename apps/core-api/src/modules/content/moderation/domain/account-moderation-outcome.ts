import type { ContentAccountModerationDecidedV1 } from '@tripflix/contracts';

export function accountModerationOutcome(input: {
  action: string;
  actorType?: 'staff' | 'system';
  actorIsSuperAdmin?: boolean;
  reasonCode: string;
  reasonDetail?: string;
}): ContentAccountModerationDecidedV1['outcome'] | undefined {
  if (input.actorType === 'system') return;
  if (input.action === 'restore') return 'restored';
  if (input.action !== 'remove') return;
  return input.actorIsSuperAdmin &&
    input.reasonDetail?.trim() &&
    ['SCAM', 'EXTREMISM'].includes(input.reasonCode)
    ? 'severe'
    : 'confirmed';
}
