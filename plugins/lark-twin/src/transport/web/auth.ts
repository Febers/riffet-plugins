import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getRegion, isAuthorizedRegionUrl, type LarkRegion, type LarkRegionName } from './region.js';

export type FetchLike = typeof globalThis.fetch;

export const WEB_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const TIMEOUT_MS = 15_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface LarkWebAccount {
  userId: string;
  name: string;
  avatarUrl?: string;
  email?: string;
}

export interface StoredCookie {
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expiresAt?: number;
}

export interface LarkWebCredentials {
  region: LarkRegionName;
  /** Backwards-compatible flat map of cookie name -> value for persisted sessions. */
  cookies: Record<string, string>;
  /** Domain/path/secure-scoped cookie metadata when available. */
  cookieEntries?: Record<string, StoredCookie>;
  savedAt: number;
  deviceId: string;
  appKey: string;
  userId: string;
  csrfToken: string;
  webAppId: string;
  account: LarkWebAccount;
}

export class LarkAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'LarkAuthError';
  }
}

function setCookies(headers: Headers): string[] {
  const extended = headers as Headers & { getSetCookie?: () => string[] };
  const values = extended.getSetCookie?.() ?? [];
  if (values.length) return values;
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function domainMatches(hostname: string, cookie: StoredCookie): boolean {
  const host = hostname.toLowerCase();
  const domain = cookie.domain.toLowerCase();
  if (cookie.hostOnly) return host === domain;
  return host === domain || host.endsWith(`.${domain}`);
}

function pathMatches(pathname: string, cookiePath: string): boolean {
  if (!cookiePath || cookiePath === '/') return true;
  if (pathname === cookiePath) return true;
  if (!pathname.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || pathname[cookiePath.length] === '/';
}

interface JarEntry extends StoredCookie {
  name: string;
}

function cookieKey(name: string, domain: string, path: string, hostOnly: boolean): string {
  return `${domain.toLowerCase()}\0${path || '/'}\0${hostOnly ? '1' : '0'}\0${name}`;
}

/**
 * Domain-, path-, Secure-, and expiry-scoped CookieJar (RFC 6265 tuple-keyed).
 * Prevents leaking session cookies across domains or over plaintext HTTP, and prevents
 * host-scoped or tenant-domain cookies from clobbering primary region cookies.
 */
export class CookieJar {
  private readonly entries = new Map<string, JarEntry>();
  private readonly defaultDomain: string;

  constructor(
    initial: Record<string, string> = {},
    defaultDomain = '',
    detailed?: Record<string, StoredCookie>,
  ) {
    this.defaultDomain = defaultDomain.replace(/^\.+/, '').toLowerCase();
    const seededNames = new Set<string>();
    if (detailed) {
      for (const [name, entry] of Object.entries(detailed)) {
        if (!name || !entry?.value || !entry.domain) continue;
        const domain = entry.domain.replace(/^\.+/, '').toLowerCase();
        const path = entry.path || '/';
        const hostOnly = Boolean(entry.hostOnly);
        this.entries.set(cookieKey(name, domain, path, hostOnly), { ...entry, name, domain, path, hostOnly });
        seededNames.add(name);
      }
    }
    for (const [name, value] of Object.entries(initial)) {
      if (!name || !value || seededNames.has(name)) continue;
      this.entries.set(cookieKey(name, this.defaultDomain, '/', false), {
        name,
        value,
        domain: this.defaultDomain,
        hostOnly: false,
        path: '/',
        secure: true,
      });
    }
  }

  absorb(headers: Headers, sourceUrl: string): void {
    const parsedSource = new URL(sourceUrl);
    const now = Date.now();
    for (const raw of setCookies(headers)) {
      const parts = raw.split(';').map(p => p.trim()).filter(Boolean);
      const first = parts.shift() ?? '';
      const sep = first.indexOf('=');
      if (sep <= 0) continue;
      const name = first.slice(0, sep).trim();
      const value = first.slice(sep + 1).trim();
      if (!name) continue;

      let domain = parsedSource.hostname.toLowerCase();
      let hostOnly = true;
      let path = '/';
      let secure = false;
      let expiresAt: number | undefined;
      let expired = false;

      for (const attr of parts) {
        const eq = attr.indexOf('=');
        const k = (eq >= 0 ? attr.slice(0, eq) : attr).trim().toLowerCase();
        const v = eq >= 0 ? attr.slice(eq + 1).trim() : '';
        if (k === 'domain' && v) {
          const normalized = v.replace(/^\.+/, '').toLowerCase();
          // Refuse cookies trying to set Domain outside the response host's suffix.
          if (parsedSource.hostname.toLowerCase() === normalized || parsedSource.hostname.toLowerCase().endsWith(`.${normalized}`)) {
            domain = normalized;
            hostOnly = false;
          }
        } else if (k === 'path' && v.startsWith('/')) {
          path = v;
        } else if (k === 'secure') {
          secure = true;
        } else if (k === 'max-age') {
          const secs = Number.parseInt(v, 10);
          if (Number.isFinite(secs)) {
            if (secs <= 0) expired = true;
            else expiresAt = now + secs * 1000;
          }
        } else if (k === 'expires' && expiresAt === undefined) {
          const ts = Date.parse(v);
          if (Number.isFinite(ts)) {
            if (ts <= now) expired = true;
            else expiresAt = ts;
          }
        }
      }

      const key = cookieKey(name, domain, path, hostOnly);
      if (expired || !value) {
        this.entries.delete(key);
      } else {
        this.entries.set(key, { name, value, domain, hostOnly, path, secure, ...(expiresAt !== undefined ? { expiresAt } : {}) });
      }
    }
  }

  private pickPrimary(name: string): JarEntry | undefined {
    const now = Date.now();
    let best: JarEntry | undefined;
    let bestRank = -1;
    for (const [key, entry] of this.entries) {
      if (entry.name !== name) continue;
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.entries.delete(key);
        continue;
      }
      const rank = this.defaultDomain && entry.domain === this.defaultDomain && !entry.hostOnly
        ? 3
        : this.defaultDomain && (entry.domain === this.defaultDomain || entry.domain.endsWith(`.${this.defaultDomain}`))
          ? 2
          : !entry.hostOnly
            ? 1
            : 0;
      if (rank >= bestRank) {
        best = entry;
        bestRank = rank;
      }
    }
    return best;
  }

  get(name: string): string {
    return this.pickPrimary(name)?.value ?? '';
  }

  has(name: string): boolean {
    return Boolean(this.get(name));
  }

  headerFor(targetUrl: string): string {
    const url = new URL(targetUrl);
    const isHttps = url.protocol === 'https:';
    const now = Date.now();
    const matched: JarEntry[] = [];
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.entries.delete(key);
        continue;
      }
      if (entry.secure && !isHttps) continue;
      if (!entry.domain || !domainMatches(url.hostname, entry)) continue;
      if (!pathMatches(url.pathname || '/', entry.path)) continue;
      matched.push(entry);
    }
    matched.sort((a, b) => {
      if (b.path.length !== a.path.length) return b.path.length - a.path.length;
      if (a.hostOnly !== b.hostOnly) return a.hostOnly ? -1 : 1;
      return b.domain.length - a.domain.length;
    });
    return matched.map(entry => `${entry.name}=${entry.value}`).join('; ');
  }

  toObject(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, entry] of Object.entries(this.toDetailed())) {
      out[name] = entry.value;
    }
    return out;
  }

  toDetailed(): Record<string, StoredCookie> {
    const names = new Set<string>();
    for (const entry of this.entries.values()) names.add(entry.name);
    const out: Record<string, StoredCookie> = {};
    for (const name of names) {
      const picked = this.pickPrimary(name);
      if (!picked) continue;
      const { name: _name, ...stored } = picked;
      out[name] = stored;
    }
    return out;
  }
}

function safeOriginPath(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export async function fetchWithRegionJar(
  fetcher: FetchLike,
  input: string,
  init: RequestInit,
  jar: CookieJar,
  region: LarkRegion,
  maxRedirects = 6,
): Promise<Response> {
  let currentUrl = new URL(input);
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  let baseHeaders: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };

  for (let hop = 0; ; hop += 1) {
    if (!isAuthorizedRegionUrl(currentUrl, region)) {
      throw new LarkAuthError('LARK_UNTRUSTED_REDIRECT', `已阻止跳转到非授权站点：${safeOriginPath(currentUrl)}`);
    }
    const cookieHeader = jar.headerFor(currentUrl.toString());
    const headers: Record<string, string> = {
      ...baseHeaders,
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    };
    const response = await fetcher(currentUrl.toString(), { ...init, method, body, headers, redirect: 'manual' });
    jar.absorb(response.headers, currentUrl.toString());

    const location = response.headers.get('location');
    if (!location || !REDIRECT_STATUSES.has(response.status)) return response;

    await response.body?.cancel().catch(() => undefined);
    if (hop >= maxRedirects) {
      throw new LarkAuthError('LARK_REDIRECT_LOOP', `飞书登录页跳转次数过多：${safeOriginPath(currentUrl)}`);
    }
    const nextUrl = new URL(location, currentUrl);
    if (!isAuthorizedRegionUrl(nextUrl, region)) {
      throw new LarkAuthError('LARK_UNTRUSTED_REDIRECT', `已阻止跳转到非授权站点：${safeOriginPath(nextUrl)}`);
    }
    // Strip sensitive custom headers when crossing origins; preserve only safe User-Agent / Accept.
    if (nextUrl.origin !== currentUrl.origin) {
      const rebuilt: Record<string, string> = { 'user-agent': WEB_USER_AGENT };
      if (baseHeaders.accept) rebuilt.accept = baseHeaders.accept;
      baseHeaders = rebuilt;
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
    }
    currentUrl = nextUrl;
  }
}

function qrHeaders(region: LarkRegion): Record<string, string> {
  return {
    'user-agent': WEB_USER_AGENT,
    'content-type': 'application/json',
    'x-app-id': '1',
    'x-api-version': '1.0.8',
    'x-device-info': 'platform=websdk',
    'x-terminal-type': '2',
    origin: region.accountsOrigin,
    referer: `${region.accountsOrigin}/accounts/page/login?app_id=1`,
  };
}

async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    throw new LarkAuthError('LARK_BAD_RESPONSE', `飞书返回了非 JSON 响应（HTTP ${response.status}）`);
  }
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function userFromPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const data = payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, unknown>) : {};
  return data.user && typeof data.user === 'object' ? (data.user as Record<string, unknown>) : data;
}

function accountFromUser(user: Record<string, unknown>): LarkWebAccount {
  const avatar = user.avatar && typeof user.avatar === 'object' ? (user.avatar as Record<string, unknown>) : {};
  const userId = String(user.id ?? user.user_id ?? user.userId ?? '');
  const name = readString(user.name)
    || readString(user.cn_name)
    || readString(user.en_name)
    || readString(user.display_name)
    || userId;
  const avatarUrl = readString(user.avatar_url)
    || readString(user.avatarUrl)
    || readString(user.avatar_thumb)
    || readString(avatar.url)
    || readString(avatar.avatar_72)
    || readString(avatar.avatar_240);
  const email = readString(user.email) || readString(user.enterprise_email) || readString(user.enterpriseEmail);
  return {
    userId,
    name,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(email ? { email } : {}),
  };
}

export class QrLoginSession {
  readonly region: LarkRegion;
  readonly qrContent: string;
  readonly loginPageUrl: string;
  readonly startedAt: number;
  private readonly fetcher: FetchLike;
  private readonly jar: CookieJar;
  private readonly flowKey: string;
  private cancelled = false;
  private lastStatus = -1;

  private constructor(input: {
    region: LarkRegion;
    fetcher: FetchLike;
    jar: CookieJar;
    flowKey: string;
    token: string;
  }) {
    this.region = input.region;
    this.fetcher = input.fetcher;
    this.jar = input.jar;
    this.flowKey = input.flowKey;
    this.qrContent = JSON.stringify({ qrlogin: { token: input.token } });
    this.loginPageUrl = `${input.region.accountsOrigin}/accounts/page/login?app_id=1&redirect_uri=${encodeURIComponent(input.region.qrRedirectUri)}`;
    this.startedAt = Date.now();
  }

  static async create(input: { region: LarkRegionName; fetcher?: FetchLike }): Promise<QrLoginSession> {
    const region = getRegion(input.region);
    const fetcher = input.fetcher ?? fetch;
    const jar = new CookieJar({}, region.domain);
    const initUrl = `${region.accountsOrigin}/accounts/qrlogin/init`;
    const response = await fetchWithRegionJar(
      fetcher,
      initUrl,
      {
        method: 'POST',
        headers: qrHeaders(region),
        body: JSON.stringify({ redirect_uri: region.qrRedirectUri }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      jar,
      region,
    );
    const payload = await jsonObject(response);
    const data = payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, unknown>) : {};
    const stepInfo = data.step_info && typeof data.step_info === 'object'
      ? (data.step_info as Record<string, unknown>)
      : {};
    const token = readString(stepInfo.token);
    if (!response.ok || Number(payload.code) !== 0 || !token) {
      throw new LarkAuthError(
        'LARK_QR_INIT_FAILED',
        `获取登录二维码失败：${readString(payload.message) || readString(payload.msg) || `HTTP ${response.status}`}`,
      );
    }
    return new QrLoginSession({
      region,
      fetcher,
      jar,
      flowKey: response.headers.get('x-flow-key') ?? '',
      token,
    });
  }

  cancel(): void {
    this.cancelled = true;
  }

  async poll(): Promise<{ state: 'waiting' | 'scanned' | 'success' | 'expired' | 'failed'; message: string }> {
    if (this.cancelled) return { state: 'failed', message: '登录已取消' };
    const pollUrl = `${this.region.accountsOrigin}/accounts/qrlogin/polling`;
    const response = await fetchWithRegionJar(
      this.fetcher,
      pollUrl,
      {
        method: 'POST',
        headers: {
          ...qrHeaders(this.region),
          ...(this.flowKey ? { 'x-flow-key': this.flowKey } : {}),
        },
        body: '{}',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      this.jar,
      this.region,
    );
    if (!response.ok) {
      return { state: 'failed', message: `轮询扫码状态失败（HTTP ${response.status}）` };
    }
    const payload = await jsonObject(response);
    if (payload.code !== undefined && Number(payload.code) !== 0) {
      return { state: 'failed', message: readString(payload.message) || readString(payload.msg) || `扫码失败（code ${String(payload.code)}）` };
    }
    const data = payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, unknown>) : {};
    const stepInfo = data.step_info && typeof data.step_info === 'object'
      ? (data.step_info as Record<string, unknown>)
      : {};
    const status = Number(stepInfo.status ?? -1);
    const step = readString(data.next_step);
    const changed = status !== this.lastStatus;
    this.lastStatus = status;

    if (this.jar.has('session')) {
      return { state: 'success', message: '扫码成功，正在读取账号信息…' };
    }
    if (status === 0) {
      return { state: 'failed', message: '扫码已确认，但未收到会话 Cookie，请重试' };
    }
    if (status === 2) {
      return { state: 'scanned', message: '已扫码，请在手机上确认登录' };
    }
    if (status === 3 || status === 4) {
      return { state: 'failed', message: '扫码已取消或登录出错，请重试' };
    }
    if (status === 5) {
      return { state: 'expired', message: '二维码已过期，请点击重试刷新' };
    }
    if (step && step !== 'qr_login_polling' && changed) {
      return { state: 'failed', message: '登录流程未拿到会话，请重试' };
    }
    return { state: 'waiting', message: `请用${this.region.label} App 扫码` };
  }

  async finish(): Promise<LarkWebCredentials> {
    if (!this.jar.has('session')) {
      throw new LarkAuthError('LARK_SESSION_MISSING', '登录流程结束，但没有拿到 session cookie');
    }
    return validateCredentials({
      region: this.region.name,
      cookies: this.jar.toObject(),
      cookieEntries: this.jar.toDetailed(),
      fetcher: this.fetcher,
    });
  }
}

export async function validateCredentials(input: {
  region: LarkRegionName;
  cookies: Record<string, string>;
  cookieEntries?: Record<string, StoredCookie>;
  fetcher?: FetchLike;
  savedAt?: number;
}): Promise<LarkWebCredentials> {
  const region = getRegion(input.region);
  const fetcher = input.fetcher ?? fetch;
  const jar = new CookieJar(input.cookies, region.domain, input.cookieEntries);
  if (!jar.has('session')) {
    throw new LarkAuthError('LARK_SESSION_MISSING', 'Cookie 中缺少 session，请确认复制完整');
  }
  const deviceId = jar.get('passport_web_did');
  const ticketResponse = await fetchWithRegionJar(
    fetcher,
    `${region.ticketUrl}?local_device_id=${encodeURIComponent(deviceId)}`,
    { headers: { 'user-agent': WEB_USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) },
    jar,
    region,
  );
  const ticketPayload = await jsonObject(ticketResponse);
  if (!readString(ticketPayload.ticket)) {
    throw new LarkAuthError(
      'LARK_TICKET_FAILED',
      `会话已失效或凭证无效：${readString(ticketPayload.message) || readString(ticketPayload.msg) || `HTTP ${ticketResponse.status}`}`,
    );
  }

  const userResponse = await fetchWithRegionJar(
    fetcher,
    `${region.userInfoUrl}?app_id=12&_t=${Date.now()}`,
    {
      headers: {
        'user-agent': WEB_USER_AGENT,
        'x-app-id': '12',
        'x-api-version': '1.0.8',
        'x-csrf-token': jar.get('swp_csrf_token'),
        'x-device-info': 'platform=websdk',
        'x-lgw-os-type': '1',
        'x-lgw-terminal-type': '2',
        origin: region.webOrigin,
        referer: `${region.webOrigin}/`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
    jar,
    region,
  );
  const userPayload = userFromPayload(await jsonObject(userResponse));
  const account = accountFromUser(userPayload);
  if (!account.userId) {
    throw new LarkAuthError('LARK_USER_ID_MISSING', '无法读取当前账号 user_id，登录未完成');
  }

  const candidateUrls: string[] = [region.messengerPageUrl];
  const tenant = userPayload.tenant && typeof userPayload.tenant === 'object'
    ? (userPayload.tenant as Record<string, unknown>)
    : undefined;
  const tenantFull = readString(tenant?.tenant_full_domain).trim();
  const tenantShort = readString(tenant?.tenant_domain).trim();
  for (const host of [
    tenantFull,
    ...(tenantShort && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(tenantShort)
      ? region.authorizedDomains.map(base => `${tenantShort}.${base}`)
      : []),
  ]) {
    if (!host) continue;
    try {
      const candidate = new URL(`https://${host}/next/messenger/`);
      if (isAuthorizedRegionUrl(candidate, region) && !candidateUrls.includes(candidate.toString())) {
        candidateUrls.push(candidate.toString());
      }
    } catch { /* ignore invalid tenant host */ }
  }
  const nextMessenger = `${region.webOrigin}/next/messenger/`;
  if (!candidateUrls.includes(nextMessenger)) candidateUrls.push(nextMessenger);

  // Enterprise tenants redirect messengerPageUrl to custom domains (e.g. *.feishu.cn / *.larkoffice.com) and run
  // dual-domain SSO hops; isolate each probe jar so tenant-domain cookies never overwrite primary region cookies.
  let appKey = '';
  let webAppId = region.webAppId;
  let lastPageError: unknown;
  for (const candidateUrl of candidateUrls) {
    const pageJar = new CookieJar(jar.toObject(), region.domain, jar.toDetailed());
    try {
      const pageResponse = await fetchWithRegionJar(
        fetcher,
        candidateUrl,
        {
          headers: { 'user-agent': WEB_USER_AGENT, accept: 'text/html,application/xhtml+xml' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
        pageJar,
        region,
        12,
      );
      const html = await pageResponse.text();
      const foundKey = /appKey\s*:\s*["']([^"']+)["']/.exec(html)?.[1] ?? '';
      const foundWebAppId = /teaAppId["']?\s*:\s*["']?(\d+)/.exec(html)?.[1];
      if (foundWebAppId) webAppId = foundWebAppId;
      if (foundKey) {
        appKey = foundKey;
        break;
      }
    } catch (error) {
      lastPageError = error;
    }
  }
  if (!appKey && region.defaultAppKey) {
    // Frontier ticket and user profile already verified the session; fall back to the public SaaS appKey when
    // an enterprise tenant's messenger HTML enforces an interactive SSO redirect loop.
    appKey = region.defaultAppKey;
  }
  if (!appKey) {
    if (lastPageError instanceof LarkAuthError) throw lastPageError;
    throw new LarkAuthError('LARK_APP_KEY_MISSING', '登录成功，但网页端 appKey 读取失败，请稍后重试或改用 Cookie 导入');
  }

  await fetchWithRegionJar(
    fetcher,
    `${region.apiHost}/accounts/csrf?_t=${Date.now()}`,
    {
      method: 'POST',
      headers: {
        'user-agent': WEB_USER_AGENT,
        'x-app-id': '12',
        'x-api-version': '1.0.8',
        'x-device-info': 'platform=websdk',
        'x-lgw-os-type': '1',
        'x-lgw-terminal-type': '2',
        origin: region.webOrigin,
        referer: `${region.webOrigin}/`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
    jar,
    region,
  ).catch(() => undefined);

  return {
    region: region.name,
    cookies: jar.toObject(),
    cookieEntries: jar.toDetailed(),
    savedAt: input.savedAt ?? Date.now(),
    deviceId: jar.get('passport_web_did') || deviceId,
    appKey,
    userId: account.userId,
    csrfToken: jar.get('swp_csrf_token'),
    webAppId,
    account,
  };
}

export async function importCookieString(input: {
  cookie: string;
  region: LarkRegionName;
  fetcher?: FetchLike;
}): Promise<LarkWebCredentials> {
  const cookies: Record<string, string> = {};
  for (const part of input.cookie.trim().split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) cookies[name] = value;
  }
  if (!cookies.session) {
    throw new LarkAuthError('LARK_SESSION_MISSING', 'Cookie 中缺少 session，请确认从飞书网页版复制完整');
  }
  return validateCredentials({ region: input.region, cookies, fetcher: input.fetcher });
}

export async function loadWebCredentials(file: string): Promise<LarkWebCredentials | undefined> {
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LarkWebCredentials>;
    if (!parsed.userId || !parsed.appKey || !parsed.cookies?.session) return undefined;
    return {
      region: parsed.region === 'lark' ? 'lark' : 'feishu',
      cookies: parsed.cookies,
      ...(parsed.cookieEntries ? { cookieEntries: parsed.cookieEntries } : {}),
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
      deviceId: parsed.deviceId ?? '',
      appKey: parsed.appKey,
      userId: parsed.userId,
      csrfToken: parsed.csrfToken ?? '',
      webAppId: parsed.webAppId ?? '',
      account: parsed.account ?? { userId: parsed.userId, name: parsed.userId },
    };
  } catch {
    return undefined;
  }
}

export async function saveWebCredentials(file: string, creds: LarkWebCredentials): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(creds, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => undefined);
  await rename(tmp, file);
}

export async function clearWebCredentials(file: string): Promise<void> {
  try {
    await rm(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
