/**
 * 审核申请详情：变更清单、来源授权、受众变化与扫描结论，并在同一视图里做出通过/退回决定。
 * 决定与撤回都提交到 `/api/publication-requests/:id/{decision,cancel}`，携带 `revision`。
 */
import { ReviewAuditEvidence, type ReviewAuditAdvice } from './ReviewAuditEvidence.js';
import { Button, Disclosure, DisclosurePanel, Heading } from 'react-aria-components';
import { EvaluationPanel } from '../evaluation/EvaluationPanel.js';
import { PublicationReviewAssistant } from './PublicationReviewAssistant.js';
import { ReviewEvidenceChecklist } from './ReviewEvidenceChecklist.js';
import { Glyph } from '../../shared/components/Glyph.js';
import { VersionComparison } from '../../shared/components/VersionComparison.js';
import {
  reviewOverviewStyles,
  reviewAssetHeadingStyles,
  reviewAssetIconStyles,
  reviewAssetKickerStyles,
  reviewJumpDecisionStyles,
  reviewSummaryGridStyles,
  versionTransitionStyles,
  miniLabelStyles,
  expandedStyles,
  changeSummaryStyles,
  addedStyles,
  modifiedStyles,
  removedStyles,
  reviewInlineWarningStyles,
  reviewUsageStyles,
  reviewUsageHeadingStyles,
  reviewUsageDeclarationStyles,
  reviewUsageDescriptionStyles,
  reviewStageTabsStyles,
  nominationReviewSummaryStyles,
  reviewEvidencePanelsStyles,
  reviewRiskPanelStyles,
  reviewRiskHeadingStyles,
  reviewRiskStatusStyles,
  reviewRiskItemsStyles,
  reviewRiskItemStyles,
  riskLevelStyles,
  riskFileLinkStyles,
  scanInformationalStyles,
  reviewPolicyPanelStyles,
  policyFactsStyles,
  policyComparisonStyles,
  digestPanelStyles,
  reviewDecisionDockStyles,
  tagAmberStyles,
  reviewDecisionSheetHeaderStyles,
  reviewDecisionPanelStyles,
  reviewDecisionSheetBodyStyles,
  decisionPanelHeadingStyles,
  decisionIconStyles,
  decisionWarningStyles,
  warningAcceptanceStyles,
  reviewAcknowledgementStyles,
  reviewCommentLabelStyles,
  decisionPanelFooterStyles,
  reviewAudienceConfirmationStyles,
  reviewAudienceConfirmationFooterStyles,
  reviewViewOnlyStyles,
  reviewRecordStyles,
} from './styles.js';
import {
  btnStyles,
  tagStyles,
  tagTealStyles,
  selectedStyles,
  subtleStyles,
  btnPrimaryStyles,
  iconBtnStyles,
  checkLabelStyles,
  textBtnStyles,
} from '../../shared/styles/recipes.js';
import { cn } from '../../shared/styles/cn.js';
import type { ReviewResponse } from '@capability-hub/contracts/http';
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronDown,
  CornerUpLeft,
  FileCode2,
  GitCompareArrows,
  Info,
  LockKeyhole,
  ShieldCheck,
  Users,
  X,
} from '../../shared/icons/lucide.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, mutate } from '../../shared/api/client.js';
import { Overlay } from '../../shared/components/Overlay.js';
import { Message } from '../../shared/components/Message.js';
import { Submit } from '../../shared/components/Submit.js';
import { useHub } from '../../shared/context/HubContext.js';
import { categoryLabel, dateLabel, stateLabel } from '../../shared/format/labels.js';
import { pageHref } from '../../shared/navigation/history-route.js';
import { navigate } from '../../shared/navigation/history-navigation.js';
import { FileWorkbench } from './FileWorkbench.js';
import type { ChangeFile, ReviewFileFocus } from './types.js';
import { shortVersion } from '../../shared/format/version-label.js';
import { VersionLabel } from '../../shared/components/VersionLabel.js';
import { audienceChange, isInAudience } from './audience-change.js';
import { reviewScope, type PlatformReviewReason } from './review-scope.js';
import { ApiKeyBadge } from '../catalog/ApiKeyBadge.js';
import { ScenarioSummary } from '../../shared/components/ScenarioSummary.js';
import { ReviewerList } from './ReviewerList.js';

/** 无权决定时说明所需的审核范围；需要平台审核时取 {@link reviewScope} 的首个原因。 */
const reviewScopeNotices: Record<PlatformReviewReason | 'scenario' | 'team', string> = {
  public: '公开发布申请需要平台审核权限，团队审核权限不适用。',
  organization: '面向所有登录用户的发布申请需要平台审核权限，团队审核权限不适用。',
  outside: '受众包含所属团队以外的团队或成员，需要平台审核权限，团队审核权限不适用。',
  general: '通用分类申请需要平台审核权限，团队审核权限不适用。',
  proposed: '含新场景定义的申请需要平台审核权限，团队审核权限不适用。',
  scenario: '场景分类申请需要覆盖其全部场景的审核权限或平台审核权限，团队审核权限不适用。',
  team: '当前账号的审核权限不覆盖此申请。',
};

/**
 * 通过是终态：必须勾选审查确认、为每条 `warning` 级发现填写接受理由，且扫描已 `passed`；
 * 退回必须填审核意见，否则只聚焦意见框而不发请求。受众被放宽（`expanded`）时会额外提示。
 * 版本冲突类错误只提示刷新重核，系统不自动重试。
 */
export function ReviewDetail({
  request: r,
  autoStartBrief = true,
  onApproved,
}: {
  request: ReviewResponse;
  autoStartBrief?: boolean;
  onApproved?: (request: ReviewResponse) => void;
}) {
  const { reload, refresh, me } = useHub();
  const [draft, setDraft] = useState<{ comment: string; advice?: ReviewAuditAdvice }>({
      comment: '',
    }),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [accepted, setAccepted] = useState(false),
    [warnings, setWarnings] = useState<Record<string, string>>({}),
    [section, setSection] = useState('changes'),
    [decisionOpen, setDecisionOpen] = useState(false),
    [confirmAudience, setConfirmAudience] = useState(false),
    [fileFocus, setFileFocus] = useState<ReviewFileFocus>();
  const [decisionBriefSlot, setDecisionBriefSlot] = useState<HTMLDivElement | null>(null);
  const pendingEvidence = useRef<ReviewFileFocus | null>(null);
  useEffect(() => {
    // 抽屉退场期间仍限制焦点，卸载后再交给证据行。
    if (decisionBriefSlot || !pendingEvidence.current) return;
    setSection('changes');
    setFileFocus(pendingEvidence.current);
    pendingEvidence.current = null;
  }, [decisionBriefSlot]);
  const { comment, advice } = draft;
  const receiveAdvice = useCallback((next: ReviewAuditAdvice) => {
    setDraft((current) => {
      if (
        current.advice?.executionId === next.executionId ||
        (current.advice && current.advice.acceptedAt > next.acceptedAt)
      )
        return current;
      return { comment: current.comment.trim() ? current.comment : next.text, advice: next };
    });
  }, []);
  const cited = !!advice && comment.includes(advice.text);
  const withAdvice = advice && (comment.trim() ? comment + '\n\n' + advice.text : advice.text);
  const changed = r.diff.filter((f: ChangeFile) => f.status !== 'unchanged');
  const important = r.scan?.findings.filter((f) => f.severity !== 'info') ?? [];
  const infos = r.scan?.findings.filter((f) => f.severity === 'info') ?? [];
  const change = r.current
    ? audienceChange(r.current.release.distribution.audience, r.distribution.audience)
    : 'initial';
  const widened = change === 'expanded';
  const requiredReview = reviewScope(r, r.asset.owner_group_id);
  const warningMissing = important.some((f) => f.severity === 'warning' && !warnings[f.id]?.trim());
  const submittedHere = r.submitted_by === me?.id;
  const selfReview = submittedHere || (r.nomination && r.source_consent.actor_id === me?.id);
  const needsResubmission = r.state === 'pending' && !r.context_valid;
  const canOpenIntake = r.can_maintain && !r.nomination;
  async function withdrawRequest() {
    setBusy(true);
    setError('');
    const from = location.href;
    try {
      await mutate(
        `/api/publication-requests/${r.id}/cancel`,
        {
          reason: r.nomination ? '提名者主动撤回通用提名' : '提交者主动撤回发布申请',
        },
        'POST',
        r.revision,
      );
      reload();
      if (location.href === from)
        navigate(pageHref('review', { state: 'cancelled', request: r.id }), { replace: true });
    } catch (error) {
      setError(error instanceof Error ? error.message : '撤回失败，请刷新后重试');
    } finally {
      setBusy(false);
    }
  }
  function closeAudienceConfirmation() {
    if (!busy) {
      setConfirmAudience(false);
      setError('');
    }
  }
  async function decide(decision: 'approve' | 'reject') {
    if (decision === 'reject' && !comment.trim()) {
      setError('请在审核意见中说明需要修改的问题');
      document.getElementById('review-comment')?.focus();
      return;
    }
    setBusy(true);
    setError('');
    const from = location.href;
    try {
      await mutate(
        `/api/publication-requests/${r.id}/decision`,
        {
          decision,
          comment,
          policy_digest: r.policy_digest,
          accepted_warnings: Object.entries(warnings)
            .filter(([, reason]) => reason.trim())
            .map(([finding_id, reason]) => ({ finding_id, reason })),
        },
        'POST',
        r.revision,
      );
      if (decision === 'approve') {
        setConfirmAudience(false);
        setDecisionOpen(false);
        if (location.href === from) onApproved?.(r);
      }
      reload();
    } catch (e) {
      setError(
        (e instanceof Error ? e.message : '操作失败') +
          ([
            'REVISION_CONFLICT',
            'REVIEW_STALE',
            'REVIEW_RESOLVED',
            'AUTH_CONTEXT_CHANGED',
          ].includes(e instanceof ApiError ? e.code : '')
            ? '。请刷新队列后重新核对，系统未自动重试。'
            : ''),
      );
    } finally {
      setBusy(false);
    }
  }
  const stats = {
    added: r.diff.filter((f: ChangeFile) => f.status === 'added').length,
    modified: r.diff.filter((f: ChangeFile) => f.status === 'modified').length,
    removed: r.diff.filter((f: ChangeFile) => f.status === 'removed').length,
  };
  function locateEvidence(path: string, start: number, end: number) {
    setDecisionOpen(false);
    const focus = { path, start, end };
    if (decisionBriefSlot) {
      pendingEvidence.current = focus;
      return;
    }
    setSection('changes');
    setFileFocus(focus);
  }

  const reviewAssistant = r.can_use_review_agent && (
    <PublicationReviewAssistant
      key={me?.id}
      request={r}
      autoStart={autoStartBrief}
      decisionSlot={decisionOpen ? decisionBriefSlot : null}
      renderDecisionEvidence={(brief) =>
        r.can_audit_version ? (
          <ReviewAuditEvidence
            request={r}
            brief={brief}
            onAdvice={receiveAdvice}
            onEvidence={locateEvidence}
          />
        ) : (
          <ReviewEvidenceChecklist request={r} brief={brief} onEvidence={locateEvidence} />
        )
      }
      onEvidence={locateEvidence}
    />
  );
  return (
    <>
      <section className={reviewOverviewStyles}>
        <div className={reviewAssetHeadingStyles}>
          <span className={reviewAssetIconStyles}>
            {r.asset.kind === 'skill' ? <FileCode2 size={23} /> : <Archive size={23} />}
          </span>
          <div>
            <div className={reviewAssetKickerStyles}>
              <span>
                {r.nomination
                  ? '通用提名'
                  : !r.current
                    ? '首次发布'
                    : r.current.content_digest === r.candidate.content_digest
                      ? '分发与发布信息调整'
                      : '内容版本更新'}
              </span>
              <span>·</span>
              <span>{r.submitter} 提交</span>
            </div>
            <h2>{r.asset.slug}</h2>
          </div>
          {r.can_decide && (
            <button
              className={cn(btnStyles, reviewJumpDecisionStyles)}
              onClick={() => setDecisionOpen(true)}
            >
              <CheckCheck size={14} />
              审核决定
            </button>
          )}
          <span className={cn(tagStyles, r.state === 'approved' ? tagTealStyles : '')}>
            {needsResubmission ? '需重新提交' : stateLabel(r.state)}
          </span>
        </div>
        {canOpenIntake && (r.state === 'cancelled' || r.state === 'stale') && (
          <a className={textBtnStyles} href={pageHref('publish', { intake: r.source_intake_id })}>
            查看原接收记录
            <ArrowRight size={14} />
          </a>
        )}
        <VersionComparison
          kind={r.asset.kind}
          previous={
            r.current
              ? {
                  version_label: r.current.version_label ?? '历史版本',
                  content_digest: r.current.content_digest ?? '',
                }
              : null
          }
          candidate={r.candidate}
          previousLabel="提交时发布"
          candidateLabel="申请发布"
          compact
        />
        <div className={reviewSummaryGridStyles}>
          <div>
            <span>内容版本</span>
            <strong className={versionTransitionStyles}>
              {r.current && (
                <>
                  <code title={r.current.version_label}>
                    {shortVersion(r.current.version_label ?? '历史版本')}
                  </code>
                  <ArrowRight size={13} />
                </>
              )}
              <code title={r.candidate.version_label}>
                {shortVersion(r.candidate.version_label)}
              </code>
            </strong>
          </div>
          <div>
            <span>分发受众</span>
            <strong>
              {r.visibility_label}
              <span className={cn(miniLabelStyles, widened ? expandedStyles : '')}>
                {
                  {
                    initial: '首次共享',
                    unchanged: '受众不变',
                    expanded: '范围扩大',
                    narrowed: '范围收窄',
                    changed: '受众调整',
                  }[change]
                }
              </span>
            </strong>
          </div>
          <div>
            <span>本次变更</span>
            <strong>
              {changed.length} 个文件{' '}
              <span className={changeSummaryStyles}>
                <i className={addedStyles}>+{stats.added}</i>
                <i className={modifiedStyles}>~{stats.modified}</i>
                <i className={removedStyles}>−{stats.removed}</i>
              </span>
            </strong>
          </div>
        </div>
        {widened && (
          <div className={reviewInlineWarningStyles}>
            <AlertTriangle size={15} />
            <span>本次扩大分发范围。即使文件未变，仍需确认来源授权和目标受众。</span>
          </div>
        )}
        {r.asset.kind === 'skill' && (
          <section className={reviewUsageStyles} aria-label="认证与使用要求">
            <div className={reviewUsageHeadingStyles}>
              <div className={reviewUsageDeclarationStyles}>
                <h3>认证与使用要求</h3>
                <span className={reviewUsageDescriptionStyles}>提交者声明：</span>
                {r.requires_api_key ? (
                  <ApiKeyBadge />
                ) : (
                  <span className={reviewUsageDescriptionStyles}>未声明需要 API Key</span>
                )}
              </div>
              <button
                type="button"
                className={cn(textBtnStyles, 'shrink-0')}
                aria-label="定位到 SKILL.md 文件预览"
                onClick={() => {
                  setSection('changes');
                  setFileFocus({ path: 'SKILL.md' });
                }}
              >
                定位到 SKILL.md
                <ArrowRight size={14} />
              </button>
            </div>
            {r.current && (
              <p className={reviewUsageDescriptionStyles}>
                上次发布声明：
                {r.current.release.requires_api_key ? '需 API Key' : '未声明需要 API Key'}
              </p>
            )}
            <p className={reviewUsageDescriptionStyles}>
              请核对 SKILL.md 及引用文件中的认证方式、配置步骤和凭据用途。 未声明 API Key
              需求不代表没有登录、OAuth 等独立认证流程；静态扫描不验证认证是否可用。
            </p>
          </section>
        )}
        <div
          className={reviewStageTabsStyles}
          role="tablist"
          aria-label="审核内容"
          onKeyDown={(event) => {
            const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
            if (!keys.includes(event.key)) return;
            event.preventDefault();
            const next =
              event.key === 'Home'
                ? 'changes'
                : event.key === 'End'
                  ? 'policy'
                  : section === 'changes'
                    ? 'policy'
                    : 'changes';
            setSection(next);
            event.currentTarget
              .querySelectorAll<HTMLButtonElement>('[role=tab]')
              ?.[next === 'changes' ? 0 : 1]?.focus();
          }}
        >
          <button
            role="tab"
            id="review-tab-changes"
            aria-controls="review-panel-changes"
            tabIndex={section === 'changes' ? 0 : -1}
            aria-selected={section === 'changes'}
            className={section === 'changes' ? selectedStyles : ''}
            onClick={() => setSection('changes')}
          >
            <GitCompareArrows size={15} />
            变更审查<span>{r.diff.length}</span>
          </button>
          <button
            role="tab"
            id="review-tab-policy"
            aria-controls="review-panel-policy"
            tabIndex={section === 'policy' ? 0 : -1}
            aria-selected={section === 'policy'}
            className={section === 'policy' ? selectedStyles : ''}
            onClick={() => setSection('policy')}
          >
            <LockKeyhole size={15} />
            发布信息与授权
          </button>
        </div>
      </section>
      {!!r.proposed_scenarios?.length && (
        <section className={nominationReviewSummaryStyles}>
          <h3>随本次发布审核的场景</h3>
          <ScenarioSummary policy={r} />
          {r.state === 'pending' && (
            <p className={subtleStyles}>批准发布后，新定义将登记到共享场景列表。</p>
          )}
        </section>
      )}
      {r.nomination && (
        <section className={nominationReviewSummaryStyles}>
          <h3>通用提名理由</h3>
          <p>{r.nomination.reason}</p>
          <span className={subtleStyles}>
            本次仅申请归入通用分类，内容版本和可见范围沿用当前发布。提名者与来源共享者均不能自审。
          </span>
        </section>
      )}
      {section === 'changes' ? (
        <div
          className={reviewEvidencePanelsStyles}
          role="tabpanel"
          id="review-panel-changes"
          aria-labelledby="review-tab-changes"
        >
          <section className={reviewRiskPanelStyles}>
            <div className={reviewRiskHeadingStyles}>
              <span className={reviewRiskStatusStyles}>
                <ShieldCheck size={17} />
                {r.scan?.state === 'passed' ? '静态检查无阻断项' : '静态检查未通过'}
              </span>
              <span>
                {important.length ? important.length + ' 项需注意' : '检查完成'} ·{' '}
                {r.scan?.ruleset_version}
              </span>
            </div>
            {important.length > 0 && (
              <div className={reviewRiskItemsStyles}>
                {important.map((f) => (
                  <div className={cn(reviewRiskItemStyles, `group/${f.severity}`)} key={f.id}>
                    <span className={riskLevelStyles}>
                      {f.severity === 'block' ? '阻断' : '需确认'}
                    </span>
                    <div>
                      <strong>
                        {f.rule_id === 'ARCHIVE_RESOURCE'
                          ? '包含未展开的归档资源'
                          : f.rule_id === 'DOWNLOAD_EXECUTE'
                            ? '存在远程下载后执行语句'
                            : f.rule_id}
                      </strong>
                      <button
                        className={riskFileLinkStyles}
                        title="在下方预览相关文件"
                        onClick={() => {
                          setFileFocus({ path: f.file });
                        }}
                      >
                        <code>
                          {f.file}:{f.line}
                        </code>
                        <ArrowUpRight size={13} />
                      </button>
                      <p>{f.evidence_summary}</p>
                      {r.accepted_warnings?.find((w) => w.finding_id === f.id) && (
                        <small>
                          已接受：
                          {r.accepted_warnings.find((w) => w.finding_id === f.id)?.reason}
                        </small>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
          {r.asset.kind === 'skill' && r.can_read_evaluation && (
            <Disclosure className={reviewRiskPanelStyles}>
              {({ isExpanded }) => (
                <>
                  <Heading level={3}>
                    <Button
                      slot="trigger"
                      className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-label font-semibold text-ink hover:bg-brand-veil focus-visible:-outline-offset-2"
                    >
                      质量评测（参考）
                      <ChevronDown size={16} className={isExpanded ? 'rotate-180' : undefined} />
                    </Button>
                  </Heading>
                  <DisclosurePanel>
                    {isExpanded && (
                      <EvaluationPanel
                        key={r.version_id}
                        kind="review"
                        requestId={r.id}
                        versionId={r.version_id}
                        refresh={refresh}
                        onEvidence={(path, line) => setFileFocus({ path, start: line, end: line })}
                      />
                    )}
                  </DisclosurePanel>
                </>
              )}
            </Disclosure>
          )}
          <FileWorkbench request={r} focus={fileFocus} />
          {infos.length > 0 && (
            <details className={scanInformationalStyles}>
              <summary>
                <Info size={14} />
                {infos.length} 项脚本与打包说明
                <ChevronDown size={13} />
              </summary>
              <div>
                {infos.map((f) => (
                  <p key={f.id}>
                    <code>{f.file}</code>
                    <span>{f.evidence_summary}</span>
                  </p>
                ))}
              </div>
            </details>
          )}
        </div>
      ) : (
        <section
          className={reviewPolicyPanelStyles}
          role="tabpanel"
          id="review-panel-policy"
          aria-labelledby="review-tab-policy"
        >
          <h3>本次共享目的</h3>
          <p>{r.source_consent.purpose}</p>
          {r.category === 'scenario' && !r.proposed_scenarios?.length && (
            <ScenarioSummary policy={r} />
          )}
          <div className={policyFactsStyles}>
            <span>
              目标分类<strong>{categoryLabel(r.category)}</strong>
            </span>
            <span>
              获批受众<strong>{r.visibility_label}</strong>
            </span>
            <span>
              授权确认时间<strong>{dateLabel(r.source_consent.confirmed_at)}</strong>
            </span>
            <span>
              服务端权限依据<strong>{r.source_consent.permission_basis}</strong>
            </span>
          </div>
          <div className={policyComparisonStyles}>
            <span>当前分发</span>
            <strong>
              {r.current
                ? r.current.visibility_label + ' · ' + categoryLabel(r.current.release.category)
                : '尚无已发布版本'}
            </strong>
            <ArrowRight size={14} />
            <span>本次申请</span>
            <strong>
              {r.visibility_label} · {categoryLabel(r.category)}
            </strong>
          </div>
          <div className={policyComparisonStyles}>
            <span>当前关键词</span>
            <strong>{r.current?.release.applies_to.keywords?.join('、') || '未设置'}</strong>
            <ArrowRight size={14} />
            <span>本次关键词</span>
            <strong>{r.applies_to.keywords?.join('、') || '未设置'}</strong>
          </div>
          <div className={digestPanelStyles}>
            <span>内容摘要</span>
            <code>{r.content_digest}</code>
            <span>审批策略摘要</span>
            <code>{r.policy_digest}</code>
          </div>
          <p className={subtleStyles}>
            授权与内容一起冻结在本次申请中。审核期间发生变化，服务器会拒绝旧决定。
          </p>
        </section>
      )}
      {r.state === 'pending' ? (
        r.can_decide ? (
          <>
            <div className={reviewDecisionDockStyles}>
              {reviewAssistant || (
                <div className="flex min-w-0 items-center gap-2.5">
                  <ShieldCheck size={18} className="shrink-0 text-brand" />
                  <span>
                    <strong className="block text-label font-medium">
                      完成本次审查后，记录决定
                    </strong>
                    <small className="text-caption text-muted-ink">
                      {important.some((f) => f.severity === 'warning')
                        ? '有风险提示需要说明接受理由'
                        : '核对内容与分发受众后即可处理'}
                    </small>
                  </span>
                </div>
              )}
              <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                {r.can_use_review_agent && warningMissing && (
                  <span
                    id="review-dock-warning"
                    className={cn(tagStyles, tagAmberStyles, 'whitespace-nowrap')}
                  >
                    <AlertTriangle size={12} />
                    告警待说明
                  </span>
                )}
                <button
                  type="button"
                  aria-haspopup="dialog"
                  aria-describedby={
                    r.can_use_review_agent && warningMissing ? 'review-dock-warning' : undefined
                  }
                  className={cn(btnStyles, btnPrimaryStyles, 'shrink-0')}
                  onClick={() => setDecisionOpen(true)}
                >
                  <CheckCheck size={15} />
                  审核决定
                </button>
              </div>
            </div>
            <Overlay
              open={decisionOpen}
              onClose={() => {
                if (!busy && !confirmAudience) setDecisionOpen(false);
              }}
              label="记录审核决定"
              variant="sheet"
            >
              <div className={reviewDecisionSheetHeaderStyles}>
                <span>
                  <CheckCheck size={18} />
                  记录审核决定
                </span>
                <button
                  aria-label="关闭审核决定"
                  className={iconBtnStyles}
                  disabled={busy}
                  onClick={() => setDecisionOpen(false)}
                >
                  <X size={20} />
                </button>
              </div>
              <section
                id="review-decision"
                className={cn(reviewDecisionPanelStyles, reviewDecisionSheetBodyStyles)}
              >
                <div className={decisionPanelHeadingStyles}>
                  <span className={decisionIconStyles}>
                    <CheckCheck size={18} />
                  </span>
                  <div>
                    <h3>{r.asset.slug}</h3>
                    <p>
                      <VersionLabel value={r.candidate.version_label} /> · {r.visibility_label} ·{' '}
                      {changed.length} 个文件变化
                    </p>
                  </div>
                </div>
                {r.can_use_review_agent && (
                  <div ref={setDecisionBriefSlot} className="mb-3 space-y-3 empty:hidden" />
                )}
                {important
                  .filter((f) => f.severity === 'warning')
                  .map((f) => (
                    <div key={f.id} className={decisionWarningStyles}>
                      <span className={riskLevelStyles}>风险确认</span>
                      <code>{f.file}</code>
                      <p>{f.evidence_summary}</p>
                      <label className={warningAcceptanceStyles}>
                        接受此项的理由
                        <textarea
                          aria-label={'接受告警 ' + f.file}
                          value={warnings[f.id] ?? ''}
                          onChange={(e) => setWarnings((v) => ({ ...v, [f.id]: e.target.value }))}
                          maxLength={2000}
                          placeholder="核对来源和用途后，记录接受理由；若无法接受，请退回修改。"
                        />
                      </label>
                    </div>
                  ))}
                <label className={cn(checkLabelStyles, reviewAcknowledgementStyles)}>
                  <input
                    type="checkbox"
                    checked={accepted}
                    onChange={(e) => setAccepted(e.target.checked)}
                  />
                  <span>
                    {r.asset.kind === 'skill'
                      ? '我已核对变更摘要、相关内容、认证与使用要求及分发受众，并完成本次审查。'
                      : '我已核对变更摘要、相关内容与分发受众，并完成本次审查。'}
                  </span>
                </label>
                <label className={reviewCommentLabelStyles} htmlFor="review-comment">
                  审核意见 <small>退回必填</small>
                </label>
                <textarea
                  id="review-comment"
                  aria-label="审核意见"
                  value={comment}
                  onChange={(e) => setDraft({ ...draft, comment: e.target.value })}
                  maxLength={4000}
                  placeholder="记录你的判断；如需退回，请说明具体问题和修改建议。"
                />
                {r.can_audit_version && advice && (
                  <div className="space-y-1 text-caption text-muted-ink" aria-live="polite">
                    {cited ? (
                      '已引用你采纳的版本审计建议。请核对本次分发范围后再提交决定。'
                    ) : (
                      <>
                        <span>
                          {comment.trim()
                            ? '已保留你填写的审核意见。'
                            : '这份版本审计已有采纳建议。'}
                        </span>
                        <p className="whitespace-pre-wrap break-words">{advice.text}</p>
                        <button
                          type="button"
                          className={textBtnStyles}
                          disabled={!withAdvice || withAdvice.length > 4000}
                          onClick={() => {
                            if (withAdvice && withAdvice.length <= 4000)
                              setDraft({ ...draft, comment: withAdvice });
                          }}
                        >
                          {comment.trim() ? '追加审计建议' : '引用审计建议'}
                        </button>
                        {withAdvice && withAdvice.length > 4000 && (
                          <p>追加后超过 4000 字，请先缩短审核意见。</p>
                        )}
                      </>
                    )}
                  </div>
                )}
                {error && !confirmAudience && <Message error>{error}</Message>}
                <div className={decisionPanelFooterStyles}>
                  <span>
                    {warningMissing
                      ? '还有告警需要填写接受理由'
                      : !accepted
                        ? '完成审查后勾选确认，即可通过'
                        : '通过后生成不可变发布记录'}
                  </span>
                  <div>
                    <button className={btnStyles} disabled={busy} onClick={() => decide('reject')}>
                      <CornerUpLeft size={15} />
                      退回修改
                    </button>
                    <Submit
                      busy={busy}
                      disabled={!accepted || warningMissing || r.scan?.state !== 'passed'}
                      onClick={() => {
                        if (me && !isInAudience(r.distribution.audience, me)) {
                          setError('');
                          setConfirmAudience(true);
                        } else {
                          void decide('approve');
                        }
                      }}
                    >
                      <Check size={16} />
                      通过并发布
                    </Submit>
                  </div>
                </div>
              </section>
              <Overlay
                open={confirmAudience}
                onClose={closeAudienceConfirmation}
                label="确认分发范围"
                variant="showcase"
              >
                <div className={reviewAudienceConfirmationStyles}>
                  <div className="space-y-4 p-4 sm:space-y-5 sm:p-6">
                    <div>
                      <h2 className="text-section leading-snug font-semibold">确认分发范围</h2>
                      <p className="mt-1.5 text-body leading-relaxed text-muted-ink">
                        你不在本次分发受众中。
                      </p>
                    </div>
                    <div className="overflow-hidden rounded-xl border border-line bg-page">
                      <div className="flex items-start gap-3 p-4">
                        <span
                          className="grid size-9 shrink-0 place-items-center rounded-lg border border-line bg-paper"
                          aria-hidden="true"
                        >
                          <Glyph seed={r.candidate.content_digest} kind={r.asset.kind} size={24} />
                        </span>
                        <div className="min-w-0 [overflow-wrap:anywhere]">
                          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                            <strong className="min-w-0 font-mono text-[length:14px] font-semibold">
                              {r.asset.slug}
                            </strong>
                            <span className="min-w-0 rounded-md border border-line bg-paper px-1.5 py-0.5 font-mono text-caption text-muted-ink">
                              <VersionLabel value={r.candidate.version_label} />
                            </span>
                          </div>
                          <p className="mt-1.5 line-clamp-3 text-body leading-relaxed text-muted-ink">
                            {r.candidate.metadata.description}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-start gap-3 border-t border-line bg-brand-soft/45 p-4">
                        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-paper text-brand">
                          <Users size={17} aria-hidden="true" />
                        </span>
                        <dl className="min-w-0 [overflow-wrap:anywhere]">
                          <dt className="text-caption text-muted-ink">分发受众</dt>
                          <dd className="mt-0.5 text-body font-semibold">{r.visibility_label}</dd>
                          <dt className="mt-2.5 text-caption text-muted-ink">本次共享目的</dt>
                          <dd className="mt-0.5 line-clamp-2 text-body leading-relaxed text-muted-ink">
                            {r.source_consent.purpose}
                          </dd>
                        </dl>
                      </div>
                    </div>
                  </div>
                  <div className={reviewAudienceConfirmationFooterStyles}>
                    {error && (
                      <Message error className="mb-3">
                        {error}
                      </Message>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
                      <p className="min-w-0 flex-1 basis-36 text-caption leading-relaxed text-muted-ink">
                        确认后按上方范围发布，并保留审核记录。
                      </p>
                      <div className="ml-auto flex flex-wrap justify-end gap-2.5 max-[420px]:w-full max-[420px]:[&>button]:min-h-11 max-[420px]:[&>button]:flex-1">
                        <button
                          type="button"
                          className={btnStyles}
                          onClick={closeAudienceConfirmation}
                          disabled={busy}
                        >
                          返回核对
                        </button>
                        <Submit type="button" busy={busy} onClick={() => decide('approve')}>
                          确认通过并发布
                        </Submit>
                      </div>
                    </div>
                  </div>
                </div>
              </Overlay>
            </Overlay>
          </>
        ) : (
          <div className={reviewViewOnlyStyles}>
            <LockKeyhole size={17} />
            <div>
              <strong>
                {needsResubmission
                  ? '申请的审核依据已失效'
                  : selfReview
                    ? '等待另一位审核者'
                    : '当前申请仅可查看'}
              </strong>
              <p>
                {needsResubmission
                  ? r.scan && r.ruleset_current === false
                    ? '扫描规则已更新，不能用旧扫描继续审核。'
                    : '内容、来源或发布基线已变化，不能继续审核。'
                  : selfReview
                    ? '这是你的提交，平台要求独立人工审核。'
                    : reviewScopeNotices[
                        requiredReview.kind === 'platform'
                          ? requiredReview.reasons[0]
                          : requiredReview.kind
                      ]}
              </p>
              {!needsResubmission && (
                <ReviewerList path={`/api/publication-requests/${r.id}/reviewers`} />
              )}
              {needsResubmission && (
                <p>
                  {submittedHere && canOpenIntake
                    ? '请撤回旧申请，再从原接收记录核对后重新提交。'
                    : submittedHere
                      ? '你可以撤回；需要重新校验时请联系资产维护者。'
                      : '请由提交者处理旧申请。'}
                </p>
              )}
              {submittedHere && (
                <button
                  type="button"
                  className={textBtnStyles}
                  disabled={busy}
                  onClick={withdrawRequest}
                >
                  {r.nomination ? '撤回提名' : '撤回申请'}
                </button>
              )}
              {error && <Message error>{error}</Message>}
            </div>
          </div>
        )
      ) : (
        <section className={reviewRecordStyles}>
          <CheckCheck size={18} />
          <div>
            <strong>此申请{stateLabel(r.state)}</strong>
            <p>{r.decision_reason || '本次审核记录已保留。'}</p>
          </div>
        </section>
      )}
      {!r.can_decide && reviewAssistant}
    </>
  );
}
