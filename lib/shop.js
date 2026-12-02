import { t } from './i18n.js';

// Normaliza o que o usuário digitou para `loja.myshopify.com`.
// Aceita `loja`, `loja.myshopify.com`, `https://loja.myshopify.com/admin` etc.
// Retorna null para qualquer coisa que não seja um domínio myshopify, para
// nunca mandar credenciais a um host arbitrário.
export function normalizeShop(input) {
  let shop = String(input ?? '').trim().toLowerCase();
  if (!shop) return null;

  shop = shop
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/^\.+|\.+$/g, '');

  if (!shop.includes('.')) shop = `${shop}.myshopify.com`;

  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop) ? shop : null;
}

// Versões da Admin API tentadas no teste do token, da mais nova para a mais
// antiga: a Shopify aposenta versões e uma constante única passaria a dar 404.
const ADMIN_API_VERSIONS = ['2026-10', '2026-07', '2026-04', '2026-01', '2025-10'];

const SHOP_QUERY = `{ shop { name myshopifyDomain currencyCode plan { publicDisplayName } } }`;

// Código do erro em que a Shopify recusa o token por não expirar: quem chama
// pode pedir um token expirável e tentar de novo.
export const NON_EXPIRING_REJECTED = 'non-expiring-rejected';

// Texto de erro que a Shopify manda no corpo (`errors` pode ser texto, lista ou objeto).
async function readErrorDetail(response) {
  const text = (await response.text().catch(() => '')).trim();
  let errors = null;
  try {
    const body = JSON.parse(text);
    errors = body?.errors ?? body?.error_description ?? body?.error ?? null;
  } catch {
    // HTML de página de erro não ajuda ninguém no popup.
    return text.startsWith('<') ? '' : text.slice(0, 300);
  }
  if (typeof errors === 'string') return errors;
  if (Array.isArray(errors)) return errors.map((error) => error?.message ?? String(error)).join('; ');
  return errors ? JSON.stringify(errors) : '';
}

// Na GraphQL Admin API, escopo faltando volta 200 com ACCESS_DENIED, não 403.
// Um 403 é token sem expiração recusado, IP fora da allowlist do app ou loja bloqueada.
async function forbiddenError(response) {
  const detail = await readErrorDetail(response);
  if (/non-expiring/i.test(detail)) {
    const error = new Error(t('err.nonExpiring'));
    error.code = NON_EXPIRING_REJECTED;
    return error;
  }
  return new Error(detail ? t('err.token403', { detail }) : t('err.token403Generic'));
}

// Prova que o token autentica e lê a identidade da loja.
export async function testAdminToken(shopDomain, accessToken) {
  let lastStatus = 404;

  for (const apiVersion of ADMIN_API_VERSIONS) {
    const response = await fetch(`https://${shopDomain}/admin/api/${apiVersion}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': accessToken },
      body: JSON.stringify({ query: SHOP_QUERY })
    });

    lastStatus = response.status;
    if (response.status === 404) continue;
    if (response.status === 401) throw new Error(t('err.token401'));
    if (response.status === 403) throw await forbiddenError(response);

    const body = await response.json().catch(() => null);
    if (body?.errors?.length) throw new Error(body.errors.map((error) => error.message).join('; '));
    if (!response.ok || !body?.data?.shop) throw new Error(t('err.shopStatus', { status: response.status }));

    return { apiVersion, shop: body.data.shop };
  }

  throw new Error(t('err.noApiVersion', { status: lastStatus }));
}
