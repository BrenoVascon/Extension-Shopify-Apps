// O popup fecha sempre que outra janela ganha foco (aba de login, tela de
// autorização da loja). Por isso o login e as tarefas rodam aqui no service
// worker, e o estado fica em chrome.storage.session para o popup redesenhar
// quando for aberto de novo.
import { startDeviceLogin, waitForDeviceLogin, logout } from './lib/identity.js';
import { createApp, deployVersion, getClientSecret, getAppDetails, updateApp } from './lib/platform.js';
import {
  getRedirectUrl,
  pickCapturableRedirect,
  installAndGetOfflineToken,
  requestClientCredentialsToken,
  coversScopes,
  SHOP_NOT_PERMITTED
} from './lib/oauth.js';
import { normalizeShop, testAdminToken, NON_EXPIRING_REJECTED } from './lib/shop.js';
import { loadLanguage, t } from './lib/i18n.js';
import { LOGIN_KEY, JOB_KEY, JOB_STEPS } from './lib/state.js';

const LOCALHOST_REDIRECT = 'http://localhost/';

const setLogin = (login) => chrome.storage.session.set({ [LOGIN_KEY]: login });
const setJob = (job) => chrome.storage.session.set({ [JOB_KEY]: job });

// Chamadas de API da extensão renovam o tempo de vida do service worker;
// sem isso ele pode ser encerrado enquanto você autoriza na outra janela.
function keepAlive() {
  const timer = setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
  return () => clearInterval(timer);
}

async function reopenPopup() {
  try {
    await chrome.action.openPopup();
  } catch {
    // Sem janela focada (ou com o popup já aberto) o Chrome não abre; o badge avisa.
  }
}

function setActionBadge(status) {
  const badge = { done: ['✓', '#3fbf74'], error: ['!', '#f0645a'] }[status];
  chrome.action.setBadgeText({ text: badge?.[0] ?? '' });
  if (badge) chrome.action.setBadgeBackgroundColor({ color: badge[1] });
}

/* ---------- Login ---------- */

let loginRun = null;

async function runLogin() {
  const runId = crypto.randomUUID();
  loginRun = runId;
  const stopKeepAlive = keepAlive();
  let tabId = null;

  try {
    await loadLanguage();
    const login = await startDeviceLogin();
    await setLogin({ status: 'waiting', userCode: login.userCode, verificationUrl: login.verificationUrl });
    ({ id: tabId } = await chrome.tabs.create({ url: login.verificationUrl }));

    await waitForDeviceLogin(login, { signal: { get aborted() { return loginRun !== runId; } } });
    await setLogin({ status: 'idle' });
    if (tabId !== null) chrome.tabs.remove(tabId).catch(() => {});
    await reopenPopup();
  } catch (error) {
    if (loginRun === runId) await setLogin({ status: 'error', error: error.message });
  } finally {
    stopKeepAlive();
  }
}

/* ---------- Tarefas ---------- */

let jobRunning = false;

// Gera o acesso de um app existente. Loja da organização: client credentials,
// sem mexer no app. Outra loja: instala pelo OAuth e, se o app não tiver um
// redirect que a extensão capture, adiciona http://localhost/ (nova versão, resto intacto).
async function tokenFlow(job, step, input) {
  const shopDomain = normalizeShop(input.shopDomain);
  if (!shopDomain) throw new Error(t('err.invalidStore'));
  job.shop = shopDomain;

  const details = await step('config', () => getAppDetails(input.clientId));
  job.title = details.name;

  const clientSecret = await step('credentials', () => getClientSecret(details.clientId));
  // Os mesmos escopos da versão ativa do app.
  const app = { shopDomain, clientId: details.clientId, clientSecret, scopes: details.scopes };

  const direct = await tryClientCredentials(step, app);
  if (direct.token) {
    step.skip('redirect');
    step.skip('install');
    return testClientCredentials(job, step, app, direct.token);
  }

  let redirectUrl = pickCapturableRedirect(details.redirectUrls);
  if (redirectUrl) {
    step.skip('redirect');
  } else {
    if (!details.editable) {
      throw new Error(t('err.noRedirect', { modules: details.extensions.join(', '), url: LOCALHOST_REDIRECT }));
    }
    await step('redirect', () =>
      updateApp(details, { redirectUrls: [...details.redirectUrls, LOCALHOST_REDIRECT] })
    );
    redirectUrl = LOCALHOST_REDIRECT;
  }

  // Loja da organização com o app ainda não instalado (ou com escopo novo a
  // aprovar): depois do OAuth, o client credentials passa a funcionar.
  return installAndTest(job, step, { ...app, redirectUrl, tryClientCredentials: !direct.notInOrg });
}

async function createFlow(job, step, input) {
  const shopDomain = normalizeShop(input.shopDomain);
  if (!shopDomain) throw new Error(t('err.invalidStore'));
  job.shop = shopDomain;

  const redirectUrl = getRedirectUrl();
  const appConfig = {
    name: input.appName,
    scopes: input.scopes,
    redirectUrls: [redirectUrl, LOCALHOST_REDIRECT],
    appUrl: redirectUrl
  };
  const created = await step('create', () => createApp(input.organizationId, appConfig));
  await step('version', () => deployVersion(created.appId, appConfig));

  const clientSecret = await step('credentials', () => getClientSecret(created.clientId));
  return installAndTest(job, step, {
    shopDomain,
    clientId: created.clientId,
    clientSecret,
    scopes: input.scopes,
    redirectUrl,
    // App criado agora: a Shopify só aceita token expirável.
    expiring: true,
    tryClientCredentials: true
  });
}

// Só vale se o token já cobre os escopos do app: escopo novo precisa ser
// aprovado na loja, e isso só o OAuth faz.
async function tryClientCredentials(step, app) {
  try {
    const token = await step('clientCredentials', () => requestClientCredentialsToken(app));
    if (coversScopes(token.grantedScopes, app.scopes)) return { token };
  } catch (error) {
    step.skip('clientCredentials');
    return { notInOrg: error.code === SHOP_NOT_PERMITTED };
  }
  step.skip('clientCredentials');
  return { notInOrg: false };
}

// Instala pelo OAuth. Loja da organização: troca o token do OAuth pelo client
// credentials, que o ERP consegue pedir sozinho. Outra loja: fica com o token
// do OAuth. Apps criados a partir de 01/12/2026 só aceitam token expirável;
// para app existente tenta primeiro o sem expiração (o mais prático numa
// integração e o que não mexe em quem já usa o app) e, se a Shopify recusar,
// autoriza de novo pedindo o expirável.
async function installAndTest(job, step, install) {
  const token = await step('install', () => installAndGetOfflineToken(install));

  if (install.tryClientCredentials) {
    const direct = await requestClientCredentialsToken(install).catch(() => null);
    if (direct && coversScopes(direct.grantedScopes, install.scopes)) {
      return testClientCredentials(job, step, install, direct);
    }
  }

  try {
    await testOAuthToken(job, step, install, token);
  } catch (error) {
    if (error.code !== NON_EXPIRING_REJECTED || install.expiring) throw error;
    job.result = null;
    step.reset('test');
    const expiringToken = await step(
      'install',
      () => installAndGetOfflineToken({ ...install, expiring: true }),
      'installExpiring'
    );
    await testOAuthToken(job, step, install, expiringToken);
  }
}

// O client secret só vai para o resultado quando quem usa o token precisa
// dele: para pedir token (client credentials) ou renovar (token expirável).
async function testClientCredentials(job, step, app, token) {
  job.result = { method: 'clientCredentials', ...token, clientId: app.clientId, clientSecret: app.clientSecret };
  await testToken(job, step, app.shopDomain, token.accessToken);
}

async function testOAuthToken(job, step, install, token) {
  job.result = {
    method: 'oauth',
    ...token,
    clientId: install.clientId,
    clientSecret: token.refreshToken ? install.clientSecret : null
  };
  await testToken(job, step, install.shopDomain, token.accessToken);
}

async function testToken(job, step, shopDomain, accessToken) {
  const tested = await step('test', () => testAdminToken(shopDomain, accessToken));
  job.result.shopInfo = { ...tested.shop, apiVersion: tested.apiVersion };
}

async function editFlow(job, step, input) {
  const details = await step('config', () => getAppDetails(input.clientId));
  job.title = details.name;
  await step('version', () => updateApp(details, input.patch));
  job.title = input.patch.name ?? details.name;
  job.result = { edited: true };
}

const FLOWS = { token: tokenFlow, create: createFlow, edit: editFlow };

async function runJob(kind, input) {
  jobRunning = true;
  const stopKeepAlive = keepAlive();
  await loadLanguage();

  const job = {
    kind,
    status: 'running',
    title: input.appName ?? '',
    shop: kind === 'edit' ? null : input.shopDomain,
    steps: JOB_STEPS[kind].map((id) => ({ id, status: 'pending' })),
    error: null,
    result: null,
    startedAt: Date.now()
  };

  const save = () => setJob(structuredClone(job));
  const findStep = (id) => job.steps.find((item) => item.id === id);
  // label: troca o texto da etapa (chave `step.<label>`), ex.: ao repetir a autorização.
  const step = async (id, action, label) => {
    const current = findStep(id);
    current.status = 'running';
    if (label) current.label = label;
    await save();
    try {
      const value = await action();
      current.status = 'done';
      await save();
      return value;
    } catch (error) {
      current.status = 'failed';
      throw error;
    }
  };
  step.skip = (id) => {
    findStep(id).status = 'skipped';
  };
  step.reset = (id) => {
    findStep(id).status = 'pending';
  };

  setActionBadge(null);
  await save();

  try {
    await FLOWS[kind](job, step, input);
    job.status = 'done';
  } catch (error) {
    job.status = 'error';
    job.error = error.message;
  } finally {
    jobRunning = false;
    stopKeepAlive();
    await save();
    setActionBadge(job.status);
    await reopenPopup();
  }
}

/* ---------- Mensagens do popup ---------- */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handlers = {
    login: () => {
      runLogin();
    },
    logout: async () => {
      loginRun = null;
      await logout();
      await setLogin({ status: 'idle' });
    },
    'start-job': async () => {
      if (!FLOWS[message.kind]) throw new Error(`Unknown job: ${message.kind}`);
      if (jobRunning) {
        await loadLanguage();
        throw new Error(t('err.busy'));
      }
      runJob(message.kind, message.input);
    },
    'clear-job': async () => {
      if (jobRunning) return;
      await chrome.storage.session.remove(JOB_KEY);
      setActionBadge(null);
    }
  };

  const handler = handlers[message?.type];
  if (!handler) return false;

  Promise.resolve()
    .then(handler)
    .then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error.message })
    );
  return true;
});

// Service worker novo = qualquer tarefa "em andamento" salva foi interrompida.
// As checagens de jobRunning/loginRun evitam marcar a tarefa que acabou de começar.
chrome.storage.session.get([JOB_KEY, LOGIN_KEY]).then(async (stored) => {
  await loadLanguage();
  if (!jobRunning && stored[JOB_KEY]?.status === 'running') {
    setJob({ ...stored[JOB_KEY], status: 'error', error: t('err.interrupted') });
  }
  if (loginRun === null && stored[LOGIN_KEY]?.status === 'waiting') {
    setLogin({ status: 'idle' });
  }
});
