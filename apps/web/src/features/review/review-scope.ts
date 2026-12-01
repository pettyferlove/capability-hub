import type { PublicationDraftPolicy } from '@capability-hub/contracts';

/** 需要平台审核的原因，按提示优先级排列：受众原因在前，分类原因在后。 */
export type PlatformReviewReason = 'public' | 'organization' | 'outside' | 'general' | 'proposed';

/** 提交前提示与审核详情共用的平台审核原因。 */
export const platformReviewReasonLabels: Record<PlatformReviewReason, string> = {
  public: '公开发布',
  organization: '面向所有登录用户',
  outside: '受众包含其他团队或指定成员',
  general: '通用分类',
  proposed: '含待登记的新场景',
};

/**
 * 申请由哪一级审核者决定。规则须与服务端 `AssetAccessService.reviewScopes` 一致，只用于提示，
 * 授权以服务端为准：`platform` 仅限平台审核者；`team` 接受资产所属团队、来源或资产范围的
 * 审核者，场景分类还接受覆盖全部所选场景的场景审核者。
 */
export type ReviewScope = { kind: 'platform'; reasons: PlatformReviewReason[] } | { kind: 'team' };

/** 指定成员即使属于所属团队也计入 `outside`：个人受众不随离队失效。 */
export function reviewScope(
  policy: Pick<PublicationDraftPolicy, 'category' | 'proposed_scenarios' | 'distribution'>,
  ownerGroupId: string,
): ReviewScope {
  const audience = policy.distribution.audience;
  const reasons: PlatformReviewReason[] = [];
  if (audience.includes('public')) reasons.push('public');
  if (audience.includes('organization')) reasons.push('organization');
  if (audience.some((id) => !['public', 'organization', `group:${ownerGroupId}`].includes(id)))
    reasons.push('outside');
  if (policy.category === 'general') reasons.push('general');
  if (policy.proposed_scenarios?.length) reasons.push('proposed');
  return reasons.length ? { kind: 'platform', reasons } : { kind: 'team' };
}
