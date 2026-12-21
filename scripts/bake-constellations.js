'use strict';

/**
 * Upstream Pre-Baker for ISOBAR Daily Storyline Constellations (`public/data/constellations.json`)
 *
 * Runs on Vibe-O-Meter's asynchronous GitHub Actions worker (Free-tier Gemini 4 Hydrogen / 3.8 Flash first,
 * falling back to 50%-off Paid Flex tier with generous 80s queue allowance and 95%-off shared Stage 2 prefix cache)
 * instead of inside Netlify's tight ~19s synchronous serverless window on 2x-price Standard tier.
 *
 * Produces an edition payload 100% compatible with ISOBAR's `rehydrateCachedCatchupEntry(prevEntry)`,
 * allowing `isobarnews.netlify.app` to hydrate live 30m shifts, prediction ledgers, and origin profiles in <15ms for £0.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { callGeminiInteraction } = require('./gemini-client');

const PUBLIC_DATA_DIR = path.join(__dirname, '..', 'public', 'data');
const CLUSTERS_FILE = path.join(PUBLIC_DATA_DIR, 'clusters.json');
const ARCHIVE_FILE = path.join(PUBLIC_DATA_DIR, 'clusters-archive.json');
const CONSTELLATIONS_FILE = path.join(PUBLIC_DATA_DIR, 'constellations.json');

function getCurrentUkEditionDate(nowMs = Date.now(), { prepareUpcoming = false } = {}) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(nowMs));
    const map = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    const y = Number(map.year);
    const m = Number(map.month);
    const d = Number(map.day);
    const hh = Number(map.hour);
    const mm = Number(map.minute);
    if (Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d)) {
      if (prepareUpcoming) {
        // Used by 07:45 UTC daily-realign.yml to pre-stage today's 08:30 UK edition 45m early
        return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
      }
      const minsSinceMidnight = (Number.isFinite(hh) ? hh : 0) * 60 + (Number.isFinite(mm) ? mm : 0);
      const dayOffset = minsSinceMidnight < (8 * 60 + 30) ? -1 : 0;
      return new Date(Date.UTC(y, m - 1, d + dayOffset)).toISOString().slice(0, 10);
    }
  } catch (_) {}
  return new Date(nowMs - (prepareUpcoming ? 0 : 8.5 * 3600 * 1000)).toISOString().slice(0, 10);
}

function getClusterLatestMs(c) {
  const candidates = [
    c?.latestUpdateAt ? Date.parse(c.latestUpdateAt) : 0,
    c?.lastDevelopedAt ? Date.parse(c.lastDevelopedAt) : 0,
    c?.firstSeenAt ? Date.parse(c.firstSeenAt) : 0,
    ...(Array.isArray(c?.coverage) ? c.coverage.map(a => Date.parse(a?.pubDate || '') || 0) : [])
  ].filter(n => Number.isFinite(n) && n > 0);
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

function buildConstellationModelPlan(freeKey, paidKey) {
  const isPostJan2027 = Date.now() >= Date.UTC(2027, 0, 1);
  const plan = [];
  if (freeKey) {
    plan.push({ model: 'gemini-helium', key: freeKey, tier: 'FREE' });
    plan.push({ model: 'gemini-4-hydrogen', key: freeKey, tier: 'FREE' });
    plan.push({ model: 'gemini-3.8-flash', key: freeKey, tier: 'FREE' });
    plan.push({ model: 'gemini-3.6-flash', key: freeKey, tier: 'FREE' });
  }
  if (paidKey) {
    if (isPostJan2027) {
      plan.push({ model: 'gemini-helium', key: paidKey, tier: 'PAID' });
      plan.push({ model: 'gemini-4-hydrogen', key: paidKey, tier: 'PAID' });
      plan.push({ model: 'gemini-3.8-flash', key: paidKey, tier: 'PAID' });
    } else {
      plan.push({ model: 'gemini-3.8-flash', key: paidKey, tier: 'PAID' });
      plan.push({ model: 'gemini-helium', key: paidKey, tier: 'PAID' });
      plan.push({ model: 'gemini-4-hydrogen', key: paidKey, tier: 'PAID' });
    }
    plan.push({ model: 'gemini-3.5-flash-lite', key: paidKey, tier: 'PAID' });
  }
  if (freeKey) {
    plan.push({ model: 'gemini-3.5-flash-lite', key: freeKey, tier: 'FREE' });
  }
  return plan;
}

function normalizeBaseClusterCode(raw) {
  const m = String(raw || '').toUpperCase().match(/C\d+/);
  return m ? m[0] : '';
}

function normalizeDeclarativeThesis(rawStr, fallbackStr = '') {
  const s = String(rawStr || '').trim();
  if (!s) return String(fallbackStr || '').trim();
  if (!/^(?:Examine|Unpack|Trace|Analyze|Explore|Assess|Investigate|Track)\b/i.test(s)) return s;
  const cleaned = s.replace(/^(?:Examine|Unpack|Trace|Analyze|Explore|Assess|Investigate|Track)\s+(?:how\s+)?/i, '').trim();
  return cleaned ? `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}` : String(fallbackStr || s).trim();
}

const STAGE1_SYSTEM_INSTRUCTION = `You are the Editor-in-Chief of ISOBAR, designing today's global storyline architecture.
Notice \`⚡Nh ago\` live recency stamps and \`arcOrigin:[...]\` flags when an evolving cluster began earlier under a different phase.

Compile **9 to 11** high-cohesion storylines ("plans") scaled strictly to what genuinely matters in the current global cycle (never pre-allocate fixed thematic quotas, never pad with weak filler, and never omit a major 24+-outlet active global arc). Use 3 disciplined archetypes:
- TYPE A ("multi_cluster_theater"): 3 to 8 distinct [C#] advancing the EXACT SAME concrete geopolitical conflict, regional diplomatic/security theater, domestic constitutional/legislative struggle, or sector-wide market/industrial/regulatory contest.
- TYPE W ("systemic_wave"): 3 to 7 distinct [C#] across multiple locations driven by ONE shared concrete mechanism. CRITICAL MECHANISM PURITY: accidental technical/software/cloud/routing outages and hostile cyberattacks/data breaches/espionage are DIFFERENT causal mechanisms — NEVER combine outages and cyberattacks into a single wave, and NEVER mix corporate M&A deals or routine weather into technical/cyber waves.
- TYPE B ("single_cluster_evolved_arc", 0 to 2 plans): Use when a major standalone global event (>= 18 outlets or >= 3 internal chapters/shifts) matters in its own right and has no true sibling clusters.

EDITORIAL COHERENCE, RECENCY & GLOBAL BALANCE RULES:
1. 72-Hour Live Pulse: Every compiled storyline MUST contain at least one cluster active within the last 72 hours (\`⚡...h ago\`). Older clusters (\`4d..14d ago\`) may ONLY be included as earlier chapters of an arc that has fresh \`⚡\` reporting.
2. Strict Theater & Topic Purity: Keep distinct geographic theaters separate unless a cluster directly bridges both. Never place local crime, personal court cases, or wildlife/novelty items inside macro storylines.
3. Regional & Domain Balance: Do not over-allocate 3+ storylines to a single region if major >=24-outlet arcs in Asia-Pacific, Americas, Europe, Global Markets/AI Valuation, Climate, or Public Health remain uncovered.

Return ONLY valid JSON:
{
  "headline": "Sharp 8-13 word Morning Edition headline framing the day's defining global tensions",
  "leadSummary": "2-3 crisp editorial sentences synthesizing how the day's top 2-3 storylines connect or contrast without listing every item.",
  "plans": [
    {
      "id": "kebab-case-slug",
      "storylineType": "multi_cluster_theater | systemic_wave | single_cluster_evolved_arc",
      "title": "Crisp 4-7 word title",
      "temporalPattern": "Cascading Chain | Converging Fronts | Ongoing Theater | Systemic Wave",
      "coreClusterCodes": ["C1"],
      "earlyScoopCodes": ["R1"],
      "thesisDraft": "Declarative 1-2 sentence journalistic thesis summarizing the unifying arc and origin pivots."
    }
  ],
  "constellationBridges": [
    {
      "fromConstellationId": "slug-a",
      "toConstellationId": "slug-b",
      "transferType": "⚡ Transfer Label",
      "bridgeTitle": "3-6 word collision title",
      "bridgeClusterCodes": ["C1"],
      "explanation": "1-2 crisp sentences (max 30 words)."
    }
  ]
}`;

const STAGE2_SYSTEM_INSTRUCTION = `You are Lead Investigative Writer for ISOBAR. Author the full dossier JSON for ONE constellation below.

RULES:
- Honest Origin Awareness: Treat ongoing multi-month geopolitical wars or institutional disputes as joining in medias res; use "preWireBackdrop" for deeper origins prior to the wire window.
- Ban vague cliches ("heightened volatility", "highlights the fragility of", "threatens critical corridors", "underscores the complexity", "growing uncertainty"). Be concrete and causal.
- Keep output crisp and bounded: include 3-4 steps in "interactiveMechanism", 2-3 "scenarios", and 2-3 primary "actors" (each with 2-3 "trajectoryBeats").
- Cite ONLY the exact [C#] cluster codes and [R#] scoop codes provided in ASSIGNED CLUSTERS and RELEVANT SCOOPS.
- For each [C#] in "nodes", include "code", "isKeystone" (1-2 heaviest pivots = true), "transitionFromPrev" (6-12 words after step 1), "causalBeat" (14-22 words), "weightRationale" (12-18 words), and optionally "displayHeadline" (8-12 words) ONLY if the latest wire headline buries an earlier defining inflection inside the cluster's INTERNAL CHAPTERS.

Return ONLY valid JSON matching this exact structure:
{
  "title": "Crisp 4-8 word declarative constellation title grounded strictly in ASSIGNED CLUSTERS (reflecting latest culminating outcome if present)",
  "executiveBullets": [
    {"kicker": "The Trajectory", "text": "1 crisp sentence (16-24 words) citing [C#] inline."},
    {"kicker": "Beneath the Surface", "text": "1 crisp sentence (16-24 words) exposing structural lever or contradiction."},
    {"kicker": "Stakes & Next Vector", "text": "1 crisp sentence (16-24 words) on next 7-30 day collision."}
  ],
  "preWireBackdrop": {
    "horizonLabel": "4-7 word historical horizon label",
    "structuralContext": "1 concrete sentence (16-26 words) on pre-window origin.",
    "enteringWindow": "1 crisp sentence (15-22 words) on how that pressure entered this week."
  },
  "deepCurrents": {
    "undercurrent": "1-2 sentences (20-32 words) on structural bottleneck or contradiction.",
    "salientSignal": "1 crisp sentence highlighting most revealing detail or [R#]/[C#].",
    "faultline": "1 crisp sentence defining competing interests or framing split.",
    "earlyScoopCodes": ["R1"]
  },
  "thesis": "2-paragraph/2-3 authoritative sentences (45-70 words) with inline [C#] citations.",
  "interactiveMechanism": {
    "title": "5-9 word causal mechanism title",
    "subtitle": "1 sentence summarizing core causal loop.",
    "steps": [
      {"label": "2-5 word node", "edgeLabelToNext": "2-3 word causal verb", "analysis": "1-2 sentences.", "pressurePoint": "1 sentence on bottleneck.", "clusterCode": "C1"}
    ]
  },
  "scenarios": [
    {"title": "3-6 word scenario title", "triggerToWatch": "1 crisp trigger sentence.", "chainReaction": "1-2 step-by-step sentences.", "broaderImplication": "1 sentence on winners/losers."}
  ],
  "actors": [
    {"name": "Actor Name", "statedPosture": "1 crisp sentence on public rhetoric.", "materialMoves": "1 crisp sentence on concrete actions.", "posture": "10-16 word active summary.", "objective": "1 crisp sentence.", "leverage": "1 crisp sentence.", "vulnerability": "1 crisp sentence.", "trajectoryBeats": [{"date": "Mon DD", "text": "8-14 word beat", "kind": "stated | action", "clusterCode": "C1"}], "clusterCodes": ["C1"]}
  ],
  "nodes": [
    {"code": "C1", "displayHeadline": "Optional sharpened headline if raw wire headline buried defining inflection", "isKeystone": true, "transitionFromPrev": "", "causalBeat": "14-22 word sentence.", "weightRationale": "12-18 word sentence."}
  ],
  "rawScoops": [
    {"code": "R1", "howItConnects": "1 crisp sentence connecting scoop to macro arc."}
  ]
}`;

async function bakeConstellationsIfDue(options = {}) {
  const force = Boolean(options.force || process.argv.includes('--force'));
  const prepareUpcoming = Boolean(options.prepareUpcoming || process.argv.includes('--prepare-upcoming'));
  const targetEditionDate = options.editionDate || getCurrentUkEditionDate(Date.now(), { prepareUpcoming });

  let existingStore = { schemaVersion: 'constellations_v33_daily', editionsByDate: {} };
  if (fs.existsSync(CONSTELLATIONS_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(CONSTELLATIONS_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        existingStore = {
          schemaVersion: 'constellations_v33_daily',
          ...raw,
          editionsByDate: (raw.editionsByDate && typeof raw.editionsByDate === 'object') ? { ...raw.editionsByDate } : {}
        };
      }
    } catch (_) {}
  }

  const existingForDate = existingStore.editionsByDate?.[targetEditionDate];
  if (!force && existingForDate && Array.isArray(existingForDate.constellations) && existingForDate.constellations.length >= 2) {
    return { skipped: true, editionDate: targetEditionDate, reason: 'already_baked' };
  }

  const freeKey = (process.env.GEMINI_API_KEY || '').trim() || null;
  const paidKey = (process.env.GEMINI_PAID_API_KEY && process.env.GEMINI_PAID_API_KEY.trim() !== freeKey)
    ? process.env.GEMINI_PAID_API_KEY.trim()
    : null;
  const modelPlan = buildConstellationModelPlan(freeKey, paidKey);
  if (modelPlan.length === 0) {
    return { skipped: true, editionDate: targetEditionDate, reason: 'no_api_key' };
  }

  if (!fs.existsSync(CLUSTERS_FILE)) {
    return { skipped: true, editionDate: targetEditionDate, reason: 'no_clusters_file' };
  }
  const clustersJson = JSON.parse(fs.readFileSync(CLUSTERS_FILE, 'utf8'));
  const archiveJson = fs.existsSync(ARCHIVE_FILE) ? JSON.parse(fs.readFileSync(ARCHIVE_FILE, 'utf8')) : { clusters: [] };
  const liveClusters = Array.isArray(clustersJson?.clusters) ? clustersJson.clusters : [];
  const rawScoops72h = Array.isArray(clustersJson?.rawScoops72h) ? clustersJson.rawScoops72h : [];
  const archiveClusters = Array.isArray(archiveJson?.clusters) ? archiveJson.clusters : [];

  if (liveClusters.length < 6) {
    return { skipped: true, editionDate: targetEditionDate, reason: 'insufficient_clusters' };
  }

  const nowMs = Date.now();
  const cutoff14d = nowMs - 14 * 86400 * 1000;
  const seenIds = new Set();
  const candidateClusters = [];

  const sortedLive = [...liveClusters]
    .filter(c => c && c.id && c.story)
    .sort((a, b) => ((b.outletCount || 2) * 3 + (getClusterLatestMs(b) >= nowMs - 48 * 3600000 ? 15 : 0)) - ((a.outletCount || 2) * 3 + (getClusterLatestMs(a) >= nowMs - 48 * 3600000 ? 15 : 0)));

  for (const c of sortedLive) {
    if (candidateClusters.length >= 76) break;
    seenIds.add(c.id);
    candidateClusters.push(c);
  }
  for (const c of archiveClusters) {
    if (candidateClusters.length >= 92) break;
    if (!c || !c.id || seenIds.has(c.id)) continue;
    if ((c.outletCount || 1) >= 8 && getClusterLatestMs(c) >= cutoff14d) {
      seenIds.add(c.id);
      candidateClusters.push(c);
    }
  }

  const codeToCluster = new Map();
  const clusterIdToCode = new Map();
  candidateClusters.forEach((c, idx) => {
    const code = `C${idx + 1}`;
    codeToCluster.set(code, c);
    clusterIdToCode.set(c.id, code);
  });

  const compactLines = [];
  const detailedLineByCode = new Map();
  for (let idx = 0; idx < candidateClusters.length; idx++) {
    const c = candidateClusters[idx];
    const code = `C${idx + 1}`;
    const latestMs = getClusterLatestMs(c);
    const ageHours = latestMs > 0 ? Math.max(0, Math.round((nowMs - latestMs) / 3600000)) : 24;
    const ageLabel = ageHours <= 72 ? `⚡${ageHours}h ago` : `${Math.round(ageHours / 24)}d ago`;
    const dateStamp = latestMs > 0 ? new Date(latestMs).toISOString().slice(5, 16).replace('T', ' ') : '';
    const hist = Array.isArray(c.evolutionHistory) ? c.evolutionHistory : [];
    const shiftCnt = hist.filter(h => h?.type === 'material_shift').length;
    const locName = c.primaryLocation?.name || c.topic || '';
    const ents = Array.isArray(c.entities) ? c.entities.slice(0, 5).join(', ') : '';
    const themes = Array.isArray(c.concepts) ? c.concepts.slice(0, 4).join(', ') : '';
    const latCodes = (c.lateralConnections || []).map(l => clusterIdToCode.get(l?.clusterId)).filter(Boolean).join(', ');
    const headerMeta = `[${code}] (${dateStamp} · ${ageLabel} · ${c.outletCount || 2} outlets · ${Math.max(1, hist.length)} ch/${shiftCnt} shifts · ${locName}${ents ? ` · ent:[${ents}]` : ''}${themes ? ` · themes:[${themes}]` : ''}${latCodes ? ` · links:[${latCodes}]` : ''}) "${c.story}"`;
    compactLines.push(`${headerMeta} — ${String(c.summary || '').slice(0, 120).trim()}`);

    const chapters = hist.length >= 2
      ? '\n    INTERNAL CHAPTERS: ' + hist.slice(-4).map((h, i) => `[M${i + 1} ${h.type === 'material_shift' ? '⚡SHIFT' : 'UPDATE'} @ ${(h.timestamp || '').slice(5, 16)}] "${h.headline || c.story}" (${String(h.note || h.summary || '').slice(0, 95)})`).join(' -> ')
      : '';
    detailedLineByCode.set(code, `${headerMeta} — ${String(c.summary || '').slice(0, 240).trim()}${chapters}`);
  }

  const promptScoops = rawScoops72h.slice(0, 18).map((s, idx) => ({
    code: `R${idx + 1}`,
    raw: s,
    line: `[R${idx + 1}] ${s.sourceName || s.sourceId || 'Wire'}: "${String(s.title || '').slice(0, 110)}" — ${String(s.description || '').slice(0, 110)}`
  }));
  const scoopLineByCode = new Map(promptScoops.map(s => [s.code, s.line]));
  const scoopObjByCode = new Map(promptScoops.map(s => [s.code, s.raw]));

  // Carry forward recent storyline IDs from previous edition for slug continuity
  const prevDates = Object.keys(existingStore.editionsByDate || {}).sort().reverse();
  const prevEdition = prevDates.length > 0 ? existingStore.editionsByDate[prevDates[0]] : null;
  const ledgerBlock = (prevEdition && Array.isArray(prevEdition.constellations) && prevEdition.constellations.length > 0)
    ? '\nCONTINUING 14-DAY STORYLINE LEDGER (for continuity across editions, REUSE the exact lowercase "id" slug when an active arc continues one of these storylines):\n' +
      prevEdition.constellations.slice(0, 12).map(con => `- id:"${String(con.id || '').toLowerCase()}" | "${con.title}" (${con.storylineType || 'multi_cluster_theater'})`).join('\n') + '\n'
    : '';

  const stage1Prompt = `Review these ${candidateClusters.length} clusters ([C1]..[C${candidateClusters.length}]) and ${promptScoops.length} early scoops ([R1]..[R${promptScoops.length}]).
${ledgerBlock}
CLUSTERS:
${compactLines.join('\n')}

EARLY-SIGNAL SCOOPS:
${promptScoops.map(s => s.line).join('\n') || 'None'}`;

  const exhaustedTiers = new Set();
  const runPlanCall = async (systemInstruction, inputPrompt, callOpts = {}) => {
    let lastErr = null;
    for (const cand of modelPlan) {
      const tk = `${cand.model}:${cand.tier}`;
      if (exhaustedTiers.has(tk)) continue;
      try {
        const res = await callGeminiInteraction({
          apiKey: cand.key,
          model: cand.model,
          systemInstruction,
          input: inputPrompt,
          thinkingLevel: (cand.model.includes('flash-lite') || cand.model === 'gemini-3.6-flash') ? 'minimal' : 'low',
          maxOutputTokens: 32768,
          jsonMode: true,
          serviceTierMode: cand.tier === 'FREE' ? 'standard' : (process.env.GEMINI_SYNC_FLEX === '0' ? 'standard' : 'flex_with_fallback'),
          flexTimeoutMs: 80000,
          timeoutMs: 180000,
          store: false,
          cacheControl: callOpts.cacheControl || null
        });
        return { parsed: res.parsed, modelUsed: cand.model, tier: cand.tier };
      } catch (err) {
        lastErr = err;
        const msg = String(err?.message || err || '').toLowerCase();
        if (msg.includes('429') || msg.includes('quota') || msg.includes('resource_exhausted') || msg.includes('per_day') || msg.includes('spending cap')) {
          exhaustedTiers.add(tk);
        }
      }
    }
    throw lastErr || new Error('All constellation model candidates failed');
  };

  console.log(`[Constellations Pre-Bake] Synthesizing Stage 1 blueprint for UK edition ${targetEditionDate} (${candidateClusters.length} clusters)...`);
  const t0 = Date.now();
  const s1Res = await runPlanCall(STAGE1_SYSTEM_INSTRUCTION, stage1Prompt, { cacheControl: 'off' });
  const stage1Plan = s1Res?.parsed;
  if (!stage1Plan || !Array.isArray(stage1Plan.plans) || stage1Plan.plans.length < 2) {
    throw new Error('Stage 1 constellation blueprint returned fewer than 2 valid plans');
  }

  const plans = stage1Plan.plans.slice(0, 12);
  const constellations = [];
  let stage2ModelUsed = s1Res.modelUsed;
  const CONCURRENCY = 4;

  for (let offset = 0; offset < plans.length; offset += CONCURRENCY) {
    const slice = plans.slice(offset, offset + CONCURRENCY);
    const chunkOut = await Promise.all(slice.map(async (plan, sIdx) => {
      const pIdx = offset + sIdx;
      const cleanCodes = Array.from(new Set(
        (Array.isArray(plan?.coreClusterCodes) ? plan.coreClusterCodes : [])
          .map(c => normalizeBaseClusterCode(c))
          .filter(c => c && codeToCluster.has(c))
      ));
      if (cleanCodes.length === 0) return null;

      const cleanScoops = Array.from(new Set(
        (Array.isArray(plan?.earlyScoopCodes) ? plan.earlyScoopCodes : [])
          .map(r => String(r || '').replace(/[\[\]\s]/g, '').toUpperCase())
          .filter(r => r && scoopLineByCode.has(r))
      ));
      const fallbackScoops = cleanScoops.length > 0 ? cleanScoops : promptScoops.slice(0, 2).map(s => s.code);
      const declarativeDraft = normalizeDeclarativeThesis(plan.thesisDraft || '');

      const stage2Prompt = `CONSTELLATION SPEC:
- id: "${plan.id || `storyline-${pIdx + 1}`}"
- title: "${plan.title || 'Developing Storyline'}"
- storylineType: "${plan.storylineType || 'multi_cluster_theater'}"
- temporalPattern: "${plan.temporalPattern || 'Cascading Chain'}"
- thesisDraft: "${declarativeDraft}"
- Assigned Cluster Codes: ${JSON.stringify(cleanCodes)}
- Relevant Scoop Codes: ${JSON.stringify(fallbackScoops.slice(0, 2))}

ASSIGNED CLUSTERS:
${cleanCodes.map(c => detailedLineByCode.get(c)).filter(Boolean).join('\n')}

RELEVANT SCOOPS:
${fallbackScoops.map(r => scoopLineByCode.get(r)).filter(Boolean).join('\n') || 'None'}`;

      let authored = null;
      try {
        const s2Res = await runPlanCall(STAGE2_SYSTEM_INSTRUCTION, stage2Prompt);
        authored = s2Res.parsed;
        if (s2Res.modelUsed) stage2ModelUsed = s2Res.modelUsed;
      } catch (err) {
        console.warn(`[Constellations Pre-Bake] Stage 2 fallback skeleton for ${plan.id}: ${err.message}`);
      }

      const nodesByCode = new Map();
      if (authored && Array.isArray(authored.nodes)) {
        for (const n of authored.nodes) {
          const bc = normalizeBaseClusterCode(n?.code);
          if (bc && codeToCluster.has(bc) && !nodesByCode.has(bc)) {
            nodesByCode.set(bc, n);
          }
        }
      }
      for (const reqCode of cleanCodes) {
        if (!nodesByCode.has(reqCode)) {
          const cl = codeToCluster.get(reqCode);
          nodesByCode.set(reqCode, {
            code: reqCode,
            isKeystone: (cl?.outletCount || 2) >= 12,
            causalBeat: String(cl?.summary || cl?.story || '').split(/(?<=[.!?])\s+/)[0] || cl?.story || '',
            weightRationale: `Core chapter across ${cl?.outletCount || 2} newsrooms.`
          });
        }
      }

      const mappedClusters = Array.from(nodesByCode.entries()).map(([bc, node]) => {
        const rawCl = codeToCluster.get(bc);
        const sharpHeadline = (node?.displayHeadline && String(node.displayHeadline).trim().split(/\s+/).length >= 4)
          ? String(node.displayHeadline).trim()
          : null;
        return {
          id: rawCl.id,
          code: bc,
          story: sharpHeadline || rawCl.story,
          ...(sharpHeadline && sharpHeadline !== rawCl.story ? { rawClusterHeadline: rawCl.story } : {}),
          summary: rawCl.summary || '',
          outletCount: rawCl.outletCount || 2,
          ...(Array.isArray(rawCl.evolvedFromIds) ? { evolvedFromIds: rawCl.evolvedFromIds } : {}),
          isKeystone: Boolean(node?.isKeystone),
          causalBeat: node?.causalBeat || '',
          weightRationale: node?.weightRationale || '',
          transitionFromPrev: node?.transitionFromPrev || '',
          narrativeParagraph: node?.causalBeat || rawCl.summary || ''
        };
      });

      const hydratedRawScoops = (Array.isArray(authored?.rawScoops) ? authored.rawScoops : [])
        .map(rs => {
          const scCode = String(rs?.code || '').replace(/[\[\]\s]/g, '').toUpperCase();
          const scRaw = scoopObjByCode.get(scCode);
          if (!scRaw) return null;
          return {
            code: scCode,
            title: scRaw.title,
            sourceName: scRaw.sourceName || scRaw.sourceId || 'Wire',
            sourceId: scRaw.sourceId,
            link: scRaw.link,
            pubDate: scRaw.pubDate,
            howItConnects: rs.howItConnects || ''
          };
        })
        .filter(Boolean);

      const thesisText = normalizeDeclarativeThesis(authored?.thesis || declarativeDraft, declarativeDraft);

      return {
        id: plan.id || authored?.id || `constellation-${pIdx + 1}`,
        storylineType: plan.storylineType || 'multi_cluster_theater',
        title: plan.title || authored?.title || 'Developing Storyline',
        temporalPattern: plan.temporalPattern || 'Cascading Chain',
        executiveBullets: Array.isArray(authored?.executiveBullets) ? authored.executiveBullets : [],
        preWireBackdrop: authored?.preWireBackdrop || null,
        deepCurrents: authored?.deepCurrents || null,
        interactiveMechanism: authored?.interactiveMechanism || null,
        scenarios: Array.isArray(authored?.scenarios) ? authored.scenarios : [],
        actors: Array.isArray(authored?.actors) ? authored.actors : [],
        rawScoops: hydratedRawScoops,
        thesis: thesisText,
        narrative: thesisText,
        coreClusterCodes: cleanCodes,
        clusters: mappedClusters
      };
    }));
    for (const c of chunkOut) {
      if (c) constellations.push(c);
    }
  }

  if (constellations.length < 2) {
    throw new Error('Fewer than 2 constellations survived Stage 2 synthesis');
  }

  const constellationBridges = (Array.isArray(stage1Plan.constellationBridges) ? stage1Plan.constellationBridges : [])
    .map(b => {
      const pivotClusters = (Array.isArray(b?.bridgeClusterCodes) ? b.bridgeClusterCodes : [])
        .map(c => codeToCluster.get(normalizeBaseClusterCode(c)))
        .filter(Boolean)
        .map(cl => ({ id: cl.id, story: cl.story }));
      return {
        fromConstellationId: b.fromConstellationId,
        toConstellationId: b.toConstellationId,
        transferType: b.transferType || '⚡ Cross-Theater Link',
        bridgeTitle: b.bridgeTitle || 'Shared Pivot',
        explanation: b.explanation || '',
        pivotClusters
      };
    })
    .filter(b => b.fromConstellationId && b.toConstellationId);

  const nowIso = new Date().toISOString();
  const editionEntry = {
    schemaVersion: 'constellations_v33_daily',
    editionDate: targetEditionDate,
    syncMode: 'upstream-prebaked-flex',
    synthesizedAt: nowIso,
    generatedAt: nowIso,
    modelUsed: stage2ModelUsed || s1Res.modelUsed || 'gemini-4-hydrogen',
    headline: stage1Plan.headline || "Today's Global Storyline Constellations",
    leadSummary: stage1Plan.leadSummary || '',
    constellations,
    constellationBridges
  };

  // Retain only the 2 most recent editions to keep public/data/constellations.json compact (~45-70 KB)
  const nextEditions = {
    ...(existingStore.editionsByDate || {}),
    [targetEditionDate]: editionEntry
  };
  const keepDates = Object.keys(nextEditions).sort().slice(-2);
  const prunedEditions = {};
  for (const d of keepDates) prunedEditions[d] = nextEditions[d];

  const activeCurrentDate = getCurrentUkEditionDate(Date.now(), { prepareUpcoming: false });
  const currentEdition = prunedEditions[activeCurrentDate] || editionEntry;

  const finalPayload = {
    dataset: 'vibe-o-meter/constellations',
    schemaVersion: 'constellations_v33_daily',
    lastUpdated: nowIso,
    ...currentEdition,
    editionsByDate: prunedEditions
  };

  fs.mkdirSync(PUBLIC_DATA_DIR, { recursive: true });
  fs.writeFileSync(CONSTELLATIONS_FILE, JSON.stringify(finalPayload, null, 2), 'utf8');
  console.log(`[Constellations Pre-Bake] ✅ Baked ${constellations.length} storylines for ${targetEditionDate} in ${((Date.now() - t0) / 1000).toFixed(1)}s (${editionEntry.modelUsed}).`);

  return { skipped: false, editionDate: targetEditionDate, count: constellations.length, modelUsed: editionEntry.modelUsed };
}

module.exports = {
  getCurrentUkEditionDate,
  bakeConstellationsIfDue
};

if (require.main === module) {
  bakeConstellationsIfDue()
    .then(res => {
      if (res.skipped) {
        console.log(`[Constellations Pre-Bake] Skipped (${res.reason}) for edition ${res.editionDate}.`);
      }
    })
    .catch(err => {
      console.error('[Constellations Pre-Bake] Non-fatal error:', err.message);
      process.exitCode = 0; // Never break upstream archive commit if optional pre-bake hits transient outage
    });
}
