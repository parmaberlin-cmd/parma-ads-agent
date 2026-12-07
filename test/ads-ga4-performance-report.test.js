'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { once } = require('node:events');
const express = require('express');
const { collectAdsGa4PerformanceReport, installAdsGa4PerformanceReport } = require('../ads-ga4-performance-report');

const now = new Date('2026-10-25T23:30:00Z');
const env = { GA4_PROPERTY_ID: '123', GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_REFRESH_TOKEN: 'refresh' };

test('compares adjacent Berlin periods and reports campaign, channel and landing metrics', async () => {
  const adsCalls = [];
  const ga4Calls = [];
  let tokenRequests = 0;
  const report = await collectAdsGa4PerformanceReport({
    days: 2, now, env,
    readAds: async options => {
      adsCalls.push(options);
      return { access_ok: true, totals: { impressions: 10, clicks: 2, spend_eur: 1, cpc_eur: 0.5, conversions: 1 },
        campaigns: [{ campaign_id: '10', campaign_name: 'Dinner', impressions: 10, clicks: 2, cost_eur: 1, conversions: 1 }] };
    },
    getGa4Token: async () => { tokenRequests++; return 'sample-access'; },
    ga4Client: { post: async (url, body, options) => {
      ga4Calls.push(body);
      assert.equal(url, 'https://analyticsdata.googleapis.com/v1beta/properties/123:runReport');
      assert.equal(options.headers.authorization, 'Bearer sample-access');
      assert.equal(options.maxRedirects, 0);
      const dimension = body.dimensions[0].name;
      return { data: { dimensionHeaders: [{ name: dimension }], metricHeaders: body.metrics, rowCount: 1,
        metadata: { timeZone: 'Europe/Berlin' }, rows: [{
          dimensionValues: [{ value: dimension === 'landingPage' ? '/reservations?campaign=test' : 'Paid Search' }],
          metricValues: [{ value: '9' }, { value: '5' }],
        }] } };
    } },
  });
  assert.equal(tokenRequests, 1);
  assert.equal(report.status, 'complete');
  assert.equal(report.ga4_timezone_aligned, true);
  assert.equal(report.writes_allowed, false);
  assert.equal(report.spend_allowed, false);
  assert.deepEqual(report.periods.current.period, { start: '2026-10-24', end: '2026-10-25' });
  assert.deepEqual(report.periods.previous.period, { start: '2026-10-22', end: '2026-10-23' });
  assert.deepEqual(adsCalls.map(c => [c.startDate, c.endDate, c.includeSearchIntelligence, c.includeRemoved]), [
    ['2026-10-24', '2026-10-25', false, true], ['2026-10-22', '2026-10-23', false, true],
  ]);
  assert.equal(ga4Calls.length, 4);
  assert.deepEqual([...new Set(ga4Calls.map(c => c.dateRanges[0].endDate))].sort(), ['2026-10-23', '2026-10-25']);
  assert.equal(report.periods.current.google_ads.campaigns[0].reported_conversions, 1);
  assert.deepEqual(report.periods.current.ga4_landing_pages.rows, [{ landing_page: '/reservations', sessions: 9, engaged_sessions: 5 }]);
  assert.equal(report.periods.previous.ga4_channels.rows[0].channel, 'Paid Search');
  assert.equal(report.booking_event_trust, 'unverified');
  assert.equal(report.seated_tables, null);
  assert.equal(report.attributable_revenue, null);
  assert.doesNotMatch(JSON.stringify(report), /sample-access|campaign=test/);
});

test('unavailable sources stay unknown while valid empty results remain distinguishable', async () => {
  const report = await collectAdsGa4PerformanceReport({
    days: 2, now, env: {},
    readAds: async ({ endDate }) => {
      if (endDate === '2026-10-23') throw new Error('private upstream details');
      return { access_ok: true, campaigns: [], totals: { impressions: 0, clicks: 0, spend_eur: 0, conversions: 0 } };
    },
  });
  assert.equal(report.status, 'partial');
  assert.equal(report.periods.current.google_ads.totals.spend_eur, 0);
  assert.equal(report.periods.current.google_ads.totals.cpc_eur, null);
  assert.deepEqual(report.periods.previous.google_ads, { available: false, error: 'ads_read_failed' });
  assert.deepEqual(report.periods.previous.ga4_channels, { available: false, error: 'ga4_not_configured' });
  assert.equal(report.ga4_timezone_aligned, false);
  assert.doesNotMatch(JSON.stringify(report), /private upstream details/);
});

test('marks capped GA4 rows as partial without mixing statistics across periods', async () => {
  const report = await collectAdsGa4PerformanceReport({
    days: 2, now, env,
    readAds: async () => ({ access_ok: true, campaigns: [], totals: { impressions: 0, clicks: 0, spend_eur: 0, conversions: 0 } }),
    getGa4Token: async () => 'sample-access',
    ga4Client: { post: async (_url, body) => {
      const dimension = body.dimensions[0].name;
      const capped = dimension === 'landingPage' && body.dateRanges[0].endDate === '2026-10-25';
      return { data: { dimensionHeaders: [{ name: dimension }], metricHeaders: body.metrics, rowCount: capped ? 101 : 0,
        metadata: { timeZone: 'Europe/Berlin' }, rows: Array.from({ length: capped ? 100 : 0 }, (_, i) => ({
          dimensionValues: [{ value: `/page-${i}` }], metricValues: [{ value: '1' }, { value: '1' }],
        })) } };
    } },
  });
  assert.equal(report.status, 'partial');
  assert.equal(report.periods.current.ga4_landing_pages.truncated, true);
  assert.equal(report.periods.current.ga4_landing_pages.source_row_count, 101);
  assert.deepEqual(report.periods.previous.ga4_landing_pages.rows, []);
  assert.equal(report.periods.previous.ga4_landing_pages.truncated, false);
});

test('requires authentication and validates the report window before collecting', async t => {
  const app = express();
  let calls = 0;
  installAdsGa4PerformanceReport({ app,
    requireApiKey: (req, res, next) => req.get('x-api-key') === 'test' ? next() : res.sendStatus(401),
    collect: async ({ days }) => { calls++; return { success: true, days }; },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/tools/report/ads-ga4`;
  const auth = { headers: { 'x-api-key': 'test' } };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(`${url}?days=31`, auth)).status, 400);
  assert.equal((await fetch(`${url}?days=14&days=7`, auth)).status, 400);
  assert.equal(calls, 0);
  const result = await fetch(url, auth);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), { success: true, days: 14 });
  assert.equal(calls, 1);
});
