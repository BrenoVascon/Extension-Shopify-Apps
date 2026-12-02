// Instala o app na loja pelo OAuth e devolve o token offline (shpat_).
// O retorno do OAuth é capturado sozinho, sem colar a URL de callback:
// - redirect da própria extensão (*.chromiumapp.org) → chrome.identity;
// - redirect em localhost (padrão do gerador de shpat) → aba vigiada pela extensão.
import { t } from './i18n.js';

export function getRedirectUrl() {
  return chrome.identity.getRedirectURL('shopify');
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

const parseUrl = (value) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

// Escolhe, entre os redirects cadastrados no app, um que a extensão consegue capturar.
export function pickCapturableRedirect(redirectUrls) {
  const own = getRedirectUrl();
  if (redirectUrls.includes(own)) return own;
  return (
    redirectUrls.find((url) => {
      const parsed = parseUrl(url);
      return parsed?.protocol === 'http:' && LOCAL_HOSTS.has(parsed.hostname);
    }) ?? null
  );
}

const sameEndpoint = (candidate, redirectUrl) => {
  const a = parseUrl(candidate);
  const b = parseUrl(redirectUrl);
  return Boolean(a && b) && a.origin === b.origin && a.pathname === b.pathname;
};

function captureRedirectInTab(authorizeUrl, redirectUrl) {
  return new Promise((resolve, reject) => {
    let tabId = null;

    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };
    const onUpdated = (id, change) => {
      if (id !== tabId || !change.url || !sameEndpoint(change.url, redirectUrl)) return;
      cleanup();
      chrome.tabs.remove(id).catch(() => {});
      resolve(change.url);
    };
    const onRemoved = (id) => {
      if (id !== tabId) return;
      cleanup();
      reject(new Error(t('err.tabClosed')));
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.create({ url: authorizeUrl }).then(
      (tab) => {
        tabId = tab.id;
      },
      (error) => {
        cleanup();
        reject(error);
      }
    );
  });
}

// expiring: pede token offline expirável (com refresh token). A Shopify exige
// isso de apps criados a partir de 01/12/2026: os outros recebem 403 na Admin API.
export async function installAndGetOfflineToken({ shopDomain, clientId, clientSecret, scopes, redirectUrl, expiring = false }) {
  const state = crypto.randomUUID();
  const authorizeUrl = new URL(`https://${shopDomain}/admin/oauth/authorize`);
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUrl, state });
  // Sem escopos, a Shopify usa os da configuração do app.
  if (scopes?.length) params.set('scope', scopes.join(','));
  authorizeUrl.search = params;

  const callbackUrl =
    redirectUrl === getRedirectUrl()
      ? await chrome.identity.launchWebAuthFlow({ url: authorizeUrl.toString(), interactive: true })
      : await captureRedirectInTab(authorizeUrl.toString(), redirectUrl);

  const callbackParams = new URL(callbackUrl).searchParams;

  const oauthError = callbackParams.get('error_description') ?? callbackParams.get('error');
  if (oauthError) throw new Error(t('err.installRefused', { error: oauthError }));
  if (callbackParams.get('state') !== state) {
    throw new Error(t('err.state'));
  }
  if (callbackParams.get('shop') !== shopDomain) {
    throw new Error(t('err.shopMismatch'));
  }
  if (!(await isValidHmac(callbackParams, clientSecret))) {
    throw new Error(t('err.hmac'));
  }

  return exchangeCodeForToken({
    shopDomain,
    clientId,
    clientSecret,
    code: callbackParams.get('code'),
    expiring
  });
}

const expiryFrom = (seconds, issuedAt) => (Number(seconds) > 0 ? issuedAt + Number(seconds) * 1000 : null);

const parseScopes = (scope) =>
  String(scope ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .sort();

// Escopo pedido está coberto se foi concedido ou se veio a versão de escrita
// dele (write_x inclui read_x; vale também para unauthenticated_ e customer_).
export function coversScopes(granted, requested) {
  const grantedSet = new Set(granted);
  return requested.every((scope) => grantedSet.has(scope) || grantedSet.has(scope.replace(/(^|_)read_/, '$1write_')));
}

export const SHOP_NOT_PERMITTED = 'shop_not_permitted';

// Client credentials: só para loja da mesma organização do app, com o app já
// instalado. Sem redirect nem refresh token: o token vale 24 h e se pede outro
// com o mesmo POST. É o que o ERP usa para pedir token sozinho.
export async function requestClientCredentialsToken({ shopDomain, clientId, clientSecret }) {
  const issuedAt = Date.now();
  const response = await fetch(`https://${shopDomain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString()
  });

  const text = await response.text().catch(() => '');
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    // Erro pode vir como texto puro ("Oauth error shop_not_permitted: ...").
  }
  if (!response.ok || !body.access_token) {
    const detail = body.error_description ?? body.error ?? (text.startsWith('<') ? '' : text.slice(0, 200));
    const error = new Error(t('err.clientCredentials', { detail: `${response.status}${detail ? `: ${detail}` : ''}` }));
    error.code = new RegExp(SHOP_NOT_PERMITTED).test(`${body.error ?? ''} ${text}`) ? SHOP_NOT_PERMITTED : body.error ?? null;
    throw error;
  }

  return {
    accessToken: body.access_token,
    issuedAt,
    expiresAt: expiryFrom(body.expires_in, issuedAt),
    refreshToken: null,
    refreshExpiresAt: null,
    grantedScopes: parseScopes(body.scope)
  };
}

async function exchangeCodeForToken({ shopDomain, clientId, clientSecret, code, expiring }) {
  const params = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code });
  if (expiring) params.set('expiring', '1');

  const issuedAt = Date.now();
  const response = await fetch(`https://${shopDomain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: params.toString()
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    const detail = body.error_description ?? body.error;
    throw new Error(t('err.exchange', { detail: `${response.status}${detail ? `: ${detail}` : ''}` }));
  }

  // Token expirável vem com expires_in e refresh_token; o sem expiração não traz nenhum dos dois.
  return {
    accessToken: body.access_token,
    issuedAt,
    expiresAt: expiryFrom(body.expires_in, issuedAt),
    refreshToken: body.refresh_token ?? null,
    refreshExpiresAt: expiryFrom(body.refresh_token_expires_in, issuedAt),
    grantedScopes: parseScopes(body.scope)
  };
}

async function isValidHmac(params, clientSecret) {
  const receivedHmac = params.get('hmac');
  if (!receivedHmac) return false;

  const message = [...params.entries()]
    .filter(([key]) => key !== 'hmac' && key !== 'signature')
    .sort(([keyA], [keyB]) => keyA.localeCompare(keyB))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');

  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(clientSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message));
  const computedHmac = [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

  return computedHmac === receivedHmac;
}
