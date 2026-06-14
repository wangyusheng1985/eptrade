import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const DEFAULTS = {
  dashboardUrl: 'https://www.eptrade.cn/ui-oss-portal/dashboard',
  loginUrl: 'https://u.eptrade.cn/usercenter/login',
  profileDir: '.auth/eptrade-profile',
};

const config = {
  username: process.env.EPTRADE_USERNAME,
  password: process.env.EPTRADE_PASSWORD,
  profileDir: process.env.EPTRADE_PROFILE_DIR || DEFAULTS.profileDir,
  dashboardUrl: process.env.EPTRADE_DASHBOARD_URL || DEFAULTS.dashboardUrl,
  loginUrl: process.env.EPTRADE_LOGIN_URL || DEFAULTS.loginUrl,
  headless: process.env.EPTRADE_HEADLESS === '1',
  keepBrowserOpen: process.env.EPTRADE_KEEP_BROWSER_OPEN !== '0',
  loginNavigationTimeout: Number(process.env.EPTRADE_LOGIN_NAVIGATION_TIMEOUT || 180000),
  loginFormTimeout: Number(process.env.EPTRADE_LOGIN_FORM_TIMEOUT || 180000),
  loginOutcomeTimeout: Number(process.env.EPTRADE_LOGIN_OUTCOME_TIMEOUT || 180000),
  sliderPanelTimeout: Number(process.env.EPTRADE_SLIDER_PANEL_TIMEOUT || 60000),
  sliderAutomation: {
    enabled: process.env.EPTRADE_SLIDER_AUTOMATION === '1',
    distance: Number(process.env.EPTRADE_SLIDER_DISTANCE || 0),
    handleSelector: process.env.EPTRADE_SLIDER_HANDLE_SELECTOR || '',
    trackSelector: process.env.EPTRADE_SLIDER_TRACK_SELECTOR || '',
  },
};

const LOGIN_SELECTORS = {
  username: [
    'input[name="username"]',
    'input[name="account"]',
    'input[name="loginName"]',
    'input[placeholder*="账号"]',
    'input[placeholder*="用户名"]',
    'input[type="text"]',
  ],
  password: [
    'input[name="password"]',
    'input[placeholder*="密码"]',
    'input[type="password"]',
  ],
  submit: [
    '.login-btn',
    'button[type="submit"]',
    'button:has-text("登录")',
    'button:has-text("登 录")',
    '.login button',
  ],
  sliderHints: [
    '#tianai-captcha-slider-move-btn',
    '.slider-move-btn',
  ],
  sliderHandles: [
    '#tianai-captcha-slider-move-btn',
    '.slider-move-btn',
    '[class*="slider"][class*="button"]',
    '[class*="slider"][class*="handle"]',
    '[class*="slider"] button',
    '[class*="captcha"] button',
    '.slider-button',
    '.slider-handle',
    '.verify-move-block',
    '.verify-slider',
  ],
  sliderTracks: [
    '.slider-move-track',
    '.slider-move',
    '[class*="slider"][class*="track"]',
    '[class*="slider"][class*="bar"]',
    '[class*="captcha"][class*="track"]',
    '.slider-track',
    '.verify-bar-area',
  ],
  sliderTriggers: [
    '.tac-check-button',
    'button:has-text("请完成安全验证")',
  ],
  loginEntry: [
    'text="登录"',
    'text="登 录"',
    '[class*="login"]',
  ],
};

async function main() {
  assertConfig();
  await fs.mkdir(config.profileDir, { recursive: true });

  const context = await chromium.launchPersistentContext(path.resolve(config.profileDir), {
    headless: config.headless,
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
  });

  const page = context.pages()[0] || await context.newPage();
  attachDebugNetworkLogging(page);
  let loginSucceeded = false;
  try {
    await ensureLoggedIn(page);
    loginSucceeded = true;
    console.log(`Login succeeded. Current page: ${page.url()}`);
    if (config.keepBrowserOpen) {
      console.log('Browser will remain open. Press Ctrl+C to stop this process.');
      await new Promise(() => {});
    }
  } finally {
    if (!config.keepBrowserOpen || !loginSucceeded) {
      await context.close();
    }
  }
}

function attachDebugNetworkLogging(page) {
  if (process.env.EPTRADE_DEBUG_NETWORK !== '1') return;

  page.on('request', (request) => {
    const url = request.url();
    if (/userCenterServer|captcha|login|authorize/i.test(url)) {
      console.warn(`REQ ${request.method()} ${url} ${request.postData() || ''}`);
    }
  });
  page.on('response', async (response) => {
    const url = response.url();
    if (!/userCenterServer|captcha|login|authorize/i.test(url)) return;

    let body = '';
    try {
      body = (await response.text()).slice(0, 500);
    } catch {
      body = '<unavailable>';
    }
    console.warn(`RES ${response.status()} ${url} ${body}`);
  });
}

function assertConfig() {
  const missing = [];
  if (!config.username) missing.push('EPTRADE_USERNAME');
  if (!config.password) missing.push('EPTRADE_PASSWORD');
  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
}

async function ensureLoggedIn(page) {
  await gotoApp(page, config.dashboardUrl);

  if (await isLoggedIn(page)) return;

  await openLoginEntryIfNeeded(page);
  if (!await firstVisible(page, LOGIN_SELECTORS.password)) {
    await gotoLoginPage(page);
  }
  await fillLoginForm(page);

  if (config.sliderAutomation.enabled && await needsSliderVerification(page)) {
    await solveSliderChallenge(page);
  }

  await submitLogin(page);

  const outcome = await waitForLoginOutcome(page);
  if (outcome === 'logged-in') return;
  if (outcome === 'slider') {
    if (config.sliderAutomation.enabled) {
      await solveSliderChallenge(page);
      await submitLogin(page);
      const postSliderOutcome = await waitForLoginOutcome(page);
      if (postSliderOutcome === 'logged-in') return;
      throw new Error(`Login did not complete after slider automation. Outcome: ${postSliderOutcome}`);
    }

    throw new Error(
      'Slider verification is present. Set EPTRADE_SLIDER_AUTOMATION=1 only in an approved test environment, or configure a server-side automation whitelist/internal login endpoint.',
    );
  }

  throw new Error('Login did not complete. Check credentials, selectors, or server-side automation access.');
}

async function gotoApp(page, url) {
  await page.goto(url, { waitUntil: 'commit', timeout: 30000 }).catch((error) => {
    console.warn(`Navigation did not fully commit within timeout: ${error.message}`);
  });
  await waitForPageSettle(page);
}

async function gotoLoginPage(page) {
  await page.goto(config.loginUrl, { waitUntil: 'domcontentloaded', timeout: config.loginNavigationTimeout }).catch((error) => {
    console.warn(`Login page did not reach domcontentloaded within timeout: ${error.message}`);
  });
  await waitForPageSettle(page);

  if (!await firstVisible(page, LOGIN_SELECTORS.password)) {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: config.loginNavigationTimeout }).catch((error) => {
      console.warn(`Login page reload did not reach domcontentloaded within timeout: ${error.message}`);
    });
    await waitForPageSettle(page);
  }
}

async function openLoginEntryIfNeeded(page) {
  if (await firstVisible(page, LOGIN_SELECTORS.password)) return;

  for (const selector of LOGIN_SELECTORS.loginEntry) {
    const locator = page.locator(selector).first();
    if (await locator.isVisible().catch(() => false)) {
      await locator.click();
      await waitForPageSettle(page);
      return;
    }
  }
}

async function fillLoginForm(page) {
  const filledUsername = await fillFirstMatchingInput(page, LOGIN_SELECTORS.username, config.username, config.loginFormTimeout);
  const filledPassword = await fillFirstMatchingInput(page, LOGIN_SELECTORS.password, config.password, config.loginFormTimeout);

  if (!filledUsername || !filledPassword) {
    throw new Error(`Could not find username/password inputs on the login page.\n${await pageDiagnostics(page)}`);
  }
}

async function fillFirstMatchingInput(page, selectors, value, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const locator = page.locator(selector).first();
      if (await locator.count().catch(() => 0)) {
        try {
          await locator.fill(value, { timeout: 3000 });
          return true;
        } catch {
          const assigned = await assignInputValue(page, selector, value).catch(() => false);
          if (assigned) return true;
        }
      }
    }
    await page.waitForTimeout(250);
  }
  return false;
}

async function assignInputValue(page, selector, value) {
  return page.evaluate(({ selector: inputSelector, value: inputValue }) => {
    const input = document.querySelector(inputSelector);
    if (!input) return false;

    const valueSetter = Object.getOwnPropertyDescriptor(input.constructor.prototype, 'value')?.set
      || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (valueSetter) {
      valueSetter.call(input, inputValue);
    } else {
      input.value = inputValue;
    }

    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, { selector, value });
}

async function submitLogin(page) {
  const loginButton = page.locator('.login-btn').first();
  if (await loginButton.count().catch(() => 0)) {
    await loginButton.click({ force: true });
    return;
  }

  const submit = await firstVisible(page, LOGIN_SELECTORS.submit);
  if (submit) {
    await submit.click();
    return;
  }
  await page.keyboard.press('Enter');
}

async function waitForLoginOutcome(page) {
  const deadline = Date.now() + config.loginOutcomeTimeout;
  while (Date.now() < deadline) {
    if (/login|signin/i.test(page.url()) && await hasLikelyAuthState(page)) {
      await gotoApp(page, config.dashboardUrl);
      continue;
    }
    if (await isLoggedIn(page)) return 'logged-in';
    if (await needsSliderVerification(page)) return 'slider';
    await page.waitForTimeout(500);
  }
  return 'unknown';
}

async function isLoggedIn(page) {
  const url = page.url();
  if (/login|signin/i.test(url)) return false;

  const hasLikelyAuth = await hasLikelyAuthState(page);
  const loginInputs = await page.locator('input[type="password"]').count().catch(() => 0);
  const bodyText = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '');
  const hasDashboardContent = /我的工作台|工作台|产品中心/.test(bodyText);
  if (hasLikelyAuth && loginInputs === 0) return true;
  return loginInputs === 0 && url.includes('/dashboard') && hasDashboardContent;
}

async function hasLikelyAuthState(page) {
  return page.evaluate(() => {
    const keys = [...Object.keys(localStorage), ...Object.keys(sessionStorage)];
    return keys.some((key) => /token|ticket|session|auth/i.test(key));
  }).catch(() => false);
}

async function hasSliderChallenge(page) {
  for (const selector of LOGIN_SELECTORS.sliderHints) {
    const locator = page.locator(selector).first();
    const visible = await locator.isVisible().catch(() => false);
    const box = visible ? await locator.boundingBox().catch(() => null) : null;
    if (box) {
      return true;
    }
  }
  return false;
}

async function needsSliderVerification(page) {
  const trigger = await firstVisible(page, LOGIN_SELECTORS.sliderTriggers);
  const text = trigger ? await trigger.innerText().catch(() => '') : '';
  if (/验证成功/.test(text)) return false;
  if (trigger) return true;

  return hasSliderChallenge(page);
}

async function solveSliderChallenge(page) {
  await openSliderPanelIfNeeded(page);

  const handle = config.sliderAutomation.handleSelector
    ? page.locator(config.sliderAutomation.handleSelector).first()
    : await firstVisible(page, LOGIN_SELECTORS.sliderHandles);

  if (!handle || !(await handle.isVisible().catch(() => false))) {
    throw new Error(`Slider challenge is present, but no draggable handle was found.\n${await pageDiagnostics(page)}`);
  }

  const handleBox = await handle.boundingBox();
  if (!handleBox) {
    throw new Error('Slider handle is visible, but Playwright could not read its bounding box.');
  }

  const distance = await resolveSliderDistance(page, handleBox);
  if (!Number.isFinite(distance) || distance <= 0) {
    throw new Error('Slider automation needs EPTRADE_SLIDER_DISTANCE or a detectable slider track width.');
  }

  console.warn(`Dragging slider by ${Math.round(distance)}px.`);
  await dragSlider(page, handle, handleBox, distance);
  await waitForSliderVerified(page);
  await waitForPageSettle(page);
}

async function resolveSliderDistance(page, handleBox) {
  if (config.sliderAutomation.distance > 0) return config.sliderAutomation.distance;

  const imageDistance = await detectSliderDistanceFromImages(page).catch(() => 0);
  if (imageDistance > 0) return imageDistance;

  const track = config.sliderAutomation.trackSelector
    ? page.locator(config.sliderAutomation.trackSelector).first()
    : await firstVisible(page, LOGIN_SELECTORS.sliderTracks);

  const trackBox = track ? await track.boundingBox().catch(() => null) : null;
  if (!trackBox) return 0;

  return Math.max(0, trackBox.width - handleBox.width - 2);
}

async function openSliderPanelIfNeeded(page) {
  if (await firstVisible(page, LOGIN_SELECTORS.sliderHandles)) return;

  const trigger = await firstVisible(page, LOGIN_SELECTORS.sliderTriggers);
  if (!trigger) return;

  await trigger.click();
  const deadline = Date.now() + config.sliderPanelTimeout;
  while (Date.now() < deadline) {
    if (await firstVisible(page, LOGIN_SELECTORS.sliderHandles)) return;
    await page.waitForTimeout(250);
  }
}

async function waitForSliderVerified(page) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const trigger = await firstVisible(page, LOGIN_SELECTORS.sliderTriggers);
    const text = trigger ? await trigger.innerText().catch(() => '') : '';
    if (/验证成功/.test(text)) return;
    await page.waitForTimeout(250);
  }
}

async function detectSliderDistanceFromImages(page) {
  return page.evaluate(async () => {
    const bg = document.querySelector('#tianai-captcha-slider-bg-img');
    const piece = document.querySelector('#tianai-captcha-slider-move-img');
    if (!bg || !piece) return 0;

    await Promise.all([bg, piece].map((img) => {
      if (img.complete && img.naturalWidth) return Promise.resolve();
      return new Promise((resolve, reject) => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', reject, { once: true });
      });
    }));

    const bgRect = bg.getBoundingClientRect();
    const pieceRect = piece.getBoundingClientRect();
    const width = Math.round(bgRect.width);
    const height = Math.round(bgRect.height);
    const pieceWidth = Math.round(pieceRect.width);
    if (!width || !height || !pieceWidth) return 0;

    const bgCanvas = document.createElement('canvas');
    bgCanvas.width = width;
    bgCanvas.height = height;
    const bgCtx = bgCanvas.getContext('2d', { willReadFrequently: true });
    bgCtx.drawImage(bg, 0, 0, width, height);
    const bgData = bgCtx.getImageData(0, 0, width, height).data;

    const minX = Math.max(pieceWidth + 8, 85);
    const pieceCanvas = document.createElement('canvas');
    pieceCanvas.width = pieceWidth;
    pieceCanvas.height = height;
    const pieceCtx = pieceCanvas.getContext('2d', { willReadFrequently: true });
    pieceCtx.drawImage(piece, 0, 0, pieceWidth, height);
    const pieceData = pieceCtx.getImageData(0, 0, pieceWidth, height).data;

    let bestX = 0;
    let bestScore = -1;
    for (let x = minX; x <= width - pieceWidth; x += 1) {
      let score = 0;
      let samples = 0;
      for (let y = 0; y < height; y += 3) {
        for (let px = 0; px < pieceWidth; px += 3) {
          const pieceIndex = (y * pieceWidth + px) * 4;
          if (pieceData[pieceIndex + 3] < 100) continue;
          const bgIndex = (y * width + x + px) * 4;
          const brightness = (bgData[bgIndex] + bgData[bgIndex + 1] + bgData[bgIndex + 2]) / 3;
          score += 255 - brightness;
          samples += 1;
        }
      }
      const averageScore = samples ? score / samples : 0;
      if (averageScore > bestScore) {
        bestScore = averageScore;
        bestX = x;
      }
    }

    return bestX;
  });
}

async function dragSlider(page, handle, handleBox, distance) {
  if (await dragSliderWithDomEvents(handle, distance).catch(() => false)) return;

  const startX = handleBox.x + handleBox.width / 2;
  const startY = handleBox.y + handleBox.height / 2;
  const targetX = startX + distance;

  await page.mouse.move(startX, startY);
  await page.mouse.down();

  const steps = buildDragSteps(distance);
  for (const offset of steps) {
    const progress = offset / distance;
    const yJitter = Math.sin(progress * Math.PI * 3) * 2;
    await page.mouse.move(startX + offset, startY + yJitter);
    await page.waitForTimeout(20 + Math.round(progress * 35));
  }

  await page.mouse.move(targetX, startY);
  await page.waitForTimeout(120);
  await page.mouse.up();
}

async function dragSliderWithDomEvents(handle, distance) {
  return handle.evaluate(async (element, dragDistance) => {
    const rect = element.getBoundingClientRect();
    const startX = rect.x + rect.width / 2;
    const startY = rect.y + rect.height / 2;
    const startTime = Date.now();

    function mouseEvent(type, x, y, buttons = 1) {
      return new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y,
        screenX: x,
        screenY: y,
        pageX: x + window.scrollX,
        pageY: y + window.scrollY,
        button: 0,
        buttons,
      });
    }

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    element.dispatchEvent(mouseEvent('mousedown', startX, startY));
    await sleep(180);

    const count = 72;
    for (let index = 1; index <= count; index += 1) {
      const progress = index / count;
      const eased = 1 - Math.pow(1 - progress, 2.4);
      const x = startX + dragDistance * eased;
      const y = startY + Math.sin(progress * Math.PI * 4) * 2;
      document.dispatchEvent(mouseEvent('mousemove', x, y));
      await sleep(12 + Math.round(progress * 10));
    }

    await sleep(Math.max(80, 900 - (Date.now() - startTime)));
    document.dispatchEvent(mouseEvent('mouseup', startX + dragDistance, startY, 0));
    return true;
  }, distance);
}

function buildDragSteps(distance) {
  const steps = [];
  const count = Math.max(18, Math.min(42, Math.round(distance / 6)));
  for (let index = 1; index <= count; index += 1) {
    const progress = index / count;
    const eased = 1 - Math.pow(1 - progress, 3);
    const overshoot = index === count ? 0 : Math.sin(progress * Math.PI) * 3;
    steps.push(Math.min(distance, Math.round(distance * eased + overshoot)));
  }
  return [...new Set(steps)].filter((value) => value > 0);
}

async function waitForPageSettle(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(1000);
}

async function firstVisible(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (await locator.isVisible().catch(() => false)) return locator;
  }
  return null;
}

async function pageDiagnostics(page) {
  return page.evaluate(() => {
    const inputs = [...document.querySelectorAll('input')].map((el) => ({
      type: el.type,
      name: el.name,
      id: el.id,
      placeholder: el.placeholder,
      className: String(el.className || ''),
    }));
    return JSON.stringify({
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      bodyText: document.body?.innerText?.slice(0, 500) || '',
      inputs,
    }, null, 2);
  }).catch((error) => `Unable to read page diagnostics: ${error.message}`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
