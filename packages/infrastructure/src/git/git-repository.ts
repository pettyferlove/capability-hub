import type { GitSourceRecord } from '@capability-hub/domain/models';
import type { ContentFile } from '@capability-hub/domain/content';
import { sha256 } from '@capability-hub/domain/canonical';
import { fail, HubError } from '@capability-hub/domain/errors';
import { executableText } from '@capability-hub/domain/files';
import { safePath } from '@capability-hub/domain/paths';
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  GitCredentialResolver,
  GitRepository,
  GitDestination,
  GitSnapshot,
} from '@capability-hub/application/ports';
import { basicGitCredentials } from './basic-credentials.js';
import { isRestrictedGitAddress } from './network-policy.js';
import { sshAskpassPath } from '../security/ssh-askpass.js';

/** {@link GitRepository} 端口的运行配置；域名与私网例外均由管理员配置，不在请求里传入。 */
export interface GitRepositoryOptions {
  /** 拉取时使用的临时目录父路径；`init`/`fetch` 的 `HOME` 也指向它，不读系统或全局 git 配置。 */
  dataDir: string;
  /** `hostname` 允许列表（精确匹配）；不在列表内抛 422 `GIT_HOST_DENIED`。 */
  gitHosts: readonly string[];
  /** 允许解析到内网地址的主机名，仅此类可绕过 {@link isRestrictedGitAddress} 的私网拦截。 */
  privateGitHosts: readonly string[];
}
const shellQuote = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";

function treeEntries(records: Buffer) {
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(records);
    return decoded.split('\0').filter(Boolean);
  } catch {
    fail(422, 'GIT_PATH_ENCODING', 'Git 文件路径必须采用有效 UTF-8 编码');
  }
}

/**
 * `GitRepository` 端口的实现：用受控参数调用系统 `/usr/bin/git` 生成单提交快照。
 *
 * 外部依赖：`/usr/bin/git`、可选的 SSH 客户端、{@link GitCredentialResolver} 提供的个人凭据。
 * 每次操作在 `mkdtemp` 目录内执行 `init --bare` + `fetch --depth=1`，结束后由调用方
 * `close()` 删除；临时目录内含明文私钥/口令文件（0600/0700），删除时机由
 * {@link GitSnapshot.close} 负责。
 *
 * 硬性约束：单条 git 命令 45 秒超时（504 `GIT_TIMEOUT`，标记为可重试）、stdout 上限 110 MiB
 * （413 `GIT_SIZE`）、stderr 只保留前 4 KiB 用于归类错误。禁用 hooks、重定向跟随、
 * 外部 credential helper、系统/全局配置与非 SSH/HTTPS 协议；SSH 侧固定 known_hosts，
 * 关闭 agent 与 ProxyJump。不重试——失败直接抛 502，由上层决定是否再次调度。
 */
export class GitRepositoryAdapter implements GitRepository {
  constructor(
    private readonly config: GitRepositoryOptions,
    private readonly credentials?: GitCredentialResolver,
    private readonly resolveHost: (host: string) => Promise<readonly { address: string }[]> = (
      host,
    ) => lookup(host, { all: true }),
  ) {}
  async validate(raw: string): Promise<GitDestination> {
    if (/[\p{Cc}\s]/u.test(raw)) fail(422, 'GIT_URL', '仓库地址不得包含空白或控制字符');
    const scp = /^[a-zA-Z0-9_.-]+@[^/:]+:/.test(raw) ? raw : undefined;
    if (scp && /[\p{Cc}\s\\]/u.test(scp)) fail(422, 'GIT_URL', 'SSH 仓库地址包含不支持的字符');
    if (scp) raw = 'ssh://' + raw.replace(':', '/');
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      fail(422, 'GIT_URL', '仓库 URL 无效');
    }
    if (
      !['https:', 'ssh:'].includes(u.protocol) ||
      (u.protocol === 'https:' && u.username) ||
      (u.protocol === 'ssh:' && !/^(?!-)[a-zA-Z0-9_.-]+$/.test(u.username || 'git')) ||
      u.password ||
      u.hash ||
      u.search ||
      (u.protocol === 'https:' && u.port && u.port !== '443')
    )
      fail(422, 'GIT_URL', '请使用 HTTPS 或 SSH 仓库地址，不得在 URL 中携带 Token 或密码');
    if (!this.config.gitHosts.includes(u.hostname))
      fail(422, 'GIT_HOST_DENIED', 'Git 域名不在管理员允许列表');
    if (!u.pathname || u.pathname === '/') fail(422, 'GIT_URL', '请提供具体仓库路径');
    const hostname = u.hostname.replace(/^\[|\]$/g, '');
    let records: readonly { address: string }[];
    try {
      records = isIP(hostname) ? [{ address: hostname }] : await this.resolveHost(hostname);
    } catch {
      fail(422, 'GIT_DNS_FAILED', '无法解析 Git 主机地址');
    }
    if (
      !records.length ||
      records.some((record) => !isIP(record.address)) ||
      (!this.config.privateGitHosts.includes(u.hostname) &&
        records.some((r) => isRestrictedGitAddress(r.address)))
    )
      fail(422, 'GIT_ADDRESS_DENIED', 'Git 地址解析到被禁止的网络');
    u.pathname = u.pathname.replace(/\/+$/, '');
    return {
      url: scp
        ? u.username + '@' + u.hostname + ':' + scp.slice(scp.indexOf(':') + 1).replace(/\/+$/, '')
        : u.toString(),
      identity:
        u.hostname +
        (u.port && Number(u.port) !== (u.protocol === 'ssh:' ? 22 : 443) ? ':' + u.port : '') +
        u.pathname.replace(/\.git$/, ''),
      host: u.hostname,
      address: records[0].address,
      transport: u.protocol === 'ssh:' ? 'ssh' : 'https',
      port: Number(u.port || (u.protocol === 'ssh:' ? 22 : 443)),
      username: u.username || 'git',
    };
  }
  private async runGit(args: string[], cwd: string, extraEnv: Record<string, string> = {}) {
    return new Promise<Buffer>((resolve, reject) => {
      const child = spawn('/usr/bin/git', args, {
        cwd,
        detached: true,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: cwd,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_PROTOCOL_FROM_USER: '0',
          GIT_ALLOW_PROTOCOL: 'https:ssh',
          GIT_LFS_SKIP_SMUDGE: '1',
          LC_ALL: 'C.UTF-8',
          ...extraEnv,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let size = 0;
      const chunks: Buffer[] = [];
      const errors: Buffer[] = [];
      let failure: HubError | undefined;
      const terminate = (error: HubError) => {
        if (failure) return;
        failure = error;
        clearTimeout(timer);
        // detached 让本次 Git 和传输 helper 独占进程组，不能向宿主进程组发信号。
        try {
          if (child.pid && child.pid > 1) process.kill(-child.pid, 'SIGKILL');
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'ESRCH')
            failure = new HubError(502, 'GIT_UNAVAILABLE', '无法终止受控 Git 客户端');
        }
        child.stdout.destroy();
        child.stderr.destroy();
        reject(failure);
      };
      const timer = setTimeout(() => {
        terminate(new HubError(504, 'GIT_TIMEOUT', 'Git 拉取超时', {}, true));
      }, 45000);
      child.stdout.on('data', (c: Buffer) => {
        if (failure) return;
        size += c.length;
        if (size > 110 * 1024 * 1024) {
          terminate(new HubError(413, 'GIT_SIZE', 'Git 返回数据超过限制'));
        } else chunks.push(c);
      });
      child.stderr.on('data', (c: Buffer) => {
        const remaining = 4096 - errors.reduce((n, b) => n + b.length, 0);
        if (remaining > 0) errors.push(c.subarray(0, remaining));
      });
      child.once('error', () => {
        terminate(new HubError(502, 'GIT_UNAVAILABLE', '无法启动受控 Git 客户端'));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failure) return;
        if (code === 0) resolve(Buffer.concat(chunks));
        else {
          const text = Buffer.concat(errors).toString();
          const authError =
            /(?:returned error:|HTTP(?:\/[\d.]+)?)\s+(?:401|403)\b|Authentication failed|HTTP Basic: Access denied|could not read (?:Username|Password)|Permission denied|Host key verification failed/i.test(
              text,
            );
          reject(
            new HubError(
              502,
              authError ? 'GIT_AUTH_ERROR' : 'GIT_FETCH_FAILED',
              authError ? '来源认证失败，请更新凭据引用' : 'Git 操作失败，请确认仓库和分支',
              {},
              !authError,
            ),
          );
        }
      });
    });
  }
  async branch(branch: string) {
    if (branch.startsWith('-') || branch.length > 255 || /[\p{Cc}\s]/u.test(branch))
      fail(422, 'GIT_BRANCH', '分支名无效');
    try {
      await this.runGit(['check-ref-format', '--branch', branch], this.config.dataDir);
    } catch {
      fail(422, 'GIT_BRANCH', '分支名不符合 Git ref 规则');
    }
  }
  async snapshot(
    source: Pick<GitSourceRecord, 'canonical_url' | 'branch'> &
      Partial<Pick<GitSourceRecord, 'credential_ref'>>,
  ): Promise<GitSnapshot> {
    const destination = await this.validate(source.canonical_url);
    await this.branch(source.branch);
    const dir = await mkdtemp(join(tmpdir(), 'capability-hub-git-'));
    const env: Record<string, string> = {};
    const credentialHelpers = ['-c', 'credential.helper='];
    let personalRevision: number | undefined;
    try {
      if (source.credential_ref) {
        if (!this.credentials) fail(422, 'CREDENTIAL_UNAVAILABLE', '个人 Git 凭据服务不可用');
        const c = await this.credentials.resolve(
          source.credential_ref,
          destination.host,
          destination.transport,
        );
        personalRevision = c.revision;
        if (c.kind === 'token') {
          if (c.auth_method === 'bearer') {
            env.GIT_CONFIG_COUNT = '1';
            env.GIT_CONFIG_KEY_0 = `http.https://${destination.host}/.extraHeader`;
            env.GIT_CONFIG_VALUE_0 = 'Authorization: Bearer ' + c.secret;
          } else {
            const basic = basicGitCredentials(destination.host, c.username, c.secret);
            credentialHelpers.push('-c', basic.config);
            Object.assign(env, basic.env);
          }
        } else {
          const key = join(dir, 'identity'),
            known = join(dir, 'known-hosts'),
            pass = join(dir, 'passphrase');
          const alias =
            destination.port === 22
              ? destination.host
              : `[${destination.host}]:${destination.port}`;
          await writeFile(key, c.secret.endsWith('\n') ? c.secret : c.secret + '\n', {
            mode: 0o600,
          });
          await writeFile(known, alias + ' ' + c.host_key + '\n', { mode: 0o600 });
          await writeFile(pass, c.passphrase, { mode: 0o600 });
          env.SSH_ASKPASS = sshAskpassPath;
          env.SSH_ASKPASS_REQUIRE = 'force';
          env.DISPLAY = 'capability-hub';
          env.CAPABILITY_SSH_PASSPHRASE_FILE = pass;
          env.GIT_SSH_VARIANT = 'ssh';
          env.GIT_SSH_COMMAND = [
            '/usr/bin/ssh',
            '-F',
            '/dev/null',
            '-i',
            key,
            '-o',
            'IdentitiesOnly=yes',
            '-o',
            'IdentityAgent=none',
            '-o',
            'StrictHostKeyChecking=yes',
            '-o',
            `UserKnownHostsFile=${known}`,
            '-o',
            'GlobalKnownHostsFile=/dev/null',
            '-o',
            `HostKeyAlias=${alias}`,
            '-o',
            `Hostname=${destination.address}`,
            '-o',
            'ProxyCommand=none',
            '-o',
            'ProxyJump=none',
            '-o',
            'PasswordAuthentication=no',
            '-o',
            'KbdInteractiveAuthentication=no',
            '-o',
            'NumberOfPasswordPrompts=1',
            '-o',
            'ConnectTimeout=15',
          ]
            .map(shellQuote)
            .join(' ');
          if (/^[a-zA-Z0-9_.-]+@[^/:]+:/.test(destination.url))
            destination.url = c.username + destination.url.slice(destination.url.indexOf('@'));
          else {
            const u = new URL(destination.url);
            u.username = c.username;
            destination.url = u.toString();
          }
        }
      }
      if (destination.transport === 'ssh' && !source.credential_ref)
        fail(422, 'SSH_CREDENTIAL_REQUIRED', 'SSH 仓库需要在个人中心维护并选择 SSH 私钥与主机公钥');
      const base = [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'protocol.allow=never',
        '-c',
        `protocol.${destination.transport}.allow=always`,
        '-c',
        'http.followRedirects=false',
        '-c',
        `http.curloptResolve=${destination.host}:443:${isIP(destination.address) === 6 ? '[' + destination.address + ']' : destination.address}`,
        ...credentialHelpers,
        '-c',
        'core.attributesFile=/dev/null',
      ];
      await this.runGit(['init', '--bare', dir], dir);
      await this.runGit(
        [
          ...base,
          'fetch',
          '--no-tags',
          '--depth=1',
          destination.url,
          `refs/heads/${source.branch}`,
        ],
        dir,
        env,
      );
      const commit = (await this.runGit(['rev-parse', 'FETCH_HEAD'], dir)).toString().trim();
      if (
        personalRevision !== undefined &&
        (await this.credentials!.currentRevision(source.credential_ref!)) !== personalRevision
      )
        fail(409, 'CREDENTIAL_CHANGED', 'Git 凭据在同步期间发生变化，请重新同步');
      if (!/^[a-f0-9]{40,64}$/.test(commit)) fail(502, 'GIT_COMMIT', 'Git 提交无效');
      return {
        commit,
        ...(personalRevision !== undefined ? { credential_revision: personalRevision } : {}),
        fingerprints: async (paths) => {
          // 非递归列出精确目标。目录项的树 ID 已覆盖所有子目录，不需要拉取父提交。
          const records = await this.runGit(
            ['ls-tree', '-z', '--full-tree', commit, '--', ...paths],
            dir,
          );
          // 根目录不能与其他目标共存；其直接子项共同标识整棵树。
          if (paths.includes('.')) return new Map([['.', sha256(records)]]);
          const fingerprints = new Map<string, string>();
          for (const entry of treeEntries(records)) {
            const separator = entry.indexOf('\t');
            if (separator < 0) fail(422, 'GIT_TREE', '无法解析提交树');
            fingerprints.set(entry.slice(separator + 1), sha256(entry));
          }
          return fingerprints;
        },
        read: async (path: string, kind: string) => {
          const records = await this.runGit(
            ['ls-tree', '-rz', '--full-tree', commit, '--', path],
            dir,
          );
          const entries = treeEntries(records);
          const files: ContentFile[] = [];
          let total = 0;
          for (const entry of entries) {
            const m = entry.match(/^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/);
            if (!m) fail(422, 'GIT_TREE', '无法解析提交树');
            const [, mode, type, oid, name] = m;
            if (!['100644', '100755'].includes(mode) || type !== 'blob')
              fail(422, 'GIT_ENTRY_TYPE', '读取目标包含链接、子模块或特殊文件');
            if (kind === 'mcp' && name !== path) continue;
            const relative =
              kind === 'mcp' ? 'server.json' : path === '.' ? name : name.slice(path.length + 1);
            safePath(relative);
            if (files.length >= 500) fail(413, 'PACKAGE_LIMIT', '目标超过 500 个文件');
            const size = Number((await this.runGit(['cat-file', '-s', oid], dir)).toString());
            total += size;
            if (size > 10 * 1024 * 1024 || total > 100 * 1024 * 1024)
              fail(413, 'PACKAGE_LIMIT', '目标内容超过限制');
            const bytes = await this.runGit(['cat-file', 'blob', oid], dir);
            files.push({
              path: relative,
              bytes,
              executable: executableText(relative, bytes),
            });
          }
          if (!files.length) fail(422, 'TARGET_MISSING', '固定提交中未找到读取目标');
          return files;
        },
        close: () => rm(dir, { recursive: true, force: true }),
      };
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    }
  }
}
