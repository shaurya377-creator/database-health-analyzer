import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

let vite;
let mods = {};

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });

  mods.HealthScoreGauge = await vite.ssrLoadModule("/src/components/overview/HealthScoreGauge.jsx");
  mods.MetricCard       = await vite.ssrLoadModule("/src/components/overview/MetricCard.jsx");
  mods.AlertBanner      = await vite.ssrLoadModule("/src/components/overview/AlertBanner.jsx");
  mods.TabNav           = await vite.ssrLoadModule("/src/components/TabNav.jsx");
  mods.TopNav           = await vite.ssrLoadModule("/src/components/TopNav.jsx");
  mods.SchemaAuditor    = await vite.ssrLoadModule("/src/components/SchemaAuditor.jsx");
  mods.SlowQueryLogs    = await vite.ssrLoadModule("/src/components/SlowQueryLogs.jsx");
  mods.CommitPanel      = await vite.ssrLoadModule("/src/components/CommitPanel.jsx");
  mods.NWBSimulator     = await vite.ssrLoadModule("/src/components/NWBSimulator.jsx");
  mods.AiAssistant      = await vite.ssrLoadModule("/src/components/AiAssistant.jsx");
  mods.Overview         = await vite.ssrLoadModule("/src/components/Overview.jsx");
  mods.ImportDatabaseModal = await vite.ssrLoadModule("/src/components/ImportDatabaseModal.jsx");
});

after(async () => {
  if (vite) await vite.close();
});

describe("HealthScoreGauge helpers & SVG rendering", () => {
  it("classifies score >= 80 as Optimal tier with emerald accent", () => {
    const cfg = mods.HealthScoreGauge.getScoreConfig(92);
    assert.equal(cfg.tier, "optimal");
    assert.equal(cfg.color, "#10b981");
    assert.match(cfg.label, /Optimal/);
  });

  it("classifies score 60..79 as Good tier with blue accent", () => {
    const cfg = mods.HealthScoreGauge.getScoreConfig(71);
    assert.equal(cfg.tier, "good");
    assert.equal(cfg.color, "#2563eb");
  });

  it("classifies score 40..59 as Attention tier with amber accent", () => {
    const cfg = mods.HealthScoreGauge.getScoreConfig(58);
    assert.equal(cfg.tier, "attention");
    assert.equal(cfg.color, "#f59e0b");
  });

  it("classifies score < 40 as Critical tier with rose accent", () => {
    const cfg = mods.HealthScoreGauge.getScoreConfig(22);
    assert.equal(cfg.tier, "critical");
    assert.equal(cfg.color, "#f43f5e");
  });

  it("getMetricColor maps 25-pt component scores accurately", () => {
    assert.equal(mods.HealthScoreGauge.getMetricColor(25, 25).status, "Optimal");
    assert.equal(mods.HealthScoreGauge.getMetricColor(16, 25).status, "Good");
    assert.equal(mods.HealthScoreGauge.getMetricColor(11, 25).status, "Needs Attention");
    assert.equal(mods.HealthScoreGauge.getMetricColor(4, 25).status, "Critical Risk");
  });

  it("clamps rendered score between 0 and 100 in SVG arc gauge", () => {
    const lowHtml = renderToStaticMarkup(React.createElement(mods.HealthScoreGauge.default, { score: -15 }));
    const highHtml = renderToStaticMarkup(React.createElement(mods.HealthScoreGauge.default, { score: 140 }));
    assert.match(lowHtml, />0</);
    assert.match(highHtml, />100</);
    assert.match(highHtml, /Production stable/);
  });
});

describe("TabNav navigation & active tab state", () => {
  it("renders all 5 workflow tabs in canonical pipeline order", () => {
    const html = renderToStaticMarkup(React.createElement(mods.TabNav.default, { activeTab: "commit", onTabChange: () => {} }));
    const order = ["Overview", "Design Audit", "Workload Simulation", "Commit", "Query Listing"];
    let lastIdx = -1;
    for (const label of order) {
      const idx = html.indexOf(label);
      assert.ok(idx > lastIdx, `Expected tab "${label}" to appear in order`);
      lastIdx = idx;
    }
  });

  it("marks active tab with blue bottom border indicator", () => {
    const html = renderToStaticMarkup(React.createElement(mods.TabNav.default, { activeTab: "commit", onTabChange: () => {} }));
    assert.match(html, /bg-blue-600/);
    assert.match(html, /text-blue-500/);
  });
});

describe("TopNav database header & action controls", () => {
  it("renders mounted database name, size, and composite score pill", () => {
    const html = renderToStaticMarkup(
      React.createElement(mods.TopNav.default, {
        currentDb: "olist_ecommerce_session",
        dbSize: "48 MB",
        healthScore: 71,
      })
    );
    assert.match(html, /olist_ecommerce_session/);
    assert.match(html, /48 MB/);
    assert.match(html, /Score:.*71\/100/);
    assert.match(html, /Load \/ Switch Database/);
    assert.match(html, /Export Audit \(\.md\)/);
  });

  it("displays Auditing spinner state when isAuditing is true", () => {
    const html = renderToStaticMarkup(
      React.createElement(mods.TopNav.default, {
        currentDb: "fashion_images_session",
        isAuditing: true,
        healthScore: 58,
      })
    );
    assert.match(html, /Auditing\.\.\./);
    assert.match(html, /disabled=""/);
  });
});

describe("Overview MetricCard & AlertBanner components", () => {
  it("renders AlertBanner issue counts and recovery callout", () => {
    const html = renderToStaticMarkup(
      React.createElement(mods.AlertBanner.default, { alerts: 7, criticals: 2, warnings: 5, onTabChange: () => {} })
    );
    assert.match(html, /7 schema anti-patterns/);
    assert.match(html, /2 critical, 5 warnings/);
  });

  it("renders MetricCard positive and negative trend pills cleanly", () => {
    const DummyIcon = (props) => React.createElement("svg", props);
    const upHtml = renderToStaticMarkup(
      React.createElement(mods.MetricCard.default, { icon: DummyIcon, label: "Cache Hit", value: "99.4%", trend: 12 })
    );
    const downHtml = renderToStaticMarkup(
      React.createElement(mods.MetricCard.default, { icon: DummyIcon, label: "Dead Tuples", value: "4,200", trend: -8 })
    );
    assert.match(upHtml, /\+12%/);
    assert.match(downHtml, /-8%/);
  });

  it("renders Overview executive breakdown and 4x25 sub-score cards", () => {
    const html = renderToStaticMarkup(
      React.createElement(mods.Overview.default, {
        overview: {
          database: "olist_ecommerce_session",
          healthScore: 71,
          databaseSize: "48 MB",
          scannedTables: 5,
          totalRows: 120500,
          cacheHitPct: 98.5,
          criticalCount: 1,
          warningCount: 3,
          subScores: {
            indexEfficiency: 10.5,
            tableBloatHealth: 25,
            absentKeysHealth: 10,
            slowQueryHealth: 25,
          },
          tableActivity: [],
          alerts: [],
        },
        auditData: { patterns: [] },
        slowData: { queries: [] },
        loading: false,
        onNavigateTab: () => {},
      })
    );
    assert.match(html, /71/);
    assert.match(html, /10\.5/);
    assert.match(html, /olist_ecommerce_session/);
  });
});

describe("SchemaAuditor static design fault views", () => {
  it("renders all 5 fault class filter pills and detected CRITICAL/WARNING cards", () => {
    const html = renderToStaticMarkup(
      React.createElement(mods.SchemaAuditor.default, {
        loading: false,
        patterns: [
          {
            id: "pk_1",
            severity: "CRITICAL",
            faultClass: "Missing Primary Key",
            table: "media.image_tags",
            issue: "Table has no PRIMARY KEY defined",
            remediationSql: "ALTER TABLE media.image_tags ADD COLUMN id BIGSERIAL PRIMARY KEY;",
          },
          {
            id: "bool_1",
            severity: "WARNING",
            faultClass: "Nullable Boolean",
            table: "media.product_images",
            column: "is_verified",
            issue: "Boolean column permits NULL without default",
            remediationSql: "ALTER TABLE media.product_images ALTER COLUMN is_verified SET NOT NULL;",
          },
        ],
      })
    );
    for (const cls of ["Missing Primary Key", "Unindexed Foreign Key", "Redundant Index", "Nullable Boolean", "Table Bloat"]) {
      assert.ok(html.includes(cls), `Expected fault class filter pill "${cls}"`);
    }
    assert.match(html, /media\.image_tags/);
    assert.match(html, /Copy SQL/);
  });

  it("renders clean schema state when zero patterns are present", () => {
    const html = renderToStaticMarkup(React.createElement(mods.SchemaAuditor.default, { loading: false, patterns: [] }));
    assert.doesNotMatch(html, /CRITICAL/);
  });
});

describe("SlowQueryLogs telemetry table & naming", () => {
  it("renders slow query rows with latency metrics and simulation CTA", () => {
    const html = renderToStaticMarkup(
      React.createElement(mods.SlowQueryLogs.default, {
        loading: false,
        onSimulateCandidate: () => {},
        aggregate: { totalCalls: 42, avgMeanTime: 18.4, criticalCount: 1, warningCount: 1 },
        queries: [
          {
            id: "101",
            table: "orders",
            queryType: "SELECT",
            query: "SELECT * FROM orders WHERE customer_id = $1",
            calls: 25,
            meanTime: 18.4,
            totalTime: 460.0,
            severity: "warning",
            cache_hit_pct: 99.1,
          },
        ],
      })
    );
    assert.match(html, /Customer Order History Lookup/);
    assert.match(html, /orders/);
  });
});

describe("CommitPanel, NWBSimulator & AiAssistant shells", () => {
  it("renders CommitPanel queue header without crashing on SSR", () => {
    const html = renderToStaticMarkup(
      React.createElement(mods.CommitPanel.default, { currentDb: "fashion_images_session", onCommitted: () => {} })
    );
    assert.ok(html.length > 100);
    assert.match(html, /fashion_images_session|Commit/i);
  });

  it("renders NWBSimulator container cleanly on SSR", () => {
    const html = renderToStaticMarkup(
      React.createElement(mods.NWBSimulator.default, { currentDb: "olist_ecommerce_session" })
    );
    assert.ok(html.length > 100);
    assert.match(html, /Workload Simulation|Simulation/i);
  });

  it("renders AiAssistant floating trigger when closed and chat panel when open", () => {
    const closedHtml = renderToStaticMarkup(
      React.createElement(mods.AiAssistant.default, {
        isOpen: false,
        onToggle: () => {},
        activeTab: "overview",
        currentDb: "olist_ecommerce_session",
        healthScore: 71,
      })
    );
    const openHtml = renderToStaticMarkup(
      React.createElement(mods.AiAssistant.default, {
        isOpen: true,
        onToggle: () => {},
        activeTab: "commit",
        currentDb: "fashion_images_session",
        healthScore: 58,
      })
    );
    assert.ok(closedHtml.length > 0);
    assert.match(openHtml, /Primary Key|Commit &amp; Download Optimized DB|Advisor/i);
  });

  it("renders ImportDatabaseModal with strictly one Upload from Computer button", () => {
    const html = renderToStaticMarkup(
      React.createElement(mods.ImportDatabaseModal.default, {
        isOpen: true,
        activeDatabase: null,
        onClose: () => {},
        onImportSuccess: () => {},
      })
    );
    assert.match(html, /Upload from Computer/);
    assert.doesNotMatch(html, /Browse Computer via File Explorer/);
    assert.doesNotMatch(html, /Upload via Browser/);
    const buttonCount = (html.match(/<button\b/g) || []).length;
    assert.equal(buttonCount, 1);
  });
});
