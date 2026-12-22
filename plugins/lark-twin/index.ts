import type { ActivationScope, Contributions, DoctorCheck, PluginHost, PluginStatus } from '@riffet/plugin-api';
import { TwinEngine } from './src/engine.js';
import { createTwinPage } from './src/page.js';
import { createBackendCache } from './src/page-executor.js';
import { TwinStore } from './src/store.js';

export async function detect(_host: PluginHost): Promise<boolean> {
  return true;
}

export async function activate(host: PluginHost, scope: ActivationScope): Promise<Contributions> {
  const stateDir = await host.stateDir();
  const store = new TwinStore();
  await store.init(stateDir);

  const engine = new TwinEngine(host, store);
  await engine.init(stateDir);
  engine.start();

  scope.onDispose(async () => {
    await engine.stop();
  });

  const listBackends = createBackendCache(host);
  return {
    actions: {
      'web-qr-login': {
        label: '飞书网页扫码登录',
        kind: 'device-flow',
        run: () => engine.startWebQrLogin(),
      },
    },
    approvals: {
      async decide(id, actionId) {
        return engine.decideDraft(id, actionId);
      },
    },
    page: createTwinPage(host, store, engine, listBackends),
    async status(): Promise<PluginStatus> {
      engine.reconcileMode();
      const st = engine.stats();
      const settings = engine.settings();
      const drafts = store.listDrafts().length;

      if (!st.hostAgentsAvailable) {
        return { state: 'attention', message: '等待 Riffet 核心重启以启用 host.agents' };
      }
      if (!settings.enabled) {
        return { state: 'ready', message: '监听已暂停' };
      }
      if (!st.webAuth.loggedIn) {
        return { state: 'setup' as PluginStatus['state'], message: '未登录飞书网页版' };
      }
      if (st.lastError) {
        return { state: 'attention', message: st.lastError };
      }
      const who = st.self?.name ?? '飞书替身';
      return {
        state: 'ready',
        message: `${who} · 网页实时模式 · 前缀 ${settings.prefixes.join(' / ')}${drafts ? ` · ${drafts} 条待审` : ''}`,
      };
    },
    async doctorChecks(): Promise<DoctorCheck[]> {
      const checks: DoctorCheck[] = [];

      if (!host.agents) {
        checks.push({
          id: 'host-agents',
          label: 'Riffet host.agents 能力',
          status: 'warn',
          detail: '当前运行中的 Riffet 服务未提供 host.agents，尚无法调用团队成员或 Agent 执行回复',
          fix: '重建并重启 Riffet 服务',
        });
      }

      const webAuth = engine.webAuthState();
      if (!webAuth.loggedIn) {
        checks.push({
          id: 'lark-web-auth',
          label: '飞书网页协议登录态',
          status: 'warn',
          detail: '尚未扫码登录或导入 Cookie',
          fix: '在插件详情里扫码登录，或在「连接」里导入 Cookie',
        });
        return checks;
      }
      const probe = await engine.probeNow();
      if (probe.error) {
        checks.push({
          id: 'lark-web-auth',
          label: '飞书网页协议登录态',
          status: 'warn',
          detail: probe.error,
          fix: '在插件页重新扫码登录或导入新的 Cookie',
        });
      } else {
        checks.push({
          id: 'lark-web-auth',
          label: '飞书网页协议登录态',
          status: 'ok',
          detail: `${probe.self?.name ?? ''} (${probe.self?.openId ?? ''}) · WS ${webAuth.wsStatus?.state ?? 'ready'} · 可读取 ${probe.chats.length} 个活跃聊天`,
        });
      }
      return checks;
    },
  };
}

export default { detect, activate };
