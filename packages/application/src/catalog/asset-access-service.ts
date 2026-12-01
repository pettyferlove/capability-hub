import type { Policy } from '@capability-hub/domain/policy';
import type { Principal } from '@capability-hub/domain/identity';
import type {
  AssetRecord,
  PublicationRequestRecord,
  ReleaseRecord,
  SourceRecord,
  VersionRecord,
} from '@capability-hub/domain/models';
import type { RecordStore } from '../ports/index.js';
import { someAsync } from '@capability-hub/domain/async';
import { fail, HubError, notFound } from '@capability-hub/domain/errors';
import { has } from '@capability-hub/domain/rbac';
import type { IdentityService } from '../identity/identity-service.js';

type PermissionScope = NonNullable<Parameters<typeof has>[2]>;

/** 决定审核范围的申请字段；已提交申请与提交前草稿共用。 */
export interface ReviewTarget {
  category: Policy['category'];
  scenario_ids: readonly string[];
  /** 申请随附新场景定义。 */
  proposed: boolean;
  audience: readonly string[];
}

/** 已提交申请按冻结策略取审核目标；新场景定义只影响是否需要全局授权。 */
export function reviewTarget(request: PublicationRequestRecord): ReviewTarget {
  return {
    category: request.category,
    scenario_ids: request.scenario_ids,
    proposed: !!request.proposed_scenarios?.length,
    audience: request.distribution.audience,
  };
}

/** 维护、审查和分发权限独立判断；历史版本同时受当前发布与原发布受众约束。 */
export class AssetAccessService {
  constructor(
    private readonly store: RecordStore,
    private readonly identity: IdentityService,
  ) {}
  /**
   * 兼容内部 id 与对外 slug 两种寻址，使公开链接与后台入口共用同一定位逻辑；
   * 不存在时抛 404/`NOT_FOUND`。
   */
  async getAsset(id: string) {
    const a = (await this.store.get('assets', id)) ?? (await this.store.find('assets', 'slug', id));
    if (!a) notFound();
    return a;
  }
  /**
   * RBAC 判定作用域的唯一来源：只含所属团队、来源与资产三个维度，
   * 调用方不应自行拼装作用域，否则权限名与作用域组合会漂移。
   */
  assetContext(a: AssetRecord) {
    return { team: a.owner_group_id, source: a.source_id, asset: a.id };
  }
  /** 非抛出版本，供呈现层决定是否显示管理入口；写操作必须改用 {@link requireMaintenance}。 */
  canMaintain(principal: Principal, asset: AssetRecord) {
    return has(principal, 'asset:maintain', this.assetContext(asset));
  }
  /** 要求 `asset:maintain`，作用域取自资产的团队/来源，不满足抛 403/`FORBIDDEN`。 */
  requireMaintenance(principal: Principal, asset: AssetRecord) {
    if (!this.canMaintain(principal, asset)) fail(403, 'FORBIDDEN', '无资产维护权限');
  }
  /** 重复上传与重扫可能尚未写回 version_id，清理与处理中检查仍须覆盖这些接收。 */
  async intakesForVersion(version: VersionRecord) {
    const intakes = await this.store.where('intakes', 'asset_id', version.asset_id);
    const ids = new Set([
      version.intake_id,
      ...intakes
        .filter(
          (intake) =>
            intake.version_id === version.id ||
            (!intake.version_id && intake.version_label === version.version_label),
        )
        .map((intake) => intake.id),
    ]);
    let size: number;
    do {
      size = ids.size;
      for (const intake of intakes)
        if (intake.rescan_of && ids.has(intake.rescan_of)) ids.add(intake.id);
    } while (ids.size !== size);
    return intakes.filter((intake) => ids.has(intake.id));
  }
  /** 删除资格按正式发布历史判定；展示与写入共用原因，写入仍须在事务中重查。 */
  async deleteBlockReason(principal: Principal, asset: AssetRecord, version?: VersionRecord) {
    if (!this.canMaintain(principal, asset)) return '无资源维护权限';
    if (asset.lifecycle === 'blocked') return '资源已封禁，请先解除封禁';
    if (
      await this.store.find(
        'releases',
        version ? 'version_id' : 'asset_id',
        version?.id ?? asset.id,
      )
    )
      return version
        ? '该版本曾正式发布，只允许撤销'
        : '资源存在正式发布历史，可单独清理未发布版本';
    const source = await this.store.get('sources', asset.source_id);
    if (!source || source.state === 'blocked' || source.distribution_revoked_at)
      return '来源不可用或分发授权已撤销';
    const bindings = await this.store.where('bindings', 'asset_id', asset.id);
    if (!version)
      for (const binding of bindings) {
        const boundSource = await this.store.get('sources', binding.source_id);
        if (
          !boundSource ||
          !has(principal, 'source:manage', {
            source: boundSource.id,
            team: boundSource.owner_group_id,
          })
        )
          return '删除资源及其同步绑定需要来源管理权限';
      }
    const requests = await this.store.where(
      'requests',
      version ? 'version_id' : 'asset_id',
      version?.id ?? asset.id,
    );
    if (requests.some((request) => request.state === 'pending')) return '请先撤回待审核申请';
    if (requests.some((request) => request.state === 'approved')) return '已审核发布的记录必须保留';
    const intakes = version
      ? await this.intakesForVersion(version)
      : await this.store.where('intakes', 'asset_id', asset.id);
    if (
      intakes.some((intake) => !['ready', 'failed', 'cancelled'].includes(intake.state)) ||
      (await someAsync(
        [
          ...new Set([
            source.id,
            ...bindings.map((binding) => binding.source_id),
            ...intakes.map((intake) => intake.id),
          ]),
        ],
        async (id) =>
          (await this.store.where('jobs', 'aggregate_id', id)).some((job) =>
            ['queued', 'running'].includes(job.state),
          ),
      ))
    )
      return '接收、扫描或来源同步仍在处理中，请等待结束';
    return null;
  }
  /** 要求 `source:manage`（作用域 `{ team, source }`），与资产维护权限互不替代；不满足抛 403。 */
  requireSourceManagement(principal: Principal, s: SourceRecord) {
    this.identity.require(principal, 'source:manage', { team: s.owner_group_id, source: s.id });
  }
  /**
   * 审核分团队、平台两级，返回可选的作用域组，任一组的作用域都持有 `review:decide` 即可审核。
   * 通用类别、新场景定义、公开、所有登录用户或含其他团队、指定成员的受众只认全局授权；其余按资产
   * 所属团队、来源或资产匹配，场景类别另接受覆盖全部 `scenario_ids` 的场景授权。平台绑定匹配任何
   * 作用域。网页 `features/review/review-scope.ts` 按同一规则生成提示，两处须同步修改。
   */
  reviewScopes(target: ReviewTarget, a: AssetRecord): PermissionScope[][] {
    if (
      target.category === 'general' ||
      target.proposed ||
      target.audience.includes('public') ||
      target.audience.includes('organization') ||
      target.audience.some((id) => id !== `group:${a.owner_group_id}`)
    )
      return [[{}]];
    const team = [this.assetContext(a)];
    return target.category === 'scenario' && target.scenario_ids.length
      ? [team, target.scenario_ids.map((scenario) => ({ scenario }))]
      : [team];
  }
  /** `additionalPermission` 须与 `review:decide` 在同一作用域组内满足。 */
  async canReview(
    principal: Principal,
    request: PublicationRequestRecord,
    additionalPermission?: 'ai:execute',
  ) {
    const a = await this.getAsset(request.asset_id);
    return this.reviewScopes(reviewTarget(request), a).some((scopes) =>
      scopes.every(
        (scope) =>
          has(principal, 'review:decide', scope) &&
          (!additionalPermission || has(principal, additionalPermission, scope)),
      ),
    );
  }
  /**
   * 能决定审核目标的有效账号，与 {@link canReview} 共用作用域并按用户名排序；
   * `excluded` 是不得自审的账号。名单只作展示，不构成指派，决定时仍按当前授权校验。
   */
  async reviewers(target: ReviewTarget, a: AssetRecord, excluded: readonly string[]) {
    const users = await this.identity.usersWithPermission(
      'review:decide',
      this.reviewScopes(target, a),
    );
    return users
      .filter(({ id }) => !excluded.includes(id))
      .map(({ id, display_name, username }) => ({ id, display_name, username }));
  }
  /**
   * 候选内容只对维护者或该版本待审请求的审查者可见，否则抛 403/`FORBIDDEN`；
   * 成功读取记 `content.management_read`；仅复查权限时显式传入 `false`。
   */
  async requireCandidateAccess(
    principal: Principal,
    version: VersionRecord,
    audit: Record<string, unknown> | false = {},
  ) {
    const a = await this.getAsset(version.asset_id);
    if (
      !this.canMaintain(principal, a) &&
      !(await someAsync(
        await this.store.all('requests'),
        async (r) =>
          r.asset_id === a.id &&
          r.version_id === version.id &&
          (await this.canReview(principal, r)),
      ))
    )
      fail(403, 'FORBIDDEN', '无候选内容审查权限');
    if (audit)
      await this.store.audit(principal.id, 'content.management_read', version.id, '', audit);
  }
  /**
   * 仅 `approved_audience` 模式需要匹配；来源被屏蔽或分发已被撤销时一律不匹配，
   * `public` 无需身份，`organization`/`principal:`/`group:` 前缀分别对应登录态与成员归属。
   */
  async matchesAudience(p: Principal | null, release: ReleaseRecord) {
    if (release.distribution.mode !== 'approved_audience') return false;
    const s = await this.store.get('sources', release.policy_source_id);
    if (!s || s.state === 'blocked' || s.distribution_revoked_at) return false;
    if (release.distribution.audience.includes('public')) return true;
    if (!p?.active) return false;
    return release.distribution.audience.some(
      (id: string) =>
        id === 'organization' ||
        id === `principal:${p.id}` ||
        p.groups.some((g) => id === `group:${g}`),
    );
  }
  /** 取该版本 `release_seq` 最大的发布；版本从未发布时返回 `undefined`，调用方须自行判空。 */
  async latestReleaseForVersion(version: VersionRecord) {
    return (await this.store.where('releases', 'version_id', version.id)).sort(
      (a, b) => b.release_seq - a.release_seq,
    )[0];
  }
  /**
   * 读权限同时受当前发布与该版本原发布受众约束，任何一侧失效即不可读；
   * 停用账户、资产 `blocked`、版本非 `released` 直接拒绝，不写审计。
   */
  async canRead(p: Principal | null, asset: AssetRecord, version: VersionRecord) {
    if ((p && !p.active) || asset.lifecycle === 'blocked' || version.availability !== 'released')
      return false;
    const current = await this.store.get('releases', asset.current_release_id ?? '');
    const resolved = await this.latestReleaseForVersion(version);
    return (
      !!current &&
      !!resolved &&
      (await this.matchesAudience(p, current)) &&
      (await this.matchesAudience(p, resolved))
    );
  }
  /** 以当前发布限制受众；撤销其内容不会把发布指针或受众退回历史。 */
  async latestReadablePublication(p: Principal | null, asset: AssetRecord) {
    if ((p && !p.active) || asset.lifecycle === 'blocked') return null;
    const current = await this.store.get('releases', asset.current_release_id);
    if (!current || !(await this.matchesAudience(p, current))) return null;
    const version = await this.store.get('versions', current.version_id);
    if (version?.availability === 'released') return { release: current, version };

    // 同一版本只按其最近一次发布授权，不能通过旧发布放宽受众。
    const seen = new Set([current.version_id]);
    const releases = await this.store.where('releases', 'asset_id', asset.id);
    for (const release of releases.sort((a, b) => b.release_seq - a.release_seq)) {
      if (seen.has(release.version_id)) continue;
      seen.add(release.version_id);
      const candidate = await this.store.get('versions', release.version_id);
      if (candidate?.availability === 'released' && (await this.matchesAudience(p, release)))
        return { release, version: candidate };
    }
    return null;
  }
  async latestReadableRelease(p: Principal | null, asset: AssetRecord) {
    const latest = await this.latestReadablePublication(p, asset);
    if (!latest) return null;
    return {
      version_id: latest.version.id,
      version_label: latest.version.version_label,
      published_at: latest.release.published_at,
    };
  }
  async readableReplacement(p: Principal | null, asset: AssetRecord) {
    if (!asset.replacement_asset_id) return null;
    try {
      return (await this.requirePublishedAsset(p, asset.replacement_asset_id)).asset;
    } catch (error) {
      if (error instanceof HubError && error.code === 'NOT_FOUND') return null;
      throw error;
    }
  }
  async versionNotice(p: Principal | null, asset: AssetRecord, versionId: string) {
    const latest = await this.latestReadableRelease(p, asset);
    const replacement = await this.readableReplacement(p, asset);
    return {
      latest_release: latest,
      is_latest: latest?.version_id === versionId,
      lifecycle: asset.lifecycle,
      deprecation_reason: asset.lifecycle === 'deprecated' ? (asset.deprecation_reason ?? '') : '',
      replacement_asset_slug: replacement?.slug ?? null,
    };
  }
  /** 版本不存在与不可读统一抛 404/`NOT_FOUND`，避免泄露未发布版本的存在性。 */
  async requireReadableVersion(p: Principal | null, id: string) {
    const v = await this.store.get('versions', id);
    if (!v || !(await this.canRead(p, await this.getAsset(v.asset_id), v))) notFound();
    return v;
  }
  /**
   * 公开路由的寻址方式：以 slug 定位资产并以 `version_label` 定位版本，
   * 再按匿名受众校验，任一步不匹配抛 404，不区分「不存在」与「无权」。
   */
  async requirePublicVersion(kind: 'skill' | 'mcp', slug: string, label: string) {
    const asset = await this.store.find('assets', 'slug', slug);
    if (!asset || asset.kind !== kind) notFound();
    const version = (await this.store.where('versions', 'asset_id', asset.id)).find(
      (version) => version.version_label === label,
    );
    if (!version) notFound();
    return await this.requireReadableVersion(null, version.id);
  }
  /**
   * 面向界面的受众文案，已删除的受众回落为「已移除受众」而不报错，
   * 因此该结果只用于展示，不能反向作为权限判定依据。
   */
  async formatVisibility(distribution: Policy['distribution']) {
    return (
      await Promise.all(
        distribution.audience.map(async (id: string) => {
          if (id === 'public') return '公开';
          if (id === 'organization') return '所有登录用户';
          const [kind, value] = id.split(':');
          return (
            (kind === 'group'
              ? (await this.store.get('groups', value))?.name
              : (await this.store.get('users', value))?.display_name) ?? '已移除受众'
          );
        }),
      )
    ).join('、');
  }
  /** 一次性解析「资产 + 当前发布 + 可读版本」三元组；缺发布或版本不可读均抛 404。 */
  async requirePublishedAsset(principal: Principal | null, id: string) {
    const asset = await this.getAsset(id);
    const release = await this.store.get('releases', asset.current_release_id);
    if (!release) notFound();
    const version = await this.requireReadableVersion(principal, release.version_id);
    return { asset, release, version };
  }
  /** 目录列表的过滤谓词：无当前发布或不可读即隐藏；非抛出，不要用于写路径授权。 */
  async canViewCatalog(principal: Principal, asset: AssetRecord) {
    const release = await this.store.get('releases', asset.current_release_id);
    const version = release && (await this.store.get('versions', release.version_id));
    return !!version && (await this.canRead(principal, asset, version));
  }
}
