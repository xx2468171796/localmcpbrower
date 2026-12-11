// 广告与追踪名单(set_block_rules blockAds / batch_fetch lite)的单测
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTrackerUrl, TRACKER_RULE_COUNT } from '../../dist/tools/trackers.js';

test('trackers: listed hosts and their subdomains are blocked', () => {
  for (const u of [
    'https://doubleclick.net/x',
    'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
    'https://www.google-analytics.com/analytics.js',
    'https://www.googletagmanager.com/gtag/js?id=G-1',
    'https://script.hotjar.com/modules.js',
    'https://www.clarity.ms/tag/abc',
    'https://hm.baidu.com/hm.js?abc',
    'https://s4.cnzz.com/z_stat.php',
    'https://API-JS.mixpanel.com/track',
    'https://bat.bing.com./bat.js',
  ]) assert.equal(isTrackerUrl(u), true, u);
});

test('trackers: prefix and path rules', () => {
  assert.equal(isTrackerUrl('https://adservice.google.com.hk/ddm/fls'), true);
  assert.equal(isTrackerUrl('https://www.facebook.com/tr?id=1&ev=PageView'), true);
  assert.equal(isTrackerUrl('https://www.google.com/pagead/1p-conversion/1/'), true);
  assert.equal(isTrackerUrl('https://www.facebook.com/login'), false);
  assert.equal(isTrackerUrl('https://www.facebook.com/translations/x'), false, '/tr is an exact segment');
  assert.equal(isTrackerUrl('https://www.facebook.com/tr/'), true);
  assert.equal(isTrackerUrl('https://www.google.com/search?q=pagead'), false);
});

test('trackers: a vendor console is first-party on its own domain', () => {
  // GA4 后台、Hotjar 控制台自己的脚本和接口不拦;别的网站发往这些域名的仍然拦
  assert.equal(isTrackerUrl('https://analytics.google.com/analytics/app/x.js', 'https://analytics.google.com/analytics/web/'), false);
  assert.equal(isTrackerUrl('https://insights.hotjar.com/api/v2/sites', 'https://insights.hotjar.com/sites/1'), false);
  assert.equal(isTrackerUrl('https://static.hotjar.com/c/hotjar.js', 'https://shop.example.com/'), true);
  assert.equal(isTrackerUrl('https://region1.analytics.google.com/g/collect', 'https://shop.example.com/'), true);
  assert.equal(isTrackerUrl('https://www.facebook.com/tr?id=1', 'https://www.facebook.com/'), false);
  assert.equal(isTrackerUrl('https://www.facebook.com/tr?id=1', 'about:blank'), true);
});

test('trackers: captcha, anti-bot and login SDKs are never blocked', () => {
  for (const u of [
    'https://www.google.com/recaptcha/api.js',
    'https://www.gstatic.com/recaptcha/releases/x/recaptcha__zh_cn.js',
    'https://www.recaptcha.net/recaptcha/api.js',
    'https://js.hcaptcha.com/1/api.js',
    'https://challenges.cloudflare.com/turnstile/v0/api.js',
    'https://static.geetest.com/v4/gt4.js',
    'https://gcaptcha4.geetest.com/load',
    'https://client-api.arkoselabs.com/v2/api.js',
    'https://js.datadome.co/tags.js',
    'https://captcha.px-cdn.net/x/captcha.js',
    'https://connect.facebook.net/en_US/sdk.js',
    'https://accounts.google.com/gsi/client',
    'https://apis.google.com/js/platform.js',
    'https://mixpanel.com/pricing',
    'https://www.baidu.com/s?wd=x',
  ]) assert.equal(isTrackerUrl(u), false, u);
});

test('trackers: substring look-alikes and odd input are not blocked', () => {
  assert.equal(isTrackerUrl('https://example.com/?ref=clarity.ms'), false);
  assert.equal(isTrackerUrl('https://notdoubleclick.net/x'), false);
  assert.equal(isTrackerUrl('data:image/png;base64,AAAA'), false);
  assert.equal(isTrackerUrl('not a url'), false);
  assert.ok(TRACKER_RULE_COUNT > 100);
});
