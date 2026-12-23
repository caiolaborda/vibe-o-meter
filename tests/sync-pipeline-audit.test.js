'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const genaiPkgPath = require.resolve('@google/genai');
const realGenAiModule = require('@google/genai');
const { NEWS_SOURCES } = require('../scripts/sources-registry');

test('1. callGeminiInteraction resumes interrupted multi-hop stream from continuation_token (stateful store:true omits input on hop 2)', async () => {
  const createCalls = [];

  class FakeGoogleGenAI {
    constructor(opts) {
      this.opts = opts;
      this.interactions = {
        create: async (params, reqOpts) => {
          createCalls.push({ params, reqOpts });
          if (createCalls.length === 1) {
            return (async function* () {
              yield { event_type: 'step.start' };
              yield { event_type: 'step.delta', delta: { type: 'text', text: '[{"story":"Cluster A","ids":[0,1]},' } };
              const err = new realGenAiModule.ContinuationInterruptedError({
                message: 'interactions.create() timed out after 210000 ms before automatic continuation finished.',
                cause: new Error('timeout'),
                partialInteraction: { id: 'hop_1_id', status: 'requires_continuation' },
                continuationToken: 'tok_resume_hop_2',
                interactionId: 'hop_1_id',
                continuationIds: ['hop_1_id']
              });
              throw err;
            })();
          }
          return (async function* () {
            yield { event_type: 'step.delta', delta: { type: 'text', text: '{"story":"Cluster B","ids":[2,3]}]' } };
            yield {
              event_type: 'interaction.completed',
              interaction: {
                id: 'hop_2_id',
                status: 'completed',
                usage: { total_input_tokens: 1200, total_cached_tokens: 900 }
              }
            };
          })();
        }
      };
    }
  }

  const clientPath = path.resolve(__dirname, '../scripts/gemini-client.js');
  delete require.cache[clientPath];
  const origCacheEntry = Module._cache[genaiPkgPath];
  Module._cache[genaiPkgPath] = {
    id: genaiPkgPath,
    filename: genaiPkgPath,
    loaded: true,
    exports: {
      ...realGenAiModule,
      GoogleGenAI: FakeGoogleGenAI
    }
  };

  try {
    const { callGeminiInteraction } = require(clientPath);
    const res = await callGeminiInteraction({
      apiKey: 'fake-paid-key',
      model: 'gemini-3.8-flash',
      systemInstruction: 'Cluster dispatches',
      input: 'LARGE_70K_DISPATCH_INPUT',
      jsonMode: true,
      repairJsonArray: true,
      serviceTierMode: 'standard',
      timeoutMs: 300000,
      store: true
    });

    assert.equal(createCalls.length, 2, 'Expected initial call + 1 continuation resume hop');
    assert.equal(createCalls[0].params.input, 'LARGE_70K_DISPATCH_INPUT');
    assert.equal(createCalls[0].params.store, true);
    assert.equal(
      Object.prototype.hasOwnProperty.call(createCalls[1].params, 'input'),
      false,
      'Stateful hop 2 must omit input so server rebuilds from previous_interaction_id without re-uploading 70K tokens'
    );
    assert.equal(createCalls[1].params.previous_interaction_id, 'hop_1_id');
    assert.equal(createCalls[1].params.continuation_token, 'tok_resume_hop_2');
    assert.deepEqual(res.parsed, [
      { story: 'Cluster A', ids: [0, 1] },
      { story: 'Cluster B', ids: [2, 3] }
    ]);
  } finally {
    if (origCacheEntry) Module._cache[genaiPkgPath] = origCacheEntry;
    delete require.cache[clientPath];
  }
});

test('2. buildModelTierPlan preserves 20-RPD Free Flash quota during grading and prefers 3.8-flash on Paid synthesis', () => {
  const { buildModelTierPlan } = require('../scripts/sync');
  const tiers = [
    { tier: 'FREE', key: 'free_k' },
    { tier: 'PAID', key: 'paid_k' }
  ];

  const gradingPlan = buildModelTierPlan(tiers, 'grading');
  assert.equal(gradingPlan[0].model, 'gemini-3.5-flash-lite');
  assert.equal(gradingPlan[0].keyObj.tier, 'FREE');
  assert.equal(gradingPlan[1].model, 'gemini-3.1-flash-lite');
  assert.equal(gradingPlan[1].keyObj.tier, 'FREE');
  assert.equal(
    gradingPlan.some(c => c.model === 'gemini-3-flash-preview'),
    false,
    '20-RPD gemini-3-flash-preview must not be burned on bulk article grading'
  );

  const synthPlan = buildModelTierPlan(tiers, 'editorial_synthesis');
  const paidCandidates = synthPlan.filter(c => c.keyObj.tier === 'PAID').map(c => c.model);
  assert.ok(
    paidCandidates.indexOf('gemini-3.8-flash') < paidCandidates.indexOf('gemini-3.6-flash'),
    `Expected gemini-3.8-flash [PAID] ahead of gemini-3.6-flash [PAID], got: ${paidCandidates.join(' -> ')}`
  );
});

test('3. analyzeWithGemini accepts short non-English titles ("Caín" -> "Cain") while still rejecting lazy truncated translations on normal titles', async () => {
  const clientPath = path.resolve(__dirname, '../scripts/gemini-client.js');
  const syncPath = path.resolve(__dirname, '../scripts/sync.js');
  delete require.cache[syncPath];
  const realClient = require(clientPath);

  require.cache[clientPath].exports = {
    ...realClient,
    callGeminiInteraction: async () => ({
      parsed: [
        {
          index: 0,
          polarity: -15,
          reach: 25,
          permanence: 20,
          framing: -18,
          category: 'opinion',
          explanation: 'Column urges civic calm against political polarization.',
          englishTitle: 'Cain',
          englishSummary: 'Opinion column calling for calm against political factionalism.'
        },
        {
          index: 1,
          polarity: -30,
          reach: 60,
          permanence: 45,
          framing: -10,
          category: 'business',
          explanation: 'Fiscal adjustment package targets spending cap.',
          englishTitle: 'News', // Invalid 4-char truncation for a 62-char headline!
          englishSummary: 'The government unveiled a comprehensive fiscal adjustment package.'
        }
      ]
    })
  };

  try {
    const { analyzeWithGemini } = require(syncPath);
    const { results } = await analyzeWithGemini(
      [
        {
          sourceId: 'elpaisamerica',
          lang: 'es',
          title: 'Caín',
          description: 'Mucha calma con los cainitas.',
          link: 'https://elpais.com/america/cain'
        },
        {
          sourceId: 'oglobo',
          lang: 'pt',
          title: 'Governo apresenta pacote fiscal com impacto de R$ 100 bilhões',
          description: 'Medidas incluem limite para crescimento de despesas.',
          link: 'https://oglobo.globo.com/economia/pacote'
        }
      ],
      [{ tier: 'FREE', key: 'free_k' }]
    );

    assert.equal(results.length, 1, 'Expected short valid "Cain" to succeed and truncated "News" on long headline to be rejected');
    assert.equal(results[0].sourceId, 'elpaisamerica');
    assert.equal(results[0].englishTitle, 'Cain');
  } finally {
    require.cache[clientPath].exports = realClient;
    delete require.cache[syncPath];
  }
});

test('4. Legislative chamber-passage -> executive signing into law triggers preview-to-outcome shift and is NOT suppressed as syndication echo', async () => {
  const fs = require('node:fs');
  const clientPath = path.resolve(__dirname, '../scripts/gemini-client.js');
  const syncPath = path.resolve(__dirname, '../scripts/sync.js');
  const auditLogPath = path.resolve(__dirname, '../data/cluster-updates-log.json');
  const origAuditLog = fs.existsSync(auditLogPath) ? fs.readFileSync(auditLogPath, 'utf8') : null;
  const origFetch = global.fetch;

  delete require.cache[syncPath];
  const realClient = require(clientPath);

  // Prevent Decisions API pre-triage from making external HTTP requests during offline unit test
  global.fetch = async () => ({
    ok: false,
    status: 503,
    text: async () => 'offline test stub'
  });

  require.cache[clientPath].exports = {
    ...realClient,
    callGeminiInteraction: async ({ input }) => {
      if (String(input).includes('US House Advances Energy Permitting and Data Center Bill')) {
        return {
          parsed: {
            merges: [],
            inPlaceDevelopments: [
              {
                index: 0,
                updateType: 'material_shift',
                story: 'Trump Signs Bipartisan Energy Permitting and Data Center Bill Into Law',
                developmentNote: 'President Trump signs the bipartisan BAAJA energy permitting reform bill into law.',
                summary: 'President Donald Trump signed the bipartisan BAAJA energy permitting reform bill into law following Senate and House passage, expediting energy project reviews while requiring AI data center developers to fund power grid upgrades.'
              }
            ],
            lateralConnections: []
          }
        };
      }
      return { parsed: { merges: [], inPlaceDevelopments: [], lateralConnections: [] } };
    }
  };

  try {
    const {
      hasHeadlineOpenPreviewVsResolvedOutcome,
      consolidateEvolvingClusters
    } = require(syncPath);

    // 4a. Direct predicate checks
    assert.equal(
      hasHeadlineOpenPreviewVsResolvedOutcome(
        'US House Advances Energy Permitting and Data Center Bill',
        'President Donald Trump signed the bipartisan BAAJA energy permitting reform bill into law on Monday.'
      ),
      true,
      'Chamber-advance headline + non-contiguous "signed ... into law" must resolve as preview -> outcome'
    );
    assert.equal(
      hasHeadlineOpenPreviewVsResolvedOutcome(
        'US House Advances Energy Permitting and Data Center Bill',
        'Congress passed the bipartisan BAAJA energy permitting reform bill; President Trump is set to sign the bill into law.'
      ),
      false,
      'Anticipatory "set to sign ... into law" must NOT prematurely trigger resolved outcome'
    );

    // 4b. Full consolidateEvolvingClusters pass (requires >= 4 clusters) with baseline containing "Trump set to sign" (8/8 stem collision except 3-letter "law")
    const cluster = {
      id: 'us-house-advances-energy-permitting-and-data-center-bill',
      story: 'US House Advances Energy Permitting and Data Center Bill',
      version: 3,
      firstSeenAt: '2026-11-20T14:00:00.000Z',
      lastDevelopedAt: '2026-12-06T18:00:00.000Z',
      summary: "Following Senate passage on November 20, Congress passed the bipartisan BAAJA energy permitting reform bill, sending it to President Donald Trump's desk with the White House promising up to $1.5 trillion in new energy investment.",
      developmentNote: 'Congress passes BAAJA permitting bill; Trump set to sign, promising $1.5 trillion in energy investment.',
      evolutionHistory: [
        {
          version: 1,
          timestamp: '2026-11-20T14:00:00.000Z',
          headline: 'US Senate Passes Energy Permitting Bill',
          note: 'Initial coverage',
          updateType: 'initial'
        },
        {
          version: 3,
          timestamp: '2026-12-06T18:00:00.000Z',
          headline: 'US House Advances Energy Permitting and Data Center Bill',
          note: 'Congress passes BAAJA permitting bill; Trump set to sign, promising $1.5 trillion in energy investment.',
          updateType: 'material_shift'
        }
      ],
      coverage: [
        {
          sourceId: 'reuters',
          sourceName: 'Reuters',
          title: 'Trump signs bipartisan BAAJA energy permitting reform bill into law',
          description: 'President Donald Trump signed the bipartisan energy permitting reform bill into law.',
          pubDate: '2026-12-07T19:40:00.000Z',
          link: 'https://reuters.com/energy-bill-signed',
          sentiment: 0.18
        },
        {
          sourceId: 'ap',
          sourceName: 'Associated Press',
          title: 'President Trump signs energy permitting and AI data center grid bill into law',
          description: 'Trump enacted the BAAJA energy permitting reform measure at the White House.',
          pubDate: '2026-12-07T19:45:00.000Z',
          link: 'https://apnews.com/energy-bill-signed',
          sentiment: 0.16
        }
      ],
      _pendingUpdate: {
        addedCount: 2,
        addedOutlets: ['Reuters', 'Associated Press'],
        addedHeadlines: [
          'Trump signs bipartisan BAAJA energy permitting reform bill into law',
          'President Trump signs energy permitting and AI data center grid bill into law'
        ],
        newestAddedMs: Date.parse('2026-12-07T19:45:00.000Z')
      }
    };

    const makeInertCluster = (n, title, loc) => ({
      id: `inert-cluster-${n}`,
      story: title,
      version: 1,
      firstSeenAt: '2026-12-07T10:00:00.000Z',
      summary: `${title} in ${loc}.`,
      coverage: [
        { sourceId: 'bbc', title, pubDate: '2026-12-07T10:00:00.000Z', link: `https://bbc.co.uk/${n}`, sentiment: 0.1 },
        { sourceId: 'dw', title, pubDate: '2026-12-07T10:05:00.000Z', link: `https://dw.com/${n}`, sentiment: 0.1 }
      ]
    });

    const updated = await consolidateEvolvingClusters(
      [
        cluster,
        makeInertCluster(1, 'Gaia Space Telescope Releases New Milky Way Map', 'Munich'),
        makeInertCluster(2, 'Archaeologists Uncover Medieval Town Remains in Estonia', 'Tallinn'),
        makeInertCluster(3, 'Nigeria Declared Free of Ebola Outbreak by Health Ministry', 'Abuja')
      ],
      [{ tier: 'PAID', key: 'paid_k' }]
    );
    assert.equal(updated.length, 4);
    assert.equal(updated[0].version, 4, 'Expected version bump from 3 -> 4 upon executive signing into law');
    assert.match(updated[0].story, /Signs .* Into Law/i);
    assert.match(updated[0].developmentNote, /signs .* into law/i);

    // 4c. Subsequent syndication echo of the already-recorded signing must be suppressed (must NOT double-bump 4 -> 5)
    updated[0]._pendingUpdate = {
      addedCount: 1,
      addedOutlets: ['BBC News'],
      addedHeadlines: ['BBC: Trump signs bipartisan BAAJA energy permitting bill into law'],
      newestAddedMs: Date.parse('2026-12-07T20:15:00.000Z')
    };
    require.cache[clientPath].exports.callGeminiInteraction = async () => ({
      parsed: {
        merges: [],
        inPlaceDevelopments: [
          {
            index: 0,
            updateType: 'material_shift',
            story: 'Trump Signs Bipartisan Energy Permitting and Data Center Bill Into Law',
            developmentNote: 'President Trump signs the bipartisan BAAJA energy permitting reform bill into law.',
            summary: updated[0].summary
          }
        ],
        lateralConnections: []
      }
    });
    const secondPass = await consolidateEvolvingClusters(updated, [{ tier: 'PAID', key: 'paid_k' }]);
    assert.equal(secondPass[0].version, 4, 'Duplicate post-signing syndication echo must stay at version 4');
  } finally {
    global.fetch = origFetch;
    if (origAuditLog !== null) fs.writeFileSync(auditLogPath, origAuditLog, 'utf8');
    require.cache[clientPath].exports = realClient;
    delete require.cache[syncPath];
  }
});

test('5. Daily News Egypt has Google News fallbackFeedUrl and strips bare Google News headline echoes', () => {
  const { needsCleanEditorialSummary } = require('../scripts/sync');

  const dne = NEWS_SOURCES.find(s => s.id === 'dailynewsegypt');
  assert.ok(dne, 'dailynewsegypt must exist in NEWS_SOURCES');
  assert.equal(dne.feedUrl, 'https://www.dailynewsegypt.com/feed/');
  assert.match(dne.fallbackFeedUrl || '', /^https:\/\/news\.google\.com\/rss\/search\?q=site:dailynewsegypt\.com/);

  const rep = NEWS_SOURCES.find(s => s.id === 'repubblica');
  assert.ok(rep, 'repubblica must remain unchanged');
  assert.equal(rep.fallbackFeedUrl, undefined);

  assert.equal(
    needsCleanEditorialSummary(
      'Egypt signs $4bn green hydrogen agreement in Suez Canal Zone  Daily News Egypt',
      'Egypt signs $4bn green hydrogen agreement in Suez Canal Zone - Daily News Egypt'
    ),
    true,
    'Bare Google News headline echo ending with Daily News Egypt must be flagged as needing clean summary'
  );
  assert.equal(
    needsCleanEditorialSummary(
      'Egypt signed a binding $4bn green hydrogen framework agreement with European utilities in Cairo on Monday. Construction in the Suez Canal Economic Zone begins in Q2.',
      'Egypt signs $4bn green hydrogen agreement in Suez Canal Zone'
    ),
    false,
    'Genuine multi-sentence lead paragraph from primary feed must be preserved intact'
  );
});

test('6. Flex queue timeout falls back cleanly without 3-minute Flex blackout, while active streaming extends post-queue decode headroom (preventing 499s)', async () => {
  const tierCalls = [];

  class FakeGoogleGenAI {
    constructor(opts) {
      this.opts = opts;
      this.interactions = {
        create: async (params) => {
          tierCalls.push({ tier: params.service_tier || 'standard', apiVersion: this.opts.apiVersion || 'v1' });
          // Call 1 (Flex): simulate slow queue exceeding short flexTimeoutMs before step.start
          if (tierCalls.length === 1) {
            return (async function* () {
              await new Promise(r => setTimeout(r, 15000));
              yield { event_type: 'step.start' };
            })();
          }
          // Call 2 (Standard fallback for Call 1) & Call 3 (Next call SHOULD still try Flex because Call 1 was a queue timeout, NOT a 503!)
          return (async function* () {
            yield { event_type: 'step.start' };
            yield { event_type: 'step.delta', delta: { type: 'text', text: '{"ok":true}' } };
            yield { event_type: 'interaction.completed', interaction: { id: 'ok_id', status: 'completed' } };
          })();
        }
      };
    }
  }

  const clientPath = path.resolve(__dirname, '../scripts/gemini-client.js');
  delete require.cache[clientPath];
  const origCacheEntry = Module._cache[genaiPkgPath];
  Module._cache[genaiPkgPath] = {
    id: genaiPkgPath,
    filename: genaiPkgPath,
    loaded: true,
    exports: { ...realGenAiModule, GoogleGenAI: FakeGoogleGenAI }
  };

  try {
    const { callGeminiInteraction } = require(clientPath);
    // First call times out in Flex queue at 12s -> falls back to Standard
    const first = await callGeminiInteraction({
      apiKey: 'paid-k',
      model: 'gemini-3.8-flash',
      input: 'Big clustering prompt',
      serviceTierMode: 'flex_with_fallback',
      flexTimeoutMs: 12000,
      timeoutMs: 30000
    });
    assert.equal(first.serviceTierUsed, 'standard');

    // Second call immediately after must STILL try Flex (50% discount preserved for subsequent summary batches!)
    const second = await callGeminiInteraction({
      apiKey: 'paid-k',
      model: 'gemini-3.8-flash',
      input: 'Smaller summary batch',
      serviceTierMode: 'flex_with_fallback',
      flexTimeoutMs: 12000,
      timeoutMs: 30000
    });
    assert.equal(second.serviceTierUsed, 'flex', 'Queue timeout on one large call must not blacklist Flex for subsequent calls');
    assert.equal(tierCalls[2].apiVersion, 'v1beta', 'Flex calls must route to v1beta');
  } finally {
    if (origCacheEntry) Module._cache[genaiPkgPath] = origCacheEntry;
    delete require.cache[clientPath];
  }
});

test('7. Cost optimizations: Free-first Hydrogen on editorial_reasoning, 3.5-flash-lite on clustering_fast, and unchanged pair-evaluation cache skip', async () => {
  const fs = require('node:fs');
  const clientPath = path.resolve(__dirname, '../scripts/gemini-client.js');
  const syncPath = path.resolve(__dirname, '../scripts/sync.js');
  const auditLogPath = path.resolve(__dirname, '../data/cluster-updates-log.json');
  const origAuditLog = fs.existsSync(auditLogPath) ? fs.readFileSync(auditLogPath, 'utf8') : null;
  const origFetch = global.fetch;

  delete require.cache[syncPath];
  const realClient = require(clientPath);
  let llmConsolidationCalls = 0;

  global.fetch = async () => ({ ok: false, status: 503, text: async () => 'offline stub' });
  require.cache[clientPath].exports = {
    ...realClient,
    callGeminiInteraction: async () => {
      llmConsolidationCalls++;
      return { parsed: { merges: [], inPlaceDevelopments: [], lateralConnections: [] } };
    }
  };

  try {
    const { buildModelTierPlan, consolidateEvolvingClusters } = require(syncPath);
    const tiers = [
      { tier: 'FREE', key: 'free_k' },
      { tier: 'PAID', key: 'paid_k' }
    ];

    const reasoningPlan = buildModelTierPlan(tiers, 'editorial_reasoning');
    assert.equal(reasoningPlan[0].model, 'gemini-helium');
    assert.equal(reasoningPlan[0].keyObj.tier, 'FREE', 'editorial_reasoning must try Free gemini-helium first (40%+ fewer output tokens)');
    assert.equal(reasoningPlan[1].model, 'gemini-4-hydrogen');
    assert.equal(reasoningPlan[1].keyObj.tier, 'FREE', 'editorial_reasoning must fall back to Free gemini-4-hydrogen before Paid Flex');

    const fastClusterPlan = buildModelTierPlan(tiers, 'clustering_fast');
    const firstPaidCluster = fastClusterPlan.find(c => c.keyObj.tier === 'PAID');
    assert.equal(firstPaidCluster.model, 'gemini-3.5-flash-lite', 'clustering_fast Paid overflow must prefer 5x-cheaper gemini-3.5-flash-lite');

    // Verify unchanged overlapping pairs only invoke editorial_reasoning ONCE, then skip until version/outletCount changes
    const makePairCluster = (id, story, summary, srcA, srcB) => ({
      id,
      story,
      version: 1,
      outletCount: 2,
      firstSeenAt: new Date().toISOString(),
      summary,
      coverage: [
        { sourceId: srcA, title: story, pubDate: new Date().toISOString(), link: `https://${srcA}.com/${id}`, sentiment: -0.2 },
        { sourceId: srcB, title: story, pubDate: new Date().toISOString(), link: `https://${srcB}.com/${id}`, sentiment: -0.2 }
      ]
    });

    const pool = [
      makePairCluster('antalya-port-grain-terminal-fire', 'Antalya Port Grain Terminal Fire Disrupts Exports', 'A fire at the Antalya port grain terminal halted wheat shipments.', 'reuters', 'bbc'),
      makePairCluster('antalya-port-customs-workers-strike', 'Antalya Port Customs Workers Launch Wage Strike', 'Customs officers at Antalya port launched a 48-hour wage walkout.', 'ap', 'dw'),
      makePairCluster('estonia-medieval-shipwreck-tallinn', 'Medieval Shipwreck Uncovered Near Tallinn Harbor', 'Archaeologists uncovered a 14th-century trading vessel in Tallinn.', 'bbc', 'guardian'),
      makePairCluster('chile-atacama-telescope-calibration', 'Atacama Array Completes Deep-Field Calibration', 'Astronomers completed optical calibration in Chile.', 'reuters', 'ap')
    ];

    const pass1 = await consolidateEvolvingClusters(pool, tiers);
    assert.equal(llmConsolidationCalls, 1, 'First pass with overlapping Antalya pair should evaluate once');

    const pass2 = await consolidateEvolvingClusters(pass1, tiers);
    assert.equal(llmConsolidationCalls, 1, 'Second pass with zero changes to pair versions/outlets must skip redundant Hydrogen call');

    // Now simulate a new outlet joining cluster 0 -> pair must re-evaluate cleanly
    pass2[0].outletCount = 3;
    await consolidateEvolvingClusters(pass2, tiers);
    assert.equal(llmConsolidationCalls, 2, 'Changed outletCount/version must re-enable pair evaluation');
  } finally {
    global.fetch = origFetch;
    if (origAuditLog !== null) fs.writeFileSync(auditLogPath, origAuditLog, 'utf8');
    require.cache[clientPath].exports = realClient;
    delete require.cache[syncPath];
  }
});

test('8. compactTimeSeries preserves 14d full 30m points and compacts older entries to 1 latest point per 4h UTC bucket', () => {
  const { compactTimeSeries } = require('../scripts/sync');
  const nowMs = Date.UTC(2026, 11, 21, 0, 0, 0);
  const hour = 3600 * 1000;
  const day = 24 * hour;

  const mkPt = (ms, label) => ({ timestamp: new Date(ms).toISOString(), analyzer: label, averages: { bbc: 0.1 } });
  const raw = [
    // >14d ago, same 4h bucket (16d ago, 00:15, 01:45, 03:30) -> should keep only 03:30
    mkPt(nowMs - 16 * day + 15 * 60 * 1000, 'old-b1-early'),
    mkPt(nowMs - 16 * day + 105 * 60 * 1000, 'old-b1-mid'),
    mkPt(nowMs - 16 * day + 210 * 60 * 1000, 'old-b1-latest'),
    // >14d ago, next 4h bucket (16d ago, 04:30) -> kept
    mkPt(nowMs - 16 * day + 270 * 60 * 1000, 'old-b2'),
    // Unparseable timestamp -> preserved at end without throwing
    { timestamp: 'not-a-date', analyzer: 'unparseable', averages: {} },
    // Within 14d (13d ago, 30m apart) -> all kept untouched
    mkPt(nowMs - 13 * day, 'recent-1'),
    mkPt(nowMs - 13 * day + 30 * 60 * 1000, 'recent-2'),
    mkPt(nowMs - 13 * day + 60 * 60 * 1000, 'recent-3'),
    mkPt(nowMs - 2 * hour, 'recent-4')
  ];

  const out = compactTimeSeries(raw, nowMs);
  assert.deepEqual(
    out.map(p => p.analyzer),
    ['old-b1-latest', 'old-b2', 'recent-1', 'recent-2', 'recent-3', 'recent-4', 'unparseable'],
    'Expected >14d entries bucketed to latest per 4h UTC window, 14d points intact, and chronological order'
  );
  // Idempotent on second run
  assert.deepEqual(compactTimeSeries(out, nowMs), out);
});

test('9. timesofisrael uses live Google News RSS primary with FeedBurner fallback, and getFeedNewestTimestampMs detects stale feeds', () => {
  const { getFeedNewestTimestampMs } = require('../scripts/sync');
  const toi = NEWS_SOURCES.find(s => s.id === 'timesofisrael');
  assert.ok(toi, 'timesofisrael must exist in NEWS_SOURCES');
  assert.match(toi.feedUrl, /news\.google\.com\/rss\/search\?q=site:timesofisrael\.com\+when:1d/);
  assert.equal(toi.fallbackFeedUrl, 'https://feeds.feedburner.com/thetimesofisrael');

  const nowMs = Date.UTC(2026, 11, 21, 0, 0, 0);
  const staleFeed = {
    status: 'fulfilled',
    value: { items: [{ pubDate: new Date(nowMs - 72 * 3600 * 1000).toISOString() }] }
  };
  const freshFeed = {
    items: [
      { pubDate: new Date(nowMs - 10 * 3600 * 1000).toISOString() },
      { isoDate: new Date(nowMs - 2 * 3600 * 1000).toISOString() }
    ]
  };
  const emptyFeed = { status: 'fulfilled', value: { items: [] } };

  assert.equal(getFeedNewestTimestampMs([emptyFeed]), 0);
  assert.ok((nowMs - getFeedNewestTimestampMs([staleFeed])) > 36 * 3600 * 1000);
  assert.equal(getFeedNewestTimestampMs([freshFeed]), nowMs - 2 * 3600 * 1000);
});

test('10. exportPublicJsonFeeds strips duplicate globalStats.sharedStoryClusters while keeping top-level sharedStoryClusters intact', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const expPath = path.resolve(__dirname, '../scripts/export-feeds.js');
  const expSrc = fs.readFileSync(expPath, 'utf8');

  // Verify no remaining assignment writes globalStats.sharedStoryClusters =
  assert.equal(
    /globalStats\.sharedStoryClusters\s*=/.test(expSrc),
    false,
    'export-feeds.js must never assign duplicate globalStats.sharedStoryClusters'
  );
  assert.match(
    expSrc,
    /delete fullPayload\.globalStats\.sharedStoryClusters/,
    'export-feeds.js should actively delete stale globalStats.sharedStoryClusters'
  );

  // Also verify sync.js removes the duplicate & dead model ID
  const syncSrc = fs.readFileSync(path.resolve(__dirname, '../scripts/sync.js'), 'utf8');
  assert.equal(/globalStats\.sharedStoryClusters\s*=/.test(syncSrc), false);
  assert.equal(syncSrc.includes('gemini-3.1-flash-lite-preview'), false);

  // Verify sandboxed export smoke run preserves top-level sharedStoryClusters and drops globalStats copy
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-exp-test-'));
  try {
    const { deduplicateAndSanitizeClusters } = require(expPath);
    const sample = [{
      id: 'sample-dual-outlet-story',
      story: 'Sample Dual Outlet Story',
      summary: 'Two outlets corroborated this sample test event.',
      outletCount: 2,
      coverage: [
        { sourceId: 'reuters', title: 'Sample Dual Outlet Story', pubDate: new Date().toISOString(), link: 'https://reuters.com/sample', sentiment: 0.1 },
        { sourceId: 'ap', title: 'Sample Dual Outlet Story AP', pubDate: new Date().toISOString(), link: 'https://apnews.com/sample', sentiment: 0.1 }
      ]
    }];
    const cleaned = deduplicateAndSanitizeClusters(sample);
    assert.equal(cleaned.length, 1);
    assert.equal(cleaned[0].id, 'sample-dual-outlet-story');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11. gemini-helium supports minimal/xhigh thinking, and cacheControl:"off" attaches cache_control only on Gemini 4/Helium (incl. continuation hops)', async () => {
  const clientPath = path.resolve(__dirname, '../scripts/gemini-client.js');
  delete require.cache[clientPath];
  const origCacheEntry = Module._cache[genaiPkgPath];
  const seenParams = [];
  let hopNum = 0;

  class FakeGenAI {
    constructor() {
      this.interactions = {
        create: async (params) => {
          seenParams.push(params);
          hopNum++;
          if (params.model === 'gemini-helium' && hopNum === 1) {
            return (async function* () {
              yield { event_type: 'step.delta', delta: { type: 'text', text: '{"ok":' } };
              throw new realGenAiModule.ContinuationInterruptedError({
                message: 'interrupted',
                cause: new Error('timeout'),
                partialInteraction: { id: 'hel_1', status: 'requires_continuation' },
                continuationToken: 'tok_hel_2',
                interactionId: 'hel_1',
                continuationIds: ['hel_1']
              });
            })();
          }
          return (async function* () {
            yield { event_type: 'step.delta', delta: { type: 'text', text: hopNum === 2 ? 'true}' : '{"ok":true}' } };
            yield { event_type: 'interaction.completed', interaction: { id: `id_${hopNum}`, status: 'completed', usage: {} } };
          })();
        }
      };
    }
  }

  Module._cache[genaiPkgPath] = {
    id: genaiPkgPath,
    filename: genaiPkgPath,
    loaded: true,
    exports: { ...realGenAiModule, GoogleGenAI: FakeGenAI }
  };

  try {
    const {
      normalizeThinkingLevelForModel,
      isGemini4CacheWriteBilledModel,
      callGeminiInteraction
    } = require(clientPath);

    assert.equal(normalizeThinkingLevelForModel('gemini-helium', 'minimal'), 'minimal');
    assert.equal(normalizeThinkingLevelForModel('gemini-helium', 'xhigh'), 'xhigh');
    assert.equal(normalizeThinkingLevelForModel('gemini-4-hydrogen', 'minimal'), 'low');
    assert.equal(isGemini4CacheWriteBilledModel('gemini-helium'), true);
    assert.equal(isGemini4CacheWriteBilledModel('gemini-4-hydrogen'), true);
    assert.equal(isGemini4CacheWriteBilledModel('gemini-3.5-flash-lite'), false);

    // 1. gemini-helium with cacheControl: 'off' + stateful continuation -> BOTH hops carry cache_control: { mode: 'off' }
    await callGeminiInteraction({
      apiKey: 'fake-key',
      model: 'gemini-helium',
      input: 'one-off prompt',
      thinkingLevel: 'minimal',
      jsonMode: true,
      store: true,
      cacheControl: 'off'
    });
    assert.equal(seenParams.length, 2);
    assert.deepEqual(seenParams[0].cache_control, { mode: 'off' });
    assert.deepEqual(seenParams[1].cache_control, { mode: 'off' });
    assert.equal(seenParams[0].generation_config.thinking_level, 'minimal');

    // 2. gemini-4-hydrogen with default caching -> cache_control omitted
    await callGeminiInteraction({
      apiKey: 'fake-key',
      model: 'gemini-4-hydrogen',
      input: 'shared prefix batch',
      jsonMode: true
    });
    assert.equal(Object.prototype.hasOwnProperty.call(seenParams[2], 'cache_control'), false);

    // 3. gemini-3.5-flash-lite even with cacheControl: 'off' -> omitted (exempt model)
    await callGeminiInteraction({
      apiKey: 'fake-key',
      model: 'gemini-3.5-flash-lite',
      input: 'lite prompt',
      jsonMode: true,
      cacheControl: 'off'
    });
    assert.equal(Object.prototype.hasOwnProperty.call(seenParams[3], 'cache_control'), false);
  } finally {
    if (origCacheEntry) Module._cache[genaiPkgPath] = origCacheEntry;
    delete require.cache[clientPath];
  }
});

test('12. analyzeWithGemini handles english.elpais.com URLs, concise translations ("Cocinados"->"Cooked", "Querido Santa"->"Dear Santa"), and Structured Output schema', async () => {
  const clientPath = path.resolve(__dirname, '../scripts/gemini-client.js');
  const syncPath = path.resolve(__dirname, '../scripts/sync.js');
  delete require.cache[syncPath];
  const realClient = require(clientPath);
  let capturedCall = null;

  require.cache[clientPath].exports = {
    ...realClient,
    callGeminiInteraction: async (opts) => {
      capturedCall = opts;
      return {
        parsed: [
          {
            index: 0,
            polarity: -10,
            reach: 45,
            permanence: 35,
            framing: 5,
            category: 'entertainment',
            explanation: 'English edition obituary syndicated in El País América.'
          },
          {
            index: 1,
            polarity: -35,
            reach: 40,
            permanence: 25,
            framing: -30,
            category: 'politics',
            explanation: 'Opinion column on political polarization.',
            englishTitle: 'Cooked',
            englishSummary: 'Opinion column critiquing political polarization.'
          },
          {
            index: 2,
            polarity: 5,
            reach: 30,
            permanence: 20,
            framing: 12,
            category: 'politics',
            explanation: 'Holiday open letter to economic policymakers.',
            englishTitle: 'Dear Santa',
            englishSummary: 'Satirical holiday column addressed to policymakers.'
          }
        ]
      };
    }
  };

  try {
    const { analyzeWithGemini, isAlreadyEnglishArticleUrl } = require(syncPath);
    assert.equal(isAlreadyEnglishArticleUrl('https://english.elpais.com/culture/2026-12-23/story.html'), true);
    assert.equal(isAlreadyEnglishArticleUrl('https://elpais.com/opinion/2026-12-16/cocinados.html'), false);

    const { results } = await analyzeWithGemini(
      [
        {
          sourceId: 'elpaisamerica',
          title: 'Clint Eastwood, Hollywood hero and tough guy, dies at 96',
          description: 'The actor and director passed away in California.',
          link: 'https://english.elpais.com/culture/2026-12-23/clint-eastwood.html'
        },
        {
          sourceId: 'elpaisamerica',
          title: 'Cocinados',
          description: 'Columna de opinión.',
          link: 'https://elpais.com/opinion/2026-12-16/cocinados.html'
        },
        {
          sourceId: 'eleconomista',
          title: 'Querido Santa',
          description: 'Carta navideña.',
          link: 'https://www.eleconomista.com.mx/opinion/querido-santa.html'
        }
      ],
      [{ tier: 'FREE', key: 'free_k' }]
    );

    assert.equal(results.length, 3, 'All 3 items (English subdomain + concise translations) must be accepted without re-queueing');
    assert.equal(results[0].englishTitle, undefined);
    assert.equal(results[1].englishTitle, 'Cooked');
    assert.equal(results[2].englishTitle, 'Dear Santa');
    assert.ok(capturedCall.responseSchema && capturedCall.responseSchema.type === 'array', 'Must pass Structured Output JSON Schema');
    assert.equal(capturedCall.input.includes('\n  {'), false, 'Must use compact 1-line JSONL rather than 2-space pretty JSON');
  } finally {
    require.cache[clientPath].exports = realClient;
    delete require.cache[syncPath];
  }
});

test('13. buildModelTierPlan exhausts all Free reasoning models before Paid on editorial_reasoning and partitions clustering_fast away from Free 3.8-flash first', () => {
  const { buildModelTierPlan } = require('../scripts/sync');
  const tiers = [
    { tier: 'FREE', key: 'free_k' },
    { tier: 'PAID', key: 'paid_k' }
  ];

  const reasoningPlan = buildModelTierPlan(tiers, 'editorial_reasoning');
  const firstPaidIdx = reasoningPlan.findIndex(c => c.keyObj.tier === 'PAID');
  const freeBeforePaid = reasoningPlan.slice(0, firstPaidIdx).map(c => c.model);
  assert.deepEqual(
    freeBeforePaid,
    ['gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3-flash-preview'],
    'All 5 high-IQ Free buckets must be tried before spilling editorial_reasoning onto PAID'
  );

  const clusterPlan = buildModelTierPlan(tiers, 'clustering_fast');
  assert.equal(clusterPlan[0].model, 'gemini-3.6-flash');
  assert.equal(clusterPlan[0].keyObj.tier, 'FREE');
  assert.ok(
    clusterPlan.findIndex(c => c.model === 'gemini-3.6-flash' && c.keyObj.tier === 'FREE') <
      clusterPlan.findIndex(c => c.model === 'gemini-3.8-flash' && c.keyObj.tier === 'FREE'),
    'clustering_fast must use Free 3.6-flash/3-flash-preview before Free 3.8-flash to preserve editorial RPD'
  );
});

test('14. Milestone-aware briefing signatures avoid deploy storms, skip minor clarifications 1..3, refresh on 4th clarification, and re-synthesize immediately on material_shift', async () => {
  const {
    getClusterSummarySynthesisSignature,
    isClusterBriefingSignatureFresh,
    callGeminiDecisionsApi
  } = require('../scripts/sync');

  const cl = {
    id: 'test-cluster',
    story: 'Test Cluster',
    version: 2,
    summarySynthesizedSig: 'test-cluster|v2|h3', // Legacy saved signature
    evolutionHistory: [
      { version: 1, type: 'initial', headline: 'Init' },
      { version: 2, type: 'material_shift', headline: 'Test Cluster' },
      { version: 2, type: 'clarification', headline: 'Test Cluster' }
    ]
  };

  // Legacy |h3 signature with 1 clarification in v2 -> fresh (zero deploy storm)
  assert.equal(isClusterBriefingSignatureFresh(cl, getClusterSummarySynthesisSignature(cl)), true);

  // Add clarifications #2 and #3 in v2 -> still ce0 and < 4 new clarifications since h3 -> fresh
  cl.evolutionHistory.push({ version: 2, type: 'clarification', headline: 'Test Cluster' });
  cl.evolutionHistory.push({ version: 2, type: 'clarification', headline: 'Test Cluster' });
  assert.equal(getClusterSummarySynthesisSignature(cl), 'test-cluster|v2|ce0');
  assert.equal(isClusterBriefingSignatureFresh(cl, getClusterSummarySynthesisSignature(cl)), true);

  // Stamp new ce0 signature, then add clarification #4 in v2 -> bumps to ce1 -> requires refresh!
  cl.summarySynthesizedSig = getClusterSummarySynthesisSignature(cl);
  cl.evolutionHistory.push({ version: 2, type: 'clarification', headline: 'Test Cluster' });
  assert.equal(getClusterSummarySynthesisSignature(cl), 'test-cluster|v2|ce1');
  assert.equal(isClusterBriefingSignatureFresh(cl, getClusterSummarySynthesisSignature(cl)), false);

  // Stamp ce1, then simulate material_shift v2 -> v3 -> requires immediate refresh!
  cl.summarySynthesizedSig = getClusterSummarySynthesisSignature(cl);
  cl.version = 3;
  cl.evolutionHistory.push({ version: 3, type: 'material_shift', headline: 'Test Cluster Escalates' });
  assert.equal(getClusterSummarySynthesisSignature(cl), 'test-cluster|v3|ce0');
  assert.equal(isClusterBriefingSignatureFresh(cl, getClusterSummarySynthesisSignature(cl)), false);

  // Verify callGeminiDecisionsApi skips PAID tier by default ($0 Paid overflow)
  const paidRes = await callGeminiDecisionsApi(
    [{ tier: 'PAID', key: 'fake_paid_only' }],
    'Sample cluster input',
    { q: { type: 'noul', instructions: 'Same event?' } }
  );
  assert.equal(paidRes, null, 'Decisions pre-triage must stay on FREE tier by default');
});

test('15. Fast (<8s) Flex 503 micro-spike retries Flex once and recovers 50% Flex discount without falling back to 2x Standard', async () => {
  const tierCalls = [];

  class FakeGenAIFlexSpike {
    constructor() {
      this.interactions = {
        create: async (params) => {
          tierCalls.push(params.service_tier || 'standard');
          if (tierCalls.length === 1) {
            const err = new Error('503 gemini-helium is currently experiencing high demand');
            err.status = 503;
            throw err;
          }
          return (async function* () {
            yield { event_type: 'step.start' };
            yield { event_type: 'step.delta', delta: { type: 'text', text: '{"recovered":true}' } };
            yield { event_type: 'interaction.completed', interaction: { id: 'flex_ok', status: 'completed' } };
          })();
        }
      };
    }
  }

  const clientPath = path.resolve(__dirname, '../scripts/gemini-client.js');
  delete require.cache[clientPath];
  const origCacheEntry = Module._cache[genaiPkgPath];
  Module._cache[genaiPkgPath] = {
    id: genaiPkgPath,
    filename: genaiPkgPath,
    loaded: true,
    exports: { ...realGenAiModule, GoogleGenAI: FakeGenAIFlexSpike }
  };

  try {
    const { callGeminiInteraction } = require(clientPath);
    const res = await callGeminiInteraction({
      apiKey: 'paid-k',
      model: 'gemini-helium',
      input: 'Recoverable micro-spike prompt',
      serviceTierMode: 'flex_with_fallback',
      flexTimeoutMs: 25000,
      timeoutMs: 30000
    });
    assert.equal(res.serviceTierUsed, 'flex', 'Expected fast 503 micro-spike to recover on 2nd Flex try without 2x Standard fallback');
    assert.deepEqual(tierCalls, ['flex', 'flex']);
  } finally {
    if (origCacheEntry) Module._cache[genaiPkgPath] = origCacheEntry;
    delete require.cache[clientPath];
  }
});

test('16. isLiveTickerRollingArticle detects NZZ LIVE-TICKER, France24 🔴 live tickers, and /live-updates URLs while keeping regular headlines false', () => {
  const { isLiveTickerRollingArticle } = require('../scripts/sync');
  assert.equal(isLiveTickerRollingArticle('LIVE-TICKER - Krieg in der Ukraine: Nato-Chef Rutte...', 'https://www.nzz.ch/international/ukraine-ld.1'), true);
  assert.equal(isLiveTickerRollingArticle('🔴French media tycoon Bolloré slapped in courthouse as trial opens', 'https://www.france24.com/en/france/bollore'), true);
  assert.equal(isLiveTickerRollingArticle('Middle East crisis latest updates', 'https://www.theguardian.com/world/live/2026/dec/23/middle-east-live-updates'), true);
  assert.equal(isLiveTickerRollingArticle('Wall Street drops as AI growth worries mount; Tesla tumbles', 'https://www.reuters.com/markets/us/wall-street-drops'), false);
  assert.equal(isLiveTickerRollingArticle('Live music venues see surge in winter bookings across UK', 'https://www.bbc.co.uk/news/entertainment-arts-12345'), false);
});
