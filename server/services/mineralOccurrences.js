const fs = require('fs/promises');

const MINERAL_OCCURRENCES_LAYER =
  'https://fisher.novascotia.ca/server/rest/services/Hosted/DBO_MODB_PROD/FeatureServer/0';
const MINERAL_OCCURRENCES_URL = MINERAL_OCCURRENCES_LAYER + '/query';
const LIVE_TTL_MS = 60 * 60 * 1000;
const FALLBACK_TTL_MS = 5 * 60 * 1000;

function validateCollection(data) {
  if (!data || data.type !== 'FeatureCollection' || !Array.isArray(data.features)) {
    throw new Error('Mineral occurrence data must be a GeoJSON FeatureCollection.');
  }
  return data;
}

function normalizeCollection(data) {
  validateCollection(data);
  return {
    type: 'FeatureCollection',
    features: data.features.map(feature => {
      const p = feature.properties || {};
      return {
        ...feature,
        properties: {
          ...p,
          ID: p.occ_num ?? p.ID,
          Name: p.name ?? p.Name,
          Commodity: p.comm_prim || p.comm_list || p.Commodity,
          Status: p.status ?? p.Status,
          Type: p.occ_type ?? p.Type,
        },
      };
    }),
  };
}

function createMineralOccurrenceService({
  geojsonPath,
  sourceMode = 'snapshot',
  fetchImpl = fetch,
  readFile = fs.readFile,
  now = Date.now,
} = {}) {
  if (!['snapshot', 'live'].includes(sourceMode)) throw new Error('Invalid mineral occurrence source mode.');
  let cache = null;
  let pending = null;

  async function loadLive() {
    const allFeatures = [];
    const pageSize = 2000;
    const seen = new Set();

    async function query(params) {
      const response = await fetchImpl(`${MINERAL_OCCURRENCES_URL}?${new URLSearchParams(params)}`, {
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error(`Provincial occurrence service returned ${response.status}.`);
      const data = await response.json();
      if (data?.error) throw new Error(`Provincial occurrence query failed: ${data.error.message || data.error.code || 'unknown error'}`);
      return data;
    }

    const countResult = await query({ where: '1=1', returnCountOnly: 'true', f: 'json' });
    const expectedCount = countResult?.count;
    if (!Number.isInteger(expectedCount) || expectedCount < 1 || expectedCount > 200000) {
      throw new Error('Provincial occurrence service returned an invalid record count.');
    }

    for (let offset = 0; offset < expectedCount;) {
      const params = new URLSearchParams({
        where: '1=1',
        outFields: 'objectid,geo_num,occ_num,name,occ_type,status,comm_prim,comm_list,county,lat_wm84dd,lon_wm84dd',
        returnGeometry: 'true',
        outSR: '4326',
        f: 'geojson',
        resultOffset: String(offset),
        resultRecordCount: String(pageSize),
        orderByFields: 'objectid ASC',
      });
      const page = validateCollection(await query(params));
      if (!page.features.length || page.features.length > pageSize) {
        throw new Error('Provincial occurrence service returned an incomplete or oversized page.');
      }

      for (const feature of page.features) {
        const id = feature.properties?.objectid ?? feature.id;
        if (id == null || seen.has(String(id))) {
          throw new Error('Provincial occurrence pagination returned missing or duplicate IDs.');
        }
        const coordinates = feature.geometry?.coordinates;
        if (feature.geometry?.type !== 'Point' || !Array.isArray(coordinates) ||
            !Number.isFinite(coordinates[0]) || !Number.isFinite(coordinates[1]) ||
            coordinates[0] < -180 || coordinates[0] > 180 || coordinates[1] < -90 || coordinates[1] > 90) {
          throw new Error('Provincial occurrence service returned invalid point geometry.');
        }
        seen.add(String(id));
        allFeatures.push(feature);
      }
      offset += page.features.length;
    }
    if (allFeatures.length !== expectedCount) {
      throw new Error('Provincial occurrence record count changed during pagination.');
    }
    return {
      data: normalizeCollection({ type: 'FeatureCollection', features: allFeatures }),
      metadata: { fallback: false, sourceMode: 'live', source: 'Province of Nova Scotia — live service', sourceUrl: MINERAL_OCCURRENCES_LAYER, updatedAt: new Date(now()).toISOString() },
    };
  }

  async function loadSnapshot() {
    if (!geojsonPath) throw new Error('No official occurrence snapshot configured.');
    const raw = validateCollection(JSON.parse(await readFile(geojsonPath, 'utf8')));
    // A cached dataset must have explicit provenance so the UI cannot
    // accidentally present an undated local file as live provincial data.
    if (!raw.source || typeof raw.source.version !== 'string' || !raw.source.version.trim() ||
        raw.source.url !== 'https://novascotia.ca/natr/meb/download/dp002.asp' ||
        !raw.features.length) {
      throw new Error('Occurrence snapshot lacks official source/version metadata or records.');
    }
    return {
      data: normalizeCollection(raw),
      metadata: {
        fallback: sourceMode === 'live',
        sourceMode: 'snapshot',
        source: 'Province of Nova Scotia — official snapshot',
        version: raw.source.version,
        sourceUrl: raw.source.url,
        updatedAt: null,
      },
    };
  }

  async function load() {
    if (cache && now() < cache.expiresAt) return cache;
    if (!pending) {
      pending = (async () => {
        let result;
        // Use the versioned official snapshot without making any network
        // requests unless live mode has been explicitly enabled.
        if (sourceMode === 'snapshot') {
          try {
            result = await loadSnapshot();
          } catch (snapshotError) {
            console.warn('mineral occurrence snapshot unavailable:', snapshotError.message);
            const error = new Error('Provincial mineral occurrences are temporarily unavailable.');
            error.code = 'OCCURRENCES_UNAVAILABLE';
            throw error;
          }
          cache = { ...result, expiresAt: now() + LIVE_TTL_MS };
          return cache;
        }
        try {
          result = await loadLive();
        } catch (liveError) {
          console.warn('live mineral occurrences unavailable:', liveError.message, liveError.cause?.code || '');
          // Never replace a previously successful live result with an older
          // published snapshot. Keep it, marked as cached, while retrying.
          if (cache && !cache.metadata.fallback) {
            result = { data: cache.data, metadata: { ...cache.metadata, stale: true } };
          } else {
            try {
              result = await loadSnapshot();
            } catch (snapshotError) {
              console.warn('mineral occurrence snapshot unavailable:', snapshotError.message);
              const error = new Error('Provincial mineral occurrences are temporarily unavailable.');
              error.code = 'OCCURRENCES_UNAVAILABLE';
              throw error;
            }
          }
        }
        const retry = result.metadata.fallback || result.metadata.stale;
        cache = { ...result, expiresAt: now() + (retry ? FALLBACK_TTL_MS : LIVE_TTL_MS) };
        return cache;
      })().finally(() => { pending = null; });
    }
    return pending;
  }

  return {
    async loadMineralOccurrences() { return (await load()).data; },
    async getMetadata() {
      const { data, metadata } = await load();
      const occurrenceCount = new Set(data.features.map(f => String(f.properties?.ID ?? '').trim()).filter(Boolean)).size;
      return { available: true, count: data.features.length, occurrenceCount, ...metadata };
    },
  };
}

module.exports = { createMineralOccurrenceService };
