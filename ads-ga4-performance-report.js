'use strict';

const axios = require('axios');
const { collectGoogleShadowData } = require('./live-shadow-data');
const { ga4Configured, getGoogleAccessToken } = require('./ga4-shadow-data');
const { DEFAULT_GOOGLE_TIMEZONE, getGoogleDateRange, shiftIsoDate } = require('./google-time-utils');

const READ_ONLY = { writes_allowed: false, spend_allowed: false };
const GA4_ROW_LIMIT = 100;

function comparisonPeriods(days, now) {
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new RangeError('invalid_days');
  const { start, end } = getGoogleDateRange({ days, now });
  return {
    current: { start, end },
    previous: { start: shiftIsoDate(start, -days), end: shiftIsoDate(start, -1) },
  };
}

function count(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('invalid_ga4_metric');
  }
  return Number(value);
}

async function readGa4Sessions({ client, accessToken, propertyId, period, dimension }) {
  const response = await client.post(`https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`, {
    dateRanges: [{ startDate: period.start, endDate: period.end }],
    dimensions: [{ name: dimension }],
    metrics: [{ name: 'sessions' }, { name: 'engagedSessions' }],
    orderBys: [{ metric: { metricName: 'sessions' }, desc: true }, { dimension: { dimensionName: dimension } }],
    limit: String(GA4_ROW_LIMIT),
  }, {
    headers: { authorization: `Bearer ${accessToken}` },
    timeout: 15000, maxRedirects: 0, maxContentLength: 1024 * 1024,
  });
  const { dimensionHeaders, metricHeaders, rows = [], rowCount = 0, metadata = {} } = response.data;
  if (dimensionHeaders?.[0]?.name !== dimension || metricHeaders?.[0]?.name !== 'sessions' ||
      metricHeaders?.[1]?.name !== 'engagedSessions' || !Array.isArray(rows) ||
      !Number.isSafeInteger(rowCount) || rowCount < rows.length || rows.length > GA4_ROW_LIMIT) {
    throw new Error('invalid_ga4_report');
  }
  return {
    available: true,
    property_timezone: metadata.timeZone || null,
    row_limit: GA4_ROW_LIMIT,
    source_row_count: rowCount,
    truncated: rows.length < rowCount,
    subject_to_thresholding: metadata.subjectToThresholding === true,
    data_loss_from_other_row: metadata.dataLossFromOtherRow === true,
    rows: rows.map(row => ({
      [dimension === 'landingPage' ? 'landing_page' : 'channel']: String(row.dimensionValues?.[0]?.value || '(not set)')
        .split(/[?#]/, 1)[0].slice(0, 250),
      sessions: count(row.metricValues?.[0]?.value),
      engaged_sessions: count(row.metricValues?.[1]?.value),
    })),
  };
}

async function collectAdsGa4PerformanceReport({
  days = 14, now = new Date(), env = process.env, readAds = collectGoogleShadowData,
  getGa4Token = getGoogleAccessToken, ga4Client = axios,
} = {}) {
  const periods = comparisonPeriods(days, now);
  const propertyId = String(env.GA4_PROPERTY_ID || '');
  const ga4Ready = ga4Configured(env) && /^\d{1,20}$/.test(propertyId);
  const token = ga4Ready ? Promise.resolve().then(() => getGa4Token(env)).catch(() => null) : Promise.resolve(null);

  async function ads(period) {
    try {
      const report = await readAds({ env, now, startDate: period.start, endDate: period.end,
        includeSearchIntelligence: false, includeRemoved: true });
      if (report.access_ok !== true || !Array.isArray(report.campaigns) || !report.totals) {
        return { available: false, error: 'ads_read_failed' };
      }
      const { impressions, clicks, spend_eur, cpc_eur, conversions } = report.totals;
      return {
        available: true,
        totals: { impressions, clicks, spend_eur, cpc_eur: clicks ? cpc_eur : null, reported_conversions: conversions },
        campaigns: report.campaigns.map(c => ({ campaign_id: c.campaign_id, campaign_name: c.campaign_name,
          status: c.status, channel_type: c.channel_type, impressions: c.impressions, clicks: c.clicks,
          spend_eur: c.cost_eur, reported_conversions: c.conversions })),
      };
    } catch { return { available: false, error: 'ads_read_failed' }; }
  }

  async function ga4(period, dimension) {
    const accessToken = await token;
    if (!accessToken) return { available: false, error: ga4Ready ? 'ga4_read_failed' : 'ga4_not_configured' };
    try { return await readGa4Sessions({ client: ga4Client, accessToken, propertyId, period, dimension }); }
    catch { return { available: false, error: 'ga4_read_failed' }; }
  }

  const results = await Promise.all(Object.entries(periods).map(async ([name, period]) => {
    const [google_ads, ga4_channels, ga4_landing_pages] = await Promise.all([
      ads(period), ga4(period, 'sessionDefaultChannelGroup'), ga4(period, 'landingPage'),
    ]);
    return [name, { period, google_ads, ga4_channels, ga4_landing_pages }];
  }));
  const sources = results.flatMap(([, result]) => [result.google_ads, result.ga4_channels, result.ga4_landing_pages]);
  const sourceCount = sources.filter(source => source.available).length;
  const ga4Sections = results.flatMap(([, result]) => [result.ga4_channels, result.ga4_landing_pages]);
  const complete = sources.every(source => source.available && !source.truncated && !source.data_loss_from_other_row);
  return {
    success: sourceCount > 0,
    status: complete ? 'complete' : sourceCount ? 'partial' : 'unavailable',
    timezone: DEFAULT_GOOGLE_TIMEZONE,
    ga4_timezone_aligned: ga4Sections.every(section => section.property_timezone === DEFAULT_GOOGLE_TIMEZONE),
    periods: Object.fromEntries(results),
    booking_event_trust: 'unverified',
    real_bookings: null, seated_tables: null, attributable_revenue: null,
    ...READ_ONLY,
  };
}

function installAdsGa4PerformanceReport({ app, requireApiKey, collect = collectAdsGa4PerformanceReport }) {
  let running = false;
  app.get('/tools/report/ads-ga4', requireApiKey, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { days = '14' } = req.query;
    if (Object.keys(req.query).some(key => key !== 'days') || typeof days !== 'string' ||
        !/^(?:[1-9]|[12]\d|30)$/.test(days)) {
      return res.status(400).json({ success: false, error: 'invalid_report_parameters', ...READ_ONLY });
    }
    if (running) return res.status(429).json({ success: false, error: 'report_in_progress', ...READ_ONLY });
    running = true;
    try {
      const report = await collect({ days: Number(days) });
      return res.status(report.success ? 200 : 503).json(report);
    } catch {
      return res.status(503).json({ success: false, error: 'report_unavailable', ...READ_ONLY });
    } finally { running = false; }
  });
}

module.exports = { collectAdsGa4PerformanceReport, installAdsGa4PerformanceReport };
