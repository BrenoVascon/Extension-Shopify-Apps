// Passo a passo em texto puro para quem vai integrar (ex.: o time do ERP):
// credenciais, como pedir ou renovar o token e como usar na Admin API.
// O texto leva o client secret e tokens: é para mandar por canal seguro.

const LOCALES = { pt: 'pt-BR', en: 'en' };
const DEFAULT_API_VERSION = '2026-10';

const formatDateTime = (timestamp, language) =>
  new Date(timestamp).toLocaleString(LOCALES[language] ?? 'en', { dateStyle: 'short', timeStyle: 'short' });

const TEXT = {
  pt: {
    title: (app) => `Integração Shopify: ${app}`,
    shop: 'Loja',
    credentials: 'CREDENCIAIS DO APP (não mudam; guarde como senha)',
    response: 'Resposta:',
    useTitle: 'USAR O TOKEN',
    use: 'Envie o access_token no header X-Shopify-Access-Token em cada chamada à Admin API. Exemplo:',
    scopes: (n) => `Escopos concedidos (${n}):`,

    ccSteps: (n) => `${n}. PEDIR O TOKEN DE ACESSO`,
    ccWhenTitle: 'QUANDO PEDIR DE NOVO',
    ccWhen: [
      'O token vale 24 horas (expires_in, em segundos).',
      'Guarde o token e a hora em que vence. Peça outro com o mesmo POST quando faltar pouco (ex.: 1 hora antes) ou se a Shopify responder 401.',
      'Não existe refresh token: dá para pedir um token novo a qualquer hora, de qualquer rotina.'
    ],
    curl: 'Exemplo com curl:',

    initialTokens: (date) => `TOKENS INICIAIS (gerados em ${date}; guarde como senha)`,
    expiresAt: (date) => `expira em ${date}`,
    validUntil: (date) => `vale até ${date}`,
    refreshTitle: 'RENOVAR O TOKEN',
    refreshCurrent: '<refresh_token atual>',
    refreshRulesTitle: 'REGRAS DA RENOVAÇÃO',
    refreshRules: [
      'Renove quando faltar pouco para o access token vencer (expires_in, em segundos) ou se a Shopify responder 401.',
      'A resposta traz um refresh_token NOVO. Salve o access_token e o refresh_token juntos e use o novo na próxima renovação: o anterior para de valer.',
      'Só uma rotina deve renovar, para duas não se atropelarem.',
      'Se a renovação falhar por rede ou timeout, repita com o mesmo refresh_token.',
      'Cada renovação estende o refresh token por 90 dias. Se o ERP ficar mais de 90 dias sem renovar, é preciso gerar os tokens de novo.',
      'Se o app tiver IP allowlist no Dev Dashboard, o IP de saída do ERP precisa estar nela.'
    ],

    permanentToken: 'ACCESS TOKEN (não expira enquanto o app estiver instalado; guarde como senha)'
  },
  en: {
    title: (app) => `Shopify integration: ${app}`,
    shop: 'Store',
    credentials: "APP CREDENTIALS (they don't change; treat them like passwords)",
    response: 'Response:',
    useTitle: 'USE THE TOKEN',
    use: 'Send the access_token in the X-Shopify-Access-Token header on every Admin API call. Example:',
    scopes: (n) => `Granted scopes (${n}):`,

    ccSteps: (n) => `${n}. REQUEST AN ACCESS TOKEN`,
    ccWhenTitle: 'WHEN TO REQUEST AGAIN',
    ccWhen: [
      'The token lasts 24 hours (expires_in, in seconds).',
      'Store the token and when it expires. Request another with the same POST shortly before it expires (e.g. 1 hour before) or when Shopify responds 401.',
      "There's no refresh token: you can request a new token at any time, from any job."
    ],
    curl: 'curl example:',

    initialTokens: (date) => `INITIAL TOKENS (issued ${date}; treat them like passwords)`,
    expiresAt: (date) => `expires ${date}`,
    validUntil: (date) => `valid until ${date}`,
    refreshTitle: 'RENEW THE TOKEN',
    refreshCurrent: '<current refresh_token>',
    refreshRulesTitle: 'RENEWAL RULES',
    refreshRules: [
      'Renew shortly before the access token expires (expires_in, in seconds) or when Shopify responds 401.',
      'The response has a NEW refresh_token. Save the access_token and refresh_token together and use the new one next time: the previous one stops working.',
      'Only one job should renew, so two jobs never race each other.',
      'If a renewal fails with a network error or timeout, retry with the same refresh_token.',
      "Each renewal extends the refresh token by 90 days. If the ERP doesn't renew for more than 90 days, the tokens must be generated again.",
      "If the app has an IP allowlist in the Dev Dashboard, the ERP's outgoing IP must be on it."
    ],

    permanentToken: "ACCESS TOKEN (doesn't expire while the app is installed; treat it like a password)"
  }
};

const bullets = (items) => items.map((item) => `- ${item}`).join('\n');

function useSection(text, shop, apiVersion, step) {
  return [
    `${step ? `${step}. ` : ''}${text.useTitle}`,
    text.use,
    `POST https://${shop}/admin/api/${apiVersion}/graphql.json`,
    'X-Shopify-Access-Token: <access_token>',
    'Content-Type: application/json',
    '',
    '{"query": "{ shop { name } }"}'
  ].join('\n');
}

function clientCredentialsBody(text, { shop, result }) {
  const form = `grant_type=client_credentials&client_id=${result.clientId}&client_secret=${result.clientSecret}`;
  return [
    [text.credentials, `Client ID: ${result.clientId}`, `Client secret: ${result.clientSecret}`].join('\n'),
    [
      text.ccSteps(1),
      `POST https://${shop}/admin/oauth/access_token`,
      'Content-Type: application/x-www-form-urlencoded',
      '',
      form,
      '',
      text.response,
      '{"access_token": "shpat_...", "scope": "...", "expires_in": 86399}'
    ].join('\n'),
    useSection(text, shop, result.shopInfo?.apiVersion ?? DEFAULT_API_VERSION, 2),
    [`3. ${text.ccWhenTitle}`, bullets(text.ccWhen)].join('\n'),
    [
      text.curl,
      `curl -X POST "https://${shop}/admin/oauth/access_token" \\`,
      '  -d grant_type=client_credentials \\',
      `  -d client_id=${result.clientId} \\`,
      `  -d client_secret=${result.clientSecret}`
    ].join('\n')
  ];
}

function expiringBody(text, { shop, result, language, issuedAt }) {
  const when = (timestamp) => formatDateTime(timestamp, language);
  return [
    [text.credentials, `Client ID: ${result.clientId}`, `Client secret: ${result.clientSecret}`].join('\n'),
    [
      text.initialTokens(when(issuedAt)),
      `Access token: ${result.accessToken} (${text.expiresAt(when(result.expiresAt))})`,
      `Refresh token: ${result.refreshToken}${result.refreshExpiresAt ? ` (${text.validUntil(when(result.refreshExpiresAt))})` : ''}`
    ].join('\n'),
    useSection(text, shop, result.shopInfo?.apiVersion ?? DEFAULT_API_VERSION, 1),
    [
      `2. ${text.refreshTitle}`,
      `POST https://${shop}/admin/oauth/access_token`,
      'Content-Type: application/x-www-form-urlencoded',
      '',
      `grant_type=refresh_token&client_id=${result.clientId}&client_secret=${result.clientSecret}&refresh_token=${text.refreshCurrent}`,
      '',
      text.response,
      '{"access_token": "shpat_...", "scope": "...", "expires_in": 3600, "refresh_token": "shprt_...", "refresh_token_expires_in": 7776000}'
    ].join('\n'),
    [`3. ${text.refreshRulesTitle}`, bullets(text.refreshRules)].join('\n')
  ];
}

function permanentBody(text, { shop, result }) {
  return [[text.permanentToken, result.accessToken].join('\n'), useSection(text, shop, result.shopInfo?.apiVersion ?? DEFAULT_API_VERSION)];
}

export function buildIntegrationInstructions(job, language) {
  const text = TEXT[language] ?? TEXT.en;
  const { result } = job;
  const context = { shop: job.shop, result, language, issuedAt: result.issuedAt ?? job.startedAt };

  let body;
  if (result.method === 'clientCredentials') body = clientCredentialsBody(text, context);
  else if (result.refreshToken) body = expiringBody(text, context);
  else body = permanentBody(text, context);

  const scopes = result.grantedScopes?.length ? [[text.scopes(result.grantedScopes.length), result.grantedScopes.join(', ')].join('\n')] : [];
  return [[text.title(job.title), `${text.shop}: ${job.shop}`].join('\n'), ...body, ...scopes].join('\n\n');
}
