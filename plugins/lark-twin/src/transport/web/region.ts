export type LarkRegionName = 'feishu' | 'lark';

export interface LarkRegion {
  name: LarkRegionName;
  label: string;
  domain: string;
  authorizedDomains: readonly string[];
  webAppId: string;
  defaultAppKey?: string;
  locale: string;
  ticketUrl: string;
  apiHost: string;
  userInfoUrl: string;
  gatewayUrl: string;
  webOrigin: string;
  messengerPageUrl: string;
  qrRedirectUri: string;
  accountsOrigin: string;
  wsUrl: string;
}

function buildRegion(
  name: LarkRegionName,
  label: string,
  domain: string,
  authorizedDomains: readonly string[],
  locale: string,
  defaultAppKey?: string,
): LarkRegion {
  const webOrigin = `https://open-dev.${domain}`;
  const apiHost = `https://internal-api-lark-api.${domain}`;
  return {
    name,
    label,
    domain,
    authorizedDomains,
    webAppId: '161471',
    ...(defaultAppKey ? { defaultAppKey } : {}),
    locale,
    ticketUrl: `https://login.${domain}/suite/passport/frontier_ticket/`,
    apiHost,
    userInfoUrl: `${apiHost}/accounts/web/user`,
    gatewayUrl: `${apiHost}/im/gateway/`,
    webOrigin,
    messengerPageUrl: `${webOrigin}/messenger/`,
    qrRedirectUri: `${webOrigin}/next/messenger`,
    accountsOrigin: `https://accounts.${domain}`,
    wsUrl: `wss://msg-frontier.${domain}/ws/v2`,
  };
}

export const LARK_REGIONS: Record<LarkRegionName, LarkRegion> = {
  feishu: buildRegion('feishu', '飞书', 'feishu.cn', ['feishu.cn', 'larkoffice.com'], 'zh_CN', '5f45da0e6c7a17dcba80494ef0ab9b21'),
  lark: buildRegion('lark', 'Lark', 'larksuite.com', ['larksuite.com', 'larkenterprise.com'], 'en_US'),
};

export function getRegion(name: LarkRegionName): LarkRegion {
  return LARK_REGIONS[name];
}

/** True only when `url` is HTTPS on an authorized host belonging to `region`. */
export function isAuthorizedRegionUrl(url: URL, region: LarkRegion): boolean {
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return region.authorizedDomains.some(domain => {
    const base = domain.toLowerCase();
    return host === base || host.endsWith(`.${base}`);
  });
}
