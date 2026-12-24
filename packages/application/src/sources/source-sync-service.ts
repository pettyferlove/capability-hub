import type {
  GitSourceRecord,
  IntakeRecord,
  JobRecord,
  SyncTargetResult,
} from '@capability-hub/domain/models';
import { contentScanRuleset } from '@capability-hub/domain/content';
import { fail, HubError, notFound } from '@capability-hub/domain/errors';
import { randomUUID } from 'node:crypto';
import type { ApplicationContext } from '../shared/application-context.js';
import type { AssetAccessService } from '../catalog/asset-access-service.js';
import type { GitCredentialService } from '../credentials/git-credential-service.js';
import type { GitRepository } from '../ports/index.js';
import type { JobQueue } from '../jobs/job-queue.js';
import type { IntakeProcessor } from '../intake/intake-processor.js';

const gitAuthenticationErrors = new Set([
  'GIT_AUTH_ERROR',
  'CREDENTIAL_UNAVAILABLE',
  'CREDENTIAL_MISMATCH',
  'CREDENTIAL_DECRYPTION',
  'SSH_CREDENTIAL_REQUIRED',
]);

/** 只有由目标内容、配置及扫描规则决定的失败才是可复用证据。 */
const contentFailures: Record<string, true> = {
  TARGET_MISSING: true,
  GIT_PATH_ENCODING: true,
  GIT_TREE: true,
  GIT_ENTRY_TYPE: true,
  GIT_SIZE: true,
  PACKAGE_LIMIT: true,
  UNSAFE_PATH: true,
  RESERVED_PATH: true,
  PATH_COLLISION: true,
  SKILL_SIZE: true,
  SKILL_REQUIRED: true,
  SKILL_FRONTMATTER: true,
  SKILL_YAML: true,
  SKILL_NAME: true,
  SKILL_DESCRIPTION: true,
  JSON_SIZE: true,
  JSON_DEPTH: true,
  JSON_INVALID: true,
  JSON_DUPLICATE: true,
  MCP_ROOT: true,
  MCP_SCHEMA: true,
  MCP_URL: true,
  MCP_OPTIONS: true,
  MUTABLE_VERSION: true,
};

function reusableResult(intake: IntakeRecord, blocked: boolean) {
  if (blocked) return intake.state === 'failed' && intake.error_code === 'ASSET_BLOCKED';
  return (
    intake.state === 'ready' ||
    (intake.state === 'failed' &&
      !intake.retryable &&
      Object.hasOwn(contentFailures, intake.error_code ?? ''))
  );
}

/** 凭据状态决定本次读取是否有效，不能作为提交内容的失败证据复用。 */
function invalidatesGitSnapshot(code: string | null | undefined) {
  return code === 'CREDENTIAL_CHANGED' || gitAuthenticationErrors.has(code ?? '');
}

/** 固定 Git 提交、凭据修订和租约后，逐目标生成接收证据。 */
export class SourceSyncService {
  constructor(
    private readonly context: ApplicationContext,
    private readonly assets: AssetAccessService,
    private readonly processor: IntakeProcessor,
    private readonly jobs: JobQueue,
    private readonly git: GitRepository,
    private readonly credentials: GitCredentialService,
  ) {}
  private get store() {
    return this.context.store;
  }
  private async getSourceRecord(id: string): Promise<GitSourceRecord> {
    const source = await this.store.get('sources', id);
    if (!source || source.kind !== 'git') notFound();
    return source;
  }
  /** 当前租约还未创建接收；同一作业的未完成记录属于前一次尝试。 */
  private async cancelInterruptedIntakes(job: Extract<JobRecord, { kind: 'source_sync' }>) {
    await this.jobs.withLease(job, async () => {
      for (const intake of await this.store.where('intakes', 'source_id', job.aggregate_id)) {
        if (
          !intake.source_sync_job_id ||
          intake.rescan_of ||
          !['received', 'fetching', 'scanning'].includes(intake.state)
        )
          continue;
        if (intake.source_sync_job_id !== job.id) {
          const owner = await this.store.get('jobs', intake.source_sync_job_id);
          if (owner?.state === 'running' || owner?.state === 'queued') continue;
        }
        await this.store.put('intakes', {
          ...intake,
          state: 'cancelled',
          phase: '已取消',
          error_code: 'LEASE_LOST',
          error_message: '前次同步已中断',
          finished_at: new Date().toISOString(),
          retryable: false,
        });
      }
    });
  }
  /**
   * 执行 `source_sync` 作业：固定 Git 提交与凭据修订后，对冻结时启用的每个目标
   * 核对目标指纹。目标、来源修订和扫描规则未变时，复用上次成功接收或确定的内容失败
   * （`reused: true`），不因其他目标的提交而重扫。封禁目标
   * 不读取内容，只复用目标未变的封禁拒绝。所有写入都经 {@link JobQueue.withLease} 完成，
   * 租约丢失 → 409 `LEASE_LOST`。前置条件不满足 → 409 `SOURCE_CONFIG_CHANGED`
   * （来源暂停/封锁或 revision 与作业输入不符）或 409 `JOB_INPUT_INVALID`（缺
   * `requested_by`）；同步途中凭据 revision 与 snapshot 不一致 → 409
   * `CREDENTIAL_CHANGED`。凭据失效终止当前批次；内容失败按目标记录，其余目标继续。
   * 凭据恢复后先将来源置 `active` 再接收目标。批次完成写
   * `last_success_at`、清 `last_error_code` 并延后 5 分钟轮询，同时按 `TARGET_MISSING` 维护资产
   * `source_missing_at`。外层错误才把来源标记失败：认证类错误置 `auth_error`，其余
   * 只记 `last_error_code`；错误一律重新抛出，`snapshot` 在 finally 中关闭。
   */
  async process(job: Extract<JobRecord, { kind: 'source_sync' }>) {
    await this.cancelInterruptedIntakes(job);
    const source = await this.getSourceRecord(job.aggregate_id);
    if (
      source.state === 'paused' ||
      source.state === 'blocked' ||
      source.distribution_revoked_at ||
      source.revision !== job.input.source_revision
    )
      fail(409, 'SOURCE_CONFIG_CHANGED', '来源配置已变化');
    if (!job.input.requested_by) fail(409, 'JOB_INPUT_INVALID', '同步作业缺少发起人');
    const frozen = (await this.store.where('bindings', 'source_id', source.id)).filter(
      (b) => !b.retired_at && b.enabled,
    );
    let snapshot: Awaited<ReturnType<typeof this.git.snapshot>> | undefined;
    try {
      snapshot = await this.git.snapshot(source);
      const checkCredential = async () => {
        if (
          snapshot?.credential_revision !== undefined &&
          (await this.credentials.active(source.credential_ref!)).revision !==
            snapshot.credential_revision
        )
          fail(409, 'CREDENTIAL_CHANGED', 'Git 凭据已变化，请重新同步');
      };
      const commit = snapshot.commit;
      const fingerprints = await snapshot.fingerprints(frozen.map(({ path }) => path));
      const generation = await this.jobs.withLease(job, async () => {
        await checkCredential();
        const latest = await this.getSourceRecord(source.id);
        if (latest.revision !== source.revision)
          fail(409, 'SOURCE_CONFIG_CHANGED', '来源配置已变化');
        const gen =
          latest.last_observed_commit === commit &&
          latest.last_observed_revision === source.revision
            ? latest.generation
            : latest.generation + 1;
        await this.store.put('sources', {
          ...latest,
          ...(latest.state === 'auth_error' ? { state: 'active', last_error_code: null } : {}),
          generation: gen,
          last_observed_commit: commit,
          last_observed_revision: source.revision,
        });
        return gen;
      });
      const results: SyncTargetResult[] = [];
      for (const binding of frozen) {
        const fingerprint = fingerprints.get(binding.path) ?? null;
        const { intake, kind, reused } = await this.jobs.withLease(job, async () => {
          await checkCredential();
          const asset = await this.assets.getAsset(binding.asset_id);
          const blocked = asset.lifecycle === 'blocked';
          // 只比较最近一次接收。回退到历史内容、删除后恢复都属于变化。
          const previous = await this.store.get('intakes', binding.last_intake_id);
          if (
            previous?.binding_id === binding.id &&
            previous.source_revision === source.revision &&
            previous.processing_ruleset === contentScanRuleset &&
            (previous.git_fingerprint === undefined
              ? previous.origin_commit === commit
              : previous.git_fingerprint === fingerprint) &&
            reusableResult(previous, blocked)
          ) {
            if (previous.git_fingerprint === undefined)
              await this.store.put('intakes', { ...previous, git_fingerprint: fingerprint });
            return { intake: previous, kind: asset.kind, reused: true };
          }
          const current = await this.getSourceRecord(source.id);
          if (current.revision !== source.revision)
            fail(409, 'SOURCE_CONFIG_CHANGED', '来源配置已变化');
          if (current.generation !== generation)
            fail(409, 'SOURCE_GENERATION_CHANGED', '较新的同步已开始');
          const now = new Date().toISOString();
          const created = await this.store.insert('intakes', {
            id: randomUUID(),
            source_id: source.id,
            binding_id: binding.id,
            source_sync_job_id: job.id,
            asset_id: asset.id,
            requested_by: job.input.requested_by,
            origin_ref: source.branch,
            origin_commit: commit,
            origin_path: binding.path,
            git_fingerprint: fingerprint,
            source_revision: source.revision,
            source_generation: generation,
            version_label: `git.${commit}.s${source.id}.r${source.revision}`,
            state: blocked ? 'failed' : 'fetching',
            phase: blocked ? '处理失败' : '读取固定提交',
            progress: [{ step: blocked ? 'received' : 'fetching', started_at: now }],
            processing_ruleset: contentScanRuleset,
            created_at: now,
            ...(blocked && {
              error_code: 'ASSET_BLOCKED',
              error_message: '资产已封禁',
              retryable: false,
              finished_at: now,
            }),
          });
          await this.store.put('bindings', { ...binding, last_intake_id: created.id });
          return { intake: created, kind: asset.kind, reused: false };
        });
        if (reused || intake.state === 'failed') {
          results.push({
            id: binding.id,
            binding_id: binding.id,
            intake_id: intake.id,
            state: intake.state,
            version_id: intake.version_id,
            error_code: intake.error_code ?? null,
            ...(reused && { reused: true }),
          });
          continue;
        }
        try {
          const files = await snapshot.read(binding.path, kind);
          await checkCredential();
          if ((await this.assets.getAsset(binding.asset_id)).lifecycle === 'blocked')
            fail(409, 'ASSET_BLOCKED', '资产已封禁');
          const result = await this.processor.process(intake, job, files, checkCredential);
          results.push({
            id: binding.id,
            binding_id: binding.id,
            intake_id: intake.id,
            state: result.state,
            version_id: result.version_id,
            error_code: result.error_code ?? null,
          });
        } catch (e) {
          const error =
            e instanceof HubError
              ? e
              : new HubError(
                  500,
                  'INTAKE_PROCESSING_FAILED',
                  '目标暂时无法处理，请重新同步',
                  {},
                  true,
                );
          const snapshotInvalid = invalidatesGitSnapshot(error.code);
          const state =
            snapshotInvalid || error.code === 'SOURCE_CONFIG_CHANGED' ? 'cancelled' : 'failed';
          await this.jobs.withLease(job, async () => {
            await this.store.put('intakes', {
              ...(await this.store.get('intakes', intake.id))!,
              state,
              phase: state === 'cancelled' ? '已取消' : '处理失败',
              error_code: error.code,
              error_message: error.message,
              retryable: error.retryable,
              finished_at: new Date().toISOString(),
            });
          });
          if (snapshotInvalid) throw error;
          results.push({
            id: binding.id,
            binding_id: binding.id,
            intake_id: intake.id,
            state,
            error_code: error.code,
          });
        }
      }
      await this.jobs.withLease(job, async (currentJob) => {
        const current = await this.getSourceRecord(source.id);
        await checkCredential();
        if (current.revision !== source.revision)
          fail(409, 'SOURCE_CONFIG_CHANGED', '来源配置已变化');
        if (current.generation !== generation)
          fail(409, 'SOURCE_GENERATION_CHANGED', '较新的同步已开始');
        await this.store.put('sources', {
          ...current,
          state: 'active',
          last_success_at: new Date().toISOString(),
          last_error_code: null,
          next_poll_at: Date.now() + 300000,
        });
        for (const [index, result] of results.entries()) {
          if (result.error_code && result.error_code !== 'TARGET_MISSING') continue;
          const asset = await this.assets.getAsset(frozen[index].asset_id);
          if (result.error_code === 'TARGET_MISSING' && !asset.source_missing_at)
            await this.store.put('assets', {
              ...asset,
              source_missing_at: new Date().toISOString(),
            });
          else if (!result.error_code && asset.source_missing_at)
            await this.store.put('assets', { ...asset, source_missing_at: null });
        }
        await this.store.put('jobs', {
          ...currentJob,
          result: { origin_commit: commit, source_revision: source.revision, targets: results },
        });
      });
      return { origin_commit: commit, targets: results };
    } catch (e) {
      const error =
        e instanceof HubError
          ? e
          : new HubError(500, 'SOURCE_SYNC_FAILED', '来源同步暂时失败', {}, true);
      await this.jobs.withLease(job, async () => {
        const current = await this.getSourceRecord(source.id);
        if (current.revision === source.revision)
          await this.store.put('sources', {
            ...current,
            ...(gitAuthenticationErrors.has(error.code) ? { state: 'auth_error' } : {}),
            last_error_code: error.code ?? 'GIT_FETCH_FAILED',
            next_poll_at: Date.now() + 300000,
          });
      });
      throw error;
    } finally {
      await snapshot?.close();
    }
  }
}
